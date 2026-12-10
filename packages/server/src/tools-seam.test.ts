import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest';
import { join } from 'path';
import { tmpdir } from 'os';
import { unlinkSync } from 'fs';
import { randomUUID } from 'crypto';
import type { ZodTypeAny } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { MemoryStore, MemoryRetriever, type Embedder, type Generator } from '@forgeframe/memory';
import { registerTools } from './tools.js';
import { ProvenanceLogger } from './provenance.js';
import { ServerEvents } from './events.js';
import { loadConfig } from './config.js';
import { SEAM_WITHHELD } from './seam.js';

/**
 * Seam enforcement at the MCP tool boundary. Uses in-memory stores only —
 * never the live brain. Same harness shape as tools-coercion.test.ts.
 */

interface RegisteredTool {
  inputSchema: ZodTypeAny;
  handler: (args: unknown) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
}

interface InternalServer {
  _registeredTools: Record<string, RegisteredTool>;
}

const stubEmbedder: Embedder = {
  embed: async () => [0.1, 0.2, 0.3],
};

const stubGenerator: Generator = {
  generate: async () => 'stub',
} as Generator;

interface Harness {
  server: McpServer;
  store: MemoryStore;
  cleanup: () => void;
}

function makeHarness(provPath: string): Harness {
  const store = new MemoryStore({ dbPath: ':memory:' });
  const retriever = new MemoryRetriever(store, stubEmbedder, { hebbian: true });
  const provenance = new ProvenanceLogger(provPath);
  const events = new ServerEvents();
  const session = store.startSession();
  const config = loadConfig({ dbPath: ':memory:', provenancePath: provPath });
  const server = new McpServer({ name: 'test', version: '0.0.0' });
  registerTools(server, store, retriever, stubEmbedder, stubGenerator, provenance, events, config, session);
  return {
    server,
    store,
    cleanup: () => { try { store.close(); } catch {} },
  };
}

const ORIGINAL_SEAM = process.env.FORGEFRAME_SEAM;

function setSeam(value: string | undefined): void {
  if (value === undefined) {
    delete process.env.FORGEFRAME_SEAM;
  } else {
    process.env.FORGEFRAME_SEAM = value;
  }
}

describe('seam enforcement at the tool boundary', () => {
  let harness: Harness | undefined;
  const tmpFiles: string[] = [];

  function provTmp(): string {
    const p = join(tmpdir(), `srv-seam-${randomUUID()}.jsonl`);
    tmpFiles.push(p);
    return p;
  }

  function getTool(name: string): RegisteredTool {
    const reg = (harness!.server as unknown as InternalServer)._registeredTools;
    const tool = reg[name];
    if (!tool) throw new Error(`tool not registered: ${name}`);
    return tool;
  }

  async function callTool(name: string, rawArgs: unknown): Promise<{ result: any; isError: boolean }> {
    const tool = getTool(name);
    const parsed = tool.inputSchema.parse(rawArgs);
    const out = await tool.handler(parsed);
    const text = out.content[0]?.text ?? '';
    return { result: JSON.parse(text), isError: out.isError === true };
  }

  /** Seed one memory per tier with a shared searchable token. Returns ids. */
  function seedTiers(): { pub: string; sen: string; loc: string } {
    const store = harness!.store;
    const pub = store.create({ content: 'seamword public alpha', tags: ['seam-fixture', 'pub'], sensitivity: 'public' });
    const sen = store.create({ content: 'seamword sensitive beta', tags: ['seam-fixture', 'sen'], sensitivity: 'sensitive' });
    const loc = store.create({ content: 'seamword localonly gamma', tags: ['seam-fixture', 'loc'], sensitivity: 'local-only' });
    return { pub: pub.id, sen: sen.id, loc: loc.id };
  }

  beforeEach(() => setSeam(undefined));

  afterEach(() => {
    harness?.cleanup();
    harness = undefined;
    for (const f of tmpFiles) {
      try { unlinkSync(f); } catch {}
    }
    tmpFiles.length = 0;
  });

  afterAll(() => setSeam(ORIGINAL_SEAM));

  it('memory_save defaults to sensitive when sensitivity is omitted', async () => {
    setSeam('sovereign');
    harness = makeHarness(provTmp());
    const out = await callTool('memory_save', { content: 'default tier check' });
    expect(out.isError).toBe(false);
    expect(out.result.sensitivity).toBe('sensitive');
  });

  it('memory_save respects explicit sensitivity values', async () => {
    setSeam('sovereign');
    harness = makeHarness(provTmp());
    const pub = await callTool('memory_save', { content: 'explicit public', sensitivity: 'public' });
    expect(pub.result.sensitivity).toBe('public');
    const loc = await callTool('memory_save', { content: 'explicit local', sensitivity: 'local-only' });
    expect(loc.result.sensitivity).toBe('local-only');
  });

  it('frontier: memory_search hides local-only and redacts sensitive, ids/tags survive', async () => {
    harness = makeHarness(provTmp());
    const ids = seedTiers();
    setSeam('frontier');

    const out = await callTool('memory_search', { query: 'seamword', limit: 10 });
    expect(out.isError).toBe(false);
    const results = out.result as Array<{ id: string; content: string; tags: string[]; score: number }>;

    const resultIds = results.map((r) => r.id);
    expect(resultIds).toContain(ids.pub);
    expect(resultIds).toContain(ids.sen);
    expect(resultIds).not.toContain(ids.loc);
    expect(JSON.stringify(results)).not.toContain('localonly gamma');

    const sen = results.find((r) => r.id === ids.sen)!;
    expect(sen.content).toBe(SEAM_WITHHELD);
    expect(sen.tags).toEqual(['seam-fixture', 'sen']);
    expect(typeof sen.score).toBe('number');

    const pub = results.find((r) => r.id === ids.pub)!;
    expect(pub.content).toBe('seamword public alpha');
  });

  it('sovereign: memory_search returns full content for every tier', async () => {
    harness = makeHarness(provTmp());
    const ids = seedTiers();
    setSeam('sovereign');

    const out = await callTool('memory_search', { query: 'seamword', limit: 10 });
    const results = out.result as Array<{ id: string; content: string }>;
    const byId = new Map(results.map((r) => [r.id, r.content]));
    expect(byId.get(ids.pub)).toBe('seamword public alpha');
    expect(byId.get(ids.sen)).toBe('seamword sensitive beta');
    expect(byId.get(ids.loc)).toBe('seamword localonly gamma');
  });

  it('frontier: memory_list_recent enforces the seam', async () => {
    harness = makeHarness(provTmp());
    const ids = seedTiers();
    setSeam('frontier');

    const out = await callTool('memory_list_recent', {});
    const results = out.result as Array<{ id: string; content: string }>;
    const resultIds = results.map((r) => r.id);
    expect(resultIds).not.toContain(ids.loc);
    expect(results.find((r) => r.id === ids.sen)!.content).toBe(SEAM_WITHHELD);
    expect(results.find((r) => r.id === ids.pub)!.content).toBe('seamword public alpha');
  });

  it('frontier: memory_list_by_tag enforces the seam', async () => {
    harness = makeHarness(provTmp());
    const ids = seedTiers();
    setSeam('frontier');

    const out = await callTool('memory_list_by_tag', { tag: 'seam-fixture' });
    const results = out.result as Array<{ id: string; content: string }>;
    expect(results.map((r) => r.id)).not.toContain(ids.loc);
    expect(results.find((r) => r.id === ids.sen)!.content).toBe(SEAM_WITHHELD);
  });

  it('frontier: memory_update never echoes withheld content back', async () => {
    harness = makeHarness(provTmp());
    const ids = seedTiers();
    setSeam('frontier');

    // Tags-only update on a sensitive memory must not serve its content.
    const sen = await callTool('memory_update', { id: ids.sen, tags: ['retagged'] });
    expect(sen.result.content).toBe(SEAM_WITHHELD);
    expect(sen.result.id).toBe(ids.sen);

    // Local-only: write confirmed, row not served.
    const loc = await callTool('memory_update', { id: ids.loc, tags: ['retagged'] });
    expect(loc.result).toEqual({ id: ids.loc, updated: true });
    expect(JSON.stringify(loc.result)).not.toContain('localonly gamma');
  });

  it('frontier: memory_graph hides local-only nodes and their edges', async () => {
    harness = makeHarness(provTmp());
    const ids = seedTiers();
    harness.store.createEdge({ sourceId: ids.pub, targetId: ids.sen, relationType: 'related' });
    harness.store.createEdge({ sourceId: ids.pub, targetId: ids.loc, relationType: 'related' });
    setSeam('frontier');

    const out = await callTool('memory_graph', { memoryId: ids.pub, hops: 2 });
    const graph = out.result as { nodes: Array<{ id: string; content: string }>; edges: Array<{ sourceId: string; targetId: string }>; nodeCount: number; edgeCount: number };

    const nodeIds = graph.nodes.map((n) => n.id);
    expect(nodeIds).toContain(ids.pub);
    expect(nodeIds).toContain(ids.sen);
    expect(nodeIds).not.toContain(ids.loc);
    expect(graph.nodes.find((n) => n.id === ids.sen)!.content).toBe(SEAM_WITHHELD);
    expect(graph.edges.every((e) => e.sourceId !== ids.loc && e.targetId !== ids.loc)).toBe(true);
    expect(graph.nodeCount).toBe(graph.nodes.length);
    expect(graph.edgeCount).toBe(graph.edges.length);
  });

  it('frontier: memory_roadmap counts reflect the seamed view', async () => {
    harness = makeHarness(provTmp());
    const ids = seedTiers();
    setSeam('frontier');

    const out = await callTool('memory_roadmap', {});
    const text = JSON.stringify(out.result);
    expect(text).not.toContain('localonly gamma');
    expect(text).not.toContain('seamword sensitive beta');
    const allBuckets = [...out.result.active, ...out.result.pending, ...out.result.entrenched, ...out.result.drifting];
    const bucketIds = allBuckets.map((m: { id: string }) => m.id);
    expect(bucketIds).not.toContain(ids.loc);
  });

  it('frontier: session_start hydration is seamed', async () => {
    harness = makeHarness(provTmp());
    harness.store.create({
      content: 'my private voice constitution',
      tags: ['creature-voice', 'principle'],
      sensitivity: 'local-only',
    });
    seedTiers();
    setSeam('frontier');

    const out = await callTool('session_start', {});
    const hydration = out.result.hydration as { creatureVoice: string | null };
    expect(hydration.creatureVoice).toBeNull();
    expect(JSON.stringify(out.result)).not.toContain('localonly gamma');
    expect(JSON.stringify(out.result)).not.toContain('private voice constitution');
  });

  it('sovereign: session_start hydration serves the voice constitution', async () => {
    harness = makeHarness(provTmp());
    harness.store.create({
      content: 'my private voice constitution',
      tags: ['creature-voice', 'principle'],
      sensitivity: 'local-only',
    });
    setSeam('sovereign');

    const out = await callTool('session_start', {});
    const hydration = out.result.hydration as { creatureVoice: string | null };
    expect(hydration.creatureVoice).toBe('my private voice constitution');
  });
});
