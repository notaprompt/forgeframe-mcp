import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { join } from 'path';
import { tmpdir } from 'os';
import { mkdtempSync, writeFileSync, rmSync, unlinkSync } from 'fs';
import { randomUUID } from 'crypto';
import { Hono } from 'hono';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { MemoryStore, MemoryRetriever, type Embedder, type Generator } from '@forgeframe/memory';
import { OrganRegistryImpl, detectResourceBudget } from '@forgeframe/core';
import { registerMcpRoutes, originAllowed, resolveTier } from './mcp-http.js';
import { createMcpSessionFactory, type McpDeps } from './server.js';
import { loadMcpTokens, loadFrontierToken, type McpTokens } from './token.js';
import { ProvenanceLogger } from './provenance.js';
import { ServerEvents } from './events.js';
import { loadConfig } from './config.js';
import { SEAM_WITHHELD } from './seam.js';

/**
 * MCP Streamable HTTP transport on the daemon (:3001/mcp).
 * In-memory stores only — never the live brain, never the network.
 * Requests go through Hono's app.request(), so no port is bound.
 */

const SOV_TOKEN = 'ff_test-sovereign-token';
const FRO_TOKEN = 'ff_test-frontier-token';

const stubEmbedder: Embedder = {
  embed: async () => [0.1, 0.2, 0.3],
};

const stubGenerator: Generator = {
  generate: async () => 'stub',
} as Generator;

interface Harness {
  app: Hono;
  store: MemoryStore;
  events: ServerEvents;
  sessions: Map<string, unknown>;
  cleanup: () => void;
}

const tmpFiles: string[] = [];

function provTmp(): string {
  const p = join(tmpdir(), `mcp-http-${randomUUID()}.jsonl`);
  tmpFiles.push(p);
  return p;
}

function makeHarness(tokens: McpTokens = { sovereign: SOV_TOKEN, frontier: FRO_TOKEN }): Harness {
  const store = new MemoryStore({ dbPath: ':memory:' });
  const retriever = new MemoryRetriever(store, stubEmbedder, { hebbian: true });
  const provenance = new ProvenanceLogger(provTmp());
  const events = new ServerEvents();
  const config = loadConfig({ dbPath: ':memory:', provenancePath: provTmp() });
  const registry = new OrganRegistryImpl({ budget: detectResourceBudget() });

  const deps: McpDeps = {
    store,
    retriever,
    embedder: stubEmbedder,
    generator: stubGenerator,
    provenance,
    events,
    config,
    registry,
    loraDataPrep: null,
    loraTrainer: null,
    loraRuns: new Map(),
    getDistilleryIntake: () => null,
  };

  const app = new Hono();
  const sessions = registerMcpRoutes(app, {
    buildServer: createMcpSessionFactory(deps),
    loadTokens: () => tokens,
  });

  return {
    app,
    store,
    events,
    sessions,
    cleanup: () => { try { store.close(); } catch {} },
  };
}

/** Seed one memory per sovereignty tier with a shared searchable token. */
function seedTiers(store: MemoryStore): { pub: string; sen: string; loc: string } {
  const pub = store.create({ content: 'seamword public alpha', tags: ['seam-fixture', 'pub'], sensitivity: 'public' });
  const sen = store.create({ content: 'seamword sensitive beta', tags: ['seam-fixture', 'sen'], sensitivity: 'sensitive' });
  const loc = store.create({ content: 'seamword localonly gamma', tags: ['seam-fixture', 'loc'], sensitivity: 'local-only' });
  return { pub: pub.id, sen: sen.id, loc: loc.id };
}

const INITIALIZE_BODY = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'test-client', version: '0.0.0' },
  },
};

function post(app: Hono, body: unknown, headers: Record<string, string> = {}) {
  return app.request('http://localhost/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

/** Connect an SDK client through app.request() — full handshake, no port. */
async function connectClient(app: Hono, token: string) {
  const transport = new StreamableHTTPClientTransport(new URL('http://localhost/mcp'), {
    fetch: ((input: RequestInfo | URL, init?: RequestInit) =>
      app.request(input as any, init)) as typeof fetch,
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  });
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  await client.connect(transport);
  return { client, transport };
}

async function searchViaClient(client: Client, query: string): Promise<Array<{ id: string; content: string }>> {
  const res = await client.callTool({ name: 'memory_search', arguments: { query, limit: 10 } });
  const text = (res.content as Array<{ type: string; text: string }>)[0]?.text ?? '[]';
  return JSON.parse(text);
}

describe('mcp streamable http endpoint', () => {
  let harness: Harness | undefined;

  afterEach(() => {
    harness?.cleanup();
    harness = undefined;
    for (const f of tmpFiles) {
      try { unlinkSync(f); } catch {}
    }
    tmpFiles.length = 0;
  });

  describe('auth — fail closed', () => {
    it('401 without an Authorization header', async () => {
      harness = makeHarness();
      const res = await post(harness.app, INITIALIZE_BODY);
      expect(res.status).toBe(401);
      expect(res.headers.get('www-authenticate')).toContain('Bearer');
    });

    it('401 with an invalid bearer token', async () => {
      harness = makeHarness();
      const res = await post(harness.app, INITIALIZE_BODY, { authorization: 'Bearer wrong-token' });
      expect(res.status).toBe(401);
    });

    it('401 for everything when no tokens are configured at all', async () => {
      harness = makeHarness({});
      const res = await post(harness.app, INITIALIZE_BODY, { authorization: `Bearer ${SOV_TOKEN}` });
      expect(res.status).toBe(401);
    });

    it('401 with a malformed Authorization scheme', async () => {
      harness = makeHarness();
      const res = await post(harness.app, INITIALIZE_BODY, { authorization: SOV_TOKEN });
      expect(res.status).toBe(401);
    });
  });

  describe('origin validation — DNS rebinding protection', () => {
    it('403 for a non-loopback Origin even with a valid token', async () => {
      harness = makeHarness();
      const res = await post(harness.app, INITIALIZE_BODY, {
        authorization: `Bearer ${SOV_TOKEN}`,
        origin: 'https://evil.example.com',
      });
      expect(res.status).toBe(403);
    });

    it('403 for an unparseable Origin', async () => {
      harness = makeHarness();
      const res = await post(harness.app, INITIALIZE_BODY, {
        authorization: `Bearer ${SOV_TOKEN}`,
        origin: 'null',
      });
      expect(res.status).toBe(403);
    });

    it('allows loopback origins and absent Origin', async () => {
      harness = makeHarness();
      const withOrigin = await post(harness.app, INITIALIZE_BODY, {
        authorization: `Bearer ${SOV_TOKEN}`,
        origin: 'http://localhost:3001',
      });
      expect(withOrigin.status).toBe(200);
      expect(withOrigin.headers.get('mcp-session-id')).toBeTruthy();

      const withoutOrigin = await post(harness.app, INITIALIZE_BODY, {
        authorization: `Bearer ${SOV_TOKEN}`,
      });
      expect(withoutOrigin.status).toBe(200);
    });

    it('originAllowed accepts 127.0.0.1 and [::1], rejects lookalikes', () => {
      expect(originAllowed(undefined)).toBe(true);
      expect(originAllowed('http://127.0.0.1:3001')).toBe(true);
      expect(originAllowed('http://[::1]:3001')).toBe(true);
      expect(originAllowed('http://localhost.evil.com')).toBe(false);
      expect(originAllowed('http://127.0.0.1.evil.com')).toBe(false);
    });
  });

  describe('session management (SDK semantics)', () => {
    it('initialize handshake succeeds end-to-end and mints a session id', async () => {
      harness = makeHarness();
      const { client, transport } = await connectClient(harness.app, SOV_TOKEN);
      expect(transport.sessionId).toBeTruthy();
      expect(harness.sessions.has(transport.sessionId!)).toBe(true);
      const version = client.getServerVersion();
      expect(version?.name).toBe('forgeframe-memory');
      await client.close();
    });

    it('404 for an unknown mcp-session-id', async () => {
      harness = makeHarness();
      const res = await post(
        harness.app,
        { jsonrpc: '2.0', id: 2, method: 'tools/list' },
        { authorization: `Bearer ${SOV_TOKEN}`, 'mcp-session-id': randomUUID() },
      );
      expect(res.status).toBe(404);
    });

    it('400 for a GET without a session id', async () => {
      harness = makeHarness();
      const res = await harness.app.request('http://localhost/mcp', {
        method: 'GET',
        headers: { authorization: `Bearer ${SOV_TOKEN}`, accept: 'text/event-stream' },
      });
      expect(res.status).toBe(400);
    });

    it('400 for a sessionless POST that is not initialize', async () => {
      harness = makeHarness();
      const res = await post(
        harness.app,
        { jsonrpc: '2.0', id: 3, method: 'tools/list' },
        { authorization: `Bearer ${SOV_TOKEN}` },
      );
      expect(res.status).toBe(400);
    });

    it('DELETE terminates the session and ends its store session', async () => {
      harness = makeHarness();
      const { client, transport } = await connectClient(harness.app, SOV_TOKEN);
      const sid = transport.sessionId!;
      expect(harness.sessions.has(sid)).toBe(true);

      const activeBefore = harness.store.listSessions({ status: 'active', limit: 50 });
      expect(activeBefore.length).toBe(1);

      await transport.terminateSession();
      expect(harness.sessions.has(sid)).toBe(false);
      const activeAfter = harness.store.listSessions({ status: 'active', limit: 50 });
      expect(activeAfter.length).toBe(0);
      await client.close();
    });
  });

  describe('tier mapping — sovereign vs frontier', () => {
    it('sovereign token serves full content for every sensitivity tier', async () => {
      harness = makeHarness();
      const ids = seedTiers(harness.store);
      const { client } = await connectClient(harness.app, SOV_TOKEN);

      const results = await searchViaClient(client, 'seamword');
      const byId = new Map(results.map((r) => [r.id, r.content]));
      expect(byId.get(ids.pub)).toBe('seamword public alpha');
      expect(byId.get(ids.sen)).toBe('seamword sensitive beta');
      expect(byId.get(ids.loc)).toBe('seamword localonly gamma');
      await client.close();
    });

    it('frontier token gets the seam: local-only invisible, sensitive redacted', async () => {
      harness = makeHarness();
      const ids = seedTiers(harness.store);
      const { client } = await connectClient(harness.app, FRO_TOKEN);

      const results = await searchViaClient(client, 'seamword');
      const resultIds = results.map((r) => r.id);
      expect(resultIds).toContain(ids.pub);
      expect(resultIds).toContain(ids.sen);
      expect(resultIds).not.toContain(ids.loc);
      expect(JSON.stringify(results)).not.toContain('localonly gamma');

      const sen = results.find((r) => r.id === ids.sen)!;
      expect(sen.content).toBe(SEAM_WITHHELD);
      const pub = results.find((r) => r.id === ids.pub)!;
      expect(pub.content).toBe('seamword public alpha');
      await client.close();
    });

    it('frontier tier does not depend on FORGEFRAME_SEAM env (per-session, not process-global)', async () => {
      const original = process.env.FORGEFRAME_SEAM;
      process.env.FORGEFRAME_SEAM = 'sovereign'; // env says sovereign — token must win
      try {
        harness = makeHarness();
        const ids = seedTiers(harness.store);
        const { client } = await connectClient(harness.app, FRO_TOKEN);
        const results = await searchViaClient(client, 'seamword');
        expect(results.map((r) => r.id)).not.toContain(ids.loc);
        expect(results.find((r) => r.id === ids.sen)!.content).toBe(SEAM_WITHHELD);
        await client.close();
      } finally {
        if (original === undefined) delete process.env.FORGEFRAME_SEAM;
        else process.env.FORGEFRAME_SEAM = original;
      }
    });

    it('403 when a frontier token tries to ride a sovereign session', async () => {
      harness = makeHarness();
      const init = await post(harness.app, INITIALIZE_BODY, { authorization: `Bearer ${SOV_TOKEN}` });
      expect(init.status).toBe(200);
      const sid = init.headers.get('mcp-session-id')!;

      const res = await post(
        harness.app,
        { jsonrpc: '2.0', id: 2, method: 'tools/list' },
        { authorization: `Bearer ${FRO_TOKEN}`, 'mcp-session-id': sid },
      );
      expect(res.status).toBe(403);
    });

    it('resolveTier maps tokens correctly and fails closed', () => {
      const tokens: McpTokens = { sovereign: SOV_TOKEN, frontier: FRO_TOKEN };
      expect(resolveTier(`Bearer ${SOV_TOKEN}`, tokens)).toBe('sovereign');
      expect(resolveTier(`Bearer ${FRO_TOKEN}`, tokens)).toBe('frontier');
      expect(resolveTier(`bearer ${SOV_TOKEN}`, tokens)).toBe('sovereign'); // scheme is case-insensitive
      expect(resolveTier('Bearer nope', tokens)).toBeNull();
      expect(resolveTier(undefined, tokens)).toBeNull();
      expect(resolveTier(`Bearer ${SOV_TOKEN}`, {})).toBeNull(); // nothing configured → nothing served
      // Frontier token must never resolve sovereign when only sovereign is configured.
      expect(resolveTier(`Bearer ${FRO_TOKEN}`, { sovereign: SOV_TOKEN })).toBeNull();
    });
  });

  describe('token file loading', () => {
    let dir: string;
    let envSov: string | undefined;
    let envFro: string | undefined;

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'ff-tokens-'));
      envSov = process.env.FORGEFRAME_TOKEN;
      envFro = process.env.FORGEFRAME_FRONTIER_TOKEN;
      delete process.env.FORGEFRAME_TOKEN;
      delete process.env.FORGEFRAME_FRONTIER_TOKEN;
    });

    afterEach(() => {
      rmSync(dir, { recursive: true, force: true });
      if (envSov !== undefined) process.env.FORGEFRAME_TOKEN = envSov;
      if (envFro !== undefined) process.env.FORGEFRAME_FRONTIER_TOKEN = envFro;
    });

    it('loads both tokens from files in the forgeframe dir', () => {
      writeFileSync(join(dir, 'token'), `${SOV_TOKEN}\n`, 'utf-8');
      writeFileSync(join(dir, 'token.frontier'), `${FRO_TOKEN}\n`, 'utf-8');
      const tokens = loadMcpTokens(dir);
      expect(tokens.sovereign).toBe(SOV_TOKEN);
      expect(tokens.frontier).toBe(FRO_TOKEN);
    });

    it('frontier token is optional — absent file means no frontier access', () => {
      writeFileSync(join(dir, 'token'), SOV_TOKEN, 'utf-8');
      const tokens = loadMcpTokens(dir);
      expect(tokens.sovereign).toBe(SOV_TOKEN);
      expect(tokens.frontier).toBeUndefined();
      expect(loadFrontierToken(dir)).toBeUndefined();
    });

    it('empty token files count as unconfigured', () => {
      writeFileSync(join(dir, 'token'), '  \n', 'utf-8');
      writeFileSync(join(dir, 'token.frontier'), '', 'utf-8');
      const tokens = loadMcpTokens(dir);
      expect(tokens.sovereign).toBeUndefined();
      expect(tokens.frontier).toBeUndefined();
    });
  });
});
