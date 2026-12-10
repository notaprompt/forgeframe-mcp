/**
 * @forgeframe/server — HTTP Transport
 *
 * Hono-based HTTP API + SSE for the swarm viewer.
 * Runs alongside the MCP stdio transport or as a standalone daemon.
 */

import { resolve } from 'path';
import { homedir } from 'os';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { streamSSE } from 'hono/streaming';
import { getCookie, setCookie } from 'hono/cookie';
import { serve } from '@hono/node-server';
import { GuardianComputer, ConsolidationEngine, ContradictionEngine, HebbianEngine, NremPhase, computeSleepPressure, selectSeeds, applySeedGrade, findHindsightCandidates, applyHindsightResponse, findTensionCandidates, RemPhase, computeClusters, computeSemanticClusters, loadMeStates } from '@forgeframe/memory';
import type { GuardianSignals, MemoryEdge, MemoryStore, Generator, SeedGrade, HindsightResponse } from '@forgeframe/memory';
import type { ServerEvents } from './events.js';
import { bearerAuth } from './auth.js';
import { loadToken } from './token.js';
import { sendPush } from './push.js';
import { registerMcpRoutes, type McpHttpOptions } from './mcp-http.js';
import { runAgentTask } from './agent-loop.js';
import { composeStateHeader } from './state-header.js';

export interface HttpServerOptions {
  store: MemoryStore;
  events: ServerEvents;
  port: number;
  hostname?: string;
  generator?: Generator;
  /**
   * When provided, mounts the MCP Streamable HTTP endpoint at /mcp with
   * token-tiered auth (sovereign vs frontier). See mcp-http.ts.
   */
  mcp?: McpHttpOptions;
}

export function startHttpServer({ store, events, port, hostname, generator, mcp }: HttpServerOptions) {
  const app = new Hono();
  const guardian = new GuardianComputer();

  const allowedOrigins = [
    `http://localhost:${port}`,
    `http://127.0.0.1:${port}`,
  ];

  app.use('*', cors({
    origin: allowedOrigins,
    allowMethods: ['GET', 'POST', 'PUT', 'DELETE'],
    maxAge: 86400,
  }));

  const token = loadToken();
  const COOKIE_NAME = 'ff_session';
  const COOKIE_MAX_AGE = 60 * 60 * 24 * 30; // 30 days
  // Network gate: when the daemon binds beyond loopback (tailnet/phone reach),
  // only loopback + Tailscale CGNAT (100.64.0.0/10) peers may connect at all —
  // rejected before auth even runs. LAN/public IPs get a hard 403. Fail-closed:
  // unparseable remote address = rejected. FORGEFRAME_IP_GATE=0 disables (dev).
  const ipAllowed = (addr: string | undefined): boolean => {
    if (!addr) return false;
    const a = addr.replace(/^::ffff:/i, ''); // v4-mapped v6
    if (a === '::1' || a === '127.0.0.1' || a.startsWith('127.')) return true;
    const m = a.match(/^(\d+)\.(\d+)\.\d+\.\d+$/);
    if (m) {
      const [o1, o2] = [Number(m[1]), Number(m[2])];
      if (o1 === 100 && o2 >= 64 && o2 <= 127) return true; // Tailscale CGNAT
    }
    if (/^fd7a:115c:a1e0/i.test(a)) return true; // Tailscale v6 ULA
    return false;
  };
  if (process.env.FORGEFRAME_IP_GATE !== '0') {
    app.use('*', async (c, next) => {
      const sock = (c.env as any)?.incoming?.socket;
      if (!ipAllowed(sock?.remoteAddress)) return c.text('forbidden', 403);
      await next();
    });
  }

  // Auth: Bearer header, OR ff_session cookie (sticky after first successful login),
  // OR ?token= on /api/events (EventSource can't send headers). On any successful
  // header-auth we refresh the cookie so a one-time Connect persists forever.
  app.use('/api/*', async (c, next) => {
    if (!token) return next();
    const bearer = c.req.header('authorization')?.replace(/^Bearer\s+/i, '').trim();
    const cookie = getCookie(c, COOKIE_NAME);
    const url = new URL(c.req.url);
    const queryTok = url.pathname === '/api/events' ? url.searchParams.get('token') : null;

    const authedByBearer = bearer === token;
    const authedByCookie = cookie === token;
    const authedByQuery = queryTok === token;

    if (!authedByBearer && !authedByCookie && !authedByQuery) {
      return c.text('Unauthorized', 401);
    }

    // Refresh/issue cookie whenever the client proves identity via the
    // explicit channels (Bearer or query). The cookie path makes subsequent
    // page loads auth-free.
    if (authedByBearer || authedByQuery) {
      setCookie(c, COOKIE_NAME, token, {
        httpOnly: true,
        sameSite: 'Lax',
        path: '/',
        maxAge: COOKIE_MAX_AGE,
      });
    }

    return next();
  });

  // --- MCP Streamable HTTP endpoint (/mcp) ---
  // Own auth gate (bearer → seam tier, fail closed) + origin validation.
  // Deliberately outside the /api/* cookie-auth middleware above: MCP is
  // header-auth only, no cookies, no query tokens.
  if (mcp) {
    registerMcpRoutes(app, mcp);
  }

  // Explicit sign-out: clears the session cookie. Bearer/query fallbacks still
  // work for clients that want to re-authenticate.
  app.post('/api/auth/signout', (c) => {
    setCookie(c, COOKIE_NAME, '', { httpOnly: true, sameSite: 'Lax', path: '/', maxAge: 0 });
    return c.json({ ok: true });
  });

  // --- Phase 1: ntfy push bridge for guardian:alert (once per server lifecycle) ---
  events.on('guardian:alert', async (evt) => {
    if (evt.severity === 'info') return;
    try {
      await sendPush({
        title: `Vision [${evt.severity.toUpperCase()}]`,
        body: evt.summary,
        priority: evt.severity === 'error' ? 'urgent' : 'high',
        tags: ['warning', evt.severity],
      });
    } catch (err) {
      console.error('[push] guardian:alert push failed:', err);
    }
  });

  // --- Phase 1: dev-only event emit endpoint for smoke-testing (gated by env) ---
  if (process.env.FORGEFRAME_DEV_EMIT === '1') {
    app.post('/api/events/emit', async (c) => {
      const body = await c.req.json();
      const { kind, payload } = body;
      (events.emit as any)(kind, payload);
      return c.json({ ok: true });
    });
  }

  // --- Memory write endpoint ---

  app.post('/api/memories', async (c) => {
    const body = await c.req.json<{ content: string; tags?: string[]; strength?: number; metadata?: Record<string, unknown> }>();
    if (!body.content) return c.json({ error: 'content required' }, 400);
    const memory = store.create({
      content: body.content,
      tags: body.tags,
      metadata: body.metadata,
    });
    if (typeof body.strength === 'number' && body.strength < 1.0) {
      store.resetStrength(memory.id, body.strength);
    }
    events.emit('memory:created', memory);
    return c.json({ id: memory.id, strength: body.strength ?? 1.0 }, 201);
  });

  // --- Memory endpoints ---

  app.get('/api/memories/recent', (c) => {
    const limit = Number(c.req.query('limit') ?? 50);
    const memories = store.getRecent(limit);
    return c.json(memories.map(sanitize));
  });

  app.get('/api/memories/by-tag/:tag', (c) => {
    const tag = c.req.param('tag');
    const limit = Number(c.req.query('limit') ?? 50);
    const memories = store.listByTag(tag, limit);
    return c.json(memories.map(sanitize));
  });

  app.get('/api/memories/search', (c) => {
    const q = c.req.query('q') ?? '';
    const limit = Number(c.req.query('limit') ?? 20);
    if (!q) return c.json([]);
    const memories = store.search(q, limit);
    return c.json(memories.map(sanitize));
  });

  app.get('/api/memories/:id', (c) => {
    const memory = store.get(c.req.param('id'));
    if (!memory) return c.json({ error: 'Not found' }, 404);
    return c.json(sanitize(memory));
  });

  // --- Session endpoints ---

  app.get('/api/sessions', (c) => {
    const status = (c.req.query('status') ?? 'all') as 'active' | 'ended' | 'all';
    const limit = Number(c.req.query('limit') ?? 50);
    const sessions = store.listSessions({ status, limit });
    return c.json(sessions);
  });

  // --- Status ---

  app.get('/api/status', (c) => {
    const activeSessions = store.listSessions({ status: 'active', limit: 100 });
    return c.json({
      memoryCount: store.count(),
      activeSessions: activeSessions.length,
      sessions: activeSessions,
      pid: process.pid,
      uptime: process.uptime(),
    });
  });

  // GET /api/state — the typed situation header (state-header.ts): the same
  // block the agent loop puts at the top of every reasoning call. Every field
  // carries provenance or reads "unknown". Computed on demand behind a 30s
  // in-process cache; no polling.
  app.get('/api/load', async (c) => {
    const { buildLoadLedger } = await import('./load-ledger.js');
    return c.json(await buildLoadLedger());
  });

  app.get('/api/state', async (c) => {
    const { header, fields, computedAt } = await composeStateHeader(store);
    return c.json({ header, fields, computedAt });
  });

  // --- Edge endpoints ---

  app.post('/api/memories/:id/edges', async (c) => {
    const sourceId = c.req.param('id');
    const body = await c.req.json();
    try {
      const edge = store.createEdge({
        sourceId,
        targetId: body.targetId,
        relationType: body.relationType,
        weight: body.weight,
        metadata: body.metadata,
      });
      events.emit('edge:created', edge);
      return c.json(edge, 201);
    } catch (e: any) {
      return c.json({ error: e.message }, 400);
    }
  });

  app.get('/api/memories/:id/edges', (c) => {
    return c.json(store.getEdges(c.req.param('id')));
  });

  app.delete('/api/memories/edges/:edgeId', (c) => {
    const edgeId = c.req.param('edgeId');
    const deleted = store.deleteEdge(edgeId);
    if (deleted) events.emit('edge:deleted', edgeId);
    return deleted ? c.json({ ok: true }) : c.json({ error: 'not found' }, 404);
  });

  // --- Graph traversal ---

  app.get('/api/memories/:id/graph', (c) => {
    const hops = parseInt(c.req.query('hops') ?? '2', 10);
    const subgraph = store.getSubgraph(c.req.param('id'), hops);
    return c.json({ nodes: subgraph.nodes.map(sanitize), edges: subgraph.edges });
  });

  app.get('/api/memories/:id/history', (c) => {
    return c.json(store.getSupersessionChain(c.req.param('id')).map(sanitize));
  });

  // --- Artifact endpoints ---

  app.post('/api/memories/:id/promote', (c) => {
    const promoted = store.promote(c.req.param('id'));
    if (!promoted) return c.json({ error: 'not found' }, 404);
    events.emit('memory:promoted', promoted);
    return c.json(sanitize(promoted));
  });

  app.get('/api/artifacts', (c) => {
    return c.json(store.getArtifactMemories().map(sanitize));
  });

  // --- Guardian ---

  app.get('/api/guardian/temperature', (c) => {
    const signals = buildGuardianSignals(store);
    const temp = guardian.compute(signals);
    return c.json(temp);
  });

  // --- Consolidation endpoints ---

  app.get('/api/consolidation/proposals', (c) => {
    const status = c.req.query('status') as 'pending' | 'approved' | 'rejected' | undefined;
    const proposals = store.listProposals(status);
    return c.json(proposals);
  });

  app.get('/api/consolidation/proposals/:id', (c) => {
    const proposal = store.getProposal(c.req.param('id'));
    if (!proposal) return c.json({ error: 'Not found' }, 404);
    return c.json(proposal);
  });

  app.post('/api/consolidation/scan', async (c) => {
    if (!generator) return c.json({ error: 'Generator not configured' }, 503);
    const body = await c.req.json<{ propose?: boolean }>().catch(() => ({ propose: undefined }));
    const engine = new ConsolidationEngine(store, generator);
    const candidates = engine.findCandidateClusters();
    if (!body.propose) {
      return c.json({ candidates, count: candidates.length });
    }
    const proposals = [];
    for (const cluster of candidates) {
      const proposal = await engine.propose(cluster);
      if (proposal) {
        proposals.push(proposal);
        events.emit('consolidation:proposed', proposal);
      }
    }
    return c.json({ candidates: candidates.length, proposals, proposalCount: proposals.length });
  });

  app.post('/api/consolidation/proposals/:id/approve', (c) => {
    if (!generator) return c.json({ error: 'Generator not configured' }, 503);
    const engine = new ConsolidationEngine(store, generator);
    const result = engine.approve(c.req.param('id'));
    if (!result) return c.json({ error: 'Proposal not found or not pending' }, 404);
    events.emit('consolidation:complete', result);
    return c.json(result);
  });

  app.post('/api/consolidation/proposals/:id/reject', (c) => {
    if (!generator) return c.json({ error: 'Generator not configured' }, 503);
    const engine = new ConsolidationEngine(store, generator);
    const proposal = engine.reject(c.req.param('id'));
    if (!proposal) return c.json({ error: 'Proposal not found or not pending' }, 404);
    events.emit('consolidation:rejected', proposal);
    return c.json(proposal);
  });

  // --- Contradiction endpoints ---

  app.get('/api/contradictions/proposals', (c) => {
    const status = c.req.query('status') as 'pending' | 'resolved' | undefined;
    const proposals = store.listContradictionProposals(status);
    return c.json(proposals);
  });

  app.get('/api/contradictions/proposals/:id', (c) => {
    const proposal = store.getContradictionProposal(c.req.param('id'));
    if (!proposal) return c.json({ error: 'Not found' }, 404);
    return c.json(proposal);
  });

  app.post('/api/contradictions/scan', async (c) => {
    if (!generator) return c.json({ error: 'Generator not configured' }, 503);
    const engine = new ContradictionEngine(store, generator);
    const proposals = await engine.scan();
    events.emit('contradiction:scanned', proposals);
    return c.json({ proposals, count: proposals.length });
  });

  app.post('/api/contradictions/proposals/:id/resolve', async (c) => {
    if (!generator) return c.json({ error: 'Generator not configured' }, 503);
    const body = await c.req.json<{ action: string }>().catch(() => ({ action: '' }));
    const validActions = ['supersede-a-with-b', 'supersede-b-with-a', 'merge', 'keep-both'] as const;
    type Action = typeof validActions[number];
    if (!validActions.includes(body.action as Action)) {
      return c.json({ error: 'Invalid action. Must be one of: supersede-a-with-b, supersede-b-with-a, merge, keep-both' }, 400);
    }
    const engine = new ContradictionEngine(store, generator);
    const result = engine.resolve(c.req.param('id'), body.action as Action);
    if (!result) return c.json({ error: 'Proposal not found, not pending, or is a constitutional tension' }, 404);
    events.emit('contradiction:resolved', result);
    return c.json(result);
  });

  // --- Dream control endpoints ---

  // Live dream tuning. Mutated by PUT /api/dream/settings and read by the
  // pressure/trigger endpoints so a lowered remThreshold actually changes the
  // NREM-vs-REM recommendation instead of being echoed back and ignored.
  let dreamSettings = { suppressDreaming: false, nremOnly: false, nremThreshold: 20, remThreshold: 50 };

  app.get('/api/dream/pressure', (c) => {
    return c.json(computeSleepPressure(store, {
      nremThreshold: dreamSettings.nremThreshold,
      remThreshold: dreamSettings.remThreshold,
    }));
  });

  app.post('/api/dream/trigger', async (c) => {
    // A forced trigger (`?force=true` or body `{"force":true}`) runs a full
    // NREM->REM cycle regardless of the pressure band, so a manual "dream now"
    // ALWAYS writes a journal and discharges pressure. Without force the
    // automatic recommendation only reaches 'nrem' while pressure sits in the
    // 20-50 dead band, and NREM never journals — which is why the manual button
    // appeared to do nothing (2026-07-06 diagnosis).
    // Refractory guard (2026-08-06): this route used to bypass the daemon's
    // 45-min refractory entirely — a 60s-tick keeper organ forced 959 cycles in
    // one night. Truth source is the journals themselves, so manual triggers,
    // keeper drains, and automatic dreams all share one clock.
    const minIntervalMs = Number(process.env.FORGEFRAME_MIN_DREAM_INTERVAL_MS ?? 45 * 60 * 1000);
    try {
      const journals = store.listByTag('dream-journal');
      const lastDream = journals.reduce((m, j) => Math.max(m, j.createdAt ?? 0), 0);
      const sinceLastMs = Date.now() - lastDream;
      if (lastDream > 0 && sinceLastMs < minIntervalMs) {
        return c.json({
          held: 'refractory', sinceLastMs, minIntervalMs,
          nextEligibleInMs: minIntervalMs - sinceLastMs,
        }, 429);
      }
    } catch { /* store hiccup: fail open — a missed guard beats a dead route */ }

    let force = c.req.query('force') === 'true';
    if (!force) {
      try {
        const body = await c.req.json();
        force = !!body?.force;
      } catch {
        // no/blank body — force stays false
      }
    }

    const pressure = computeSleepPressure(store, {
      nremThreshold: dreamSettings.nremThreshold,
      remThreshold: dreamSettings.remThreshold,
    });
    const guardianTemp = guardian.compute(buildGuardianSignals(store));
    if (guardianTemp.state === 'trapped') {
      return c.json({ error: 'Guardian is trapped — dreaming suppressed' }, 409);
    }

    const runFull = force || pressure.recommendation === 'full';
    const runAny = force || pressure.recommendation === 'nrem' || pressure.recommendation === 'full';

    if (runAny) {
      const nrem = new NremPhase(store, new HebbianEngine(store), new ConsolidationEngine(store, generator!), generator ?? null);
      const nremResult = await nrem.run();

      if (runFull) {
        // Honor the self-model pass on manual triggers too (same env gate as
        // the scheduled path) so "dream now" exercises the full loop.
        const rem = new RemPhase(store, generator ?? null, {
          selfModel: process.env.FORGEFRAME_SELF_MODEL === '1',
        });
        const remResult = await rem.run(pressure.score);
        return c.json({ phase: 'full', forced: force, nrem: nremResult, rem: remResult });
      }

      return c.json({ phase: 'nrem', forced: force, nrem: nremResult });
    }

    return c.json({ phase: 'sleep', message: 'Pressure below threshold', pressure });
  });

  app.get('/api/dream/settings', (c) => {
    return c.json(dreamSettings);
  });

  app.put('/api/dream/settings', async (c) => {
    const body = await c.req.json();
    if (body.suppressDreaming !== undefined) dreamSettings.suppressDreaming = !!body.suppressDreaming;
    if (body.nremOnly !== undefined) dreamSettings.nremOnly = !!body.nremOnly;
    if (typeof body.nremThreshold === 'number') dreamSettings.nremThreshold = body.nremThreshold;
    if (typeof body.remThreshold === 'number') dreamSettings.remThreshold = body.remThreshold;
    return c.json(dreamSettings);
  });

  // Recurse into a nebula: cluster within a set of memory ids. The client sends
  // the members of an opened region; if the subset is too small (or barely
  // embedded) it gets {core:true} back — bedrock, render the memories themselves.
  app.post('/api/graph/cluster-within', async (c) => {
    const body = await c.req.json<{ ids: string[] }>().catch(() => null);
    const ids = body && Array.isArray(body.ids) ? body.ids.filter((x) => typeof x === 'string') : [];
    if (ids.length < 34) return c.json({ core: true });
    const result = computeSemanticClusters(store, ids);
    if (!result.clusters || result.clusters.length < 2) return c.json({ core: true });
    return c.json(result);
  });

  app.get('/api/dream/journal/latest', (c) => {
    const journals = store.listByTag('dream-journal', 1);
    if (journals.length === 0) return c.json(null);
    return c.json(sanitize(journals[0]));
  });

  // Chronological dream-cycle log — the creature's dreams, parsed into structured
  // entries (phase, pressure discharged, what changed, narrative) so the Cockpit
  // can render a legible feed instead of raw markdown buried in the archive.
  app.get('/api/dream/journal', (c) => {
    const limit = Math.min(60, Math.max(1, parseInt(c.req.query('limit') ?? '25', 10) || 25));
    const journals = store.listByTag('dream-journal', limit);
    const fm = (body: string, key: string): string | null => {
      const m = body.match(new RegExp('^' + key + ':\\s*(.+)$', 'm'));
      return m ? m[1].trim() : null;
    };
    const section = (body: string, title: string): string | null => {
      const m = body.match(new RegExp('##\\s*' + title + '\\s*\\n([\\s\\S]*?)(?:\\n##\\s|$)'));
      return m ? m[1].trim() : null;
    };
    const entries = journals.map((j) => {
      const body = j.content ?? '';
      const before = parseFloat(fm(body, 'sleep_pressure_before') ?? '');
      const after = parseFloat(fm(body, 'sleep_pressure_after') ?? '');
      return {
        id: j.id,
        ts: fm(body, 'timestamp') ?? new Date(j.createdAt).toISOString(),
        phase: (fm(body, 'phase') ?? 'rem').toLowerCase(),
        durationMs: parseInt(fm(body, 'duration_ms') ?? '0', 10) || null,
        pressureBefore: Number.isFinite(before) ? before : null,
        pressureAfter: Number.isFinite(after) ? after : null,
        changed: section(body, 'What changed'),
        proposing: section(body, "What I'm proposing"),
        narrative: section(body, 'Dream narrative'),
      };
    });
    return c.json({ entries });
  });

  // The SELF view — the reasoned self-model the dream pass writes each REM cycle,
  // plus its trajectory over time. Served to the (sovereign-token) Cockpit; the
  // me:state is sensitive and never crosses the MCP seam, but the owner's own
  // authenticated Cockpit reads the full reflection.
  app.get('/api/self', async (c) => {
    const rows = await loadMeStates({ store, limit: 60 });
    const latest = rows[0] ?? null;
    // Interior — golem readings sealed into the spine (the inside view the
    // SELF view renders beside the self-model). Owner-facing cockpit only.
    const interior = store
      .listByTag('golem', 6)
      .filter((m) => m.tags.includes('interior'))
      .map((m) => {
        const md = (m.metadata ?? {}) as Record<string, unknown>;
        return {
          ts: (md.ts as string) ?? new Date(m.createdAt).toISOString(),
          specimen: (md.specimen as string) ?? 'unknown',
          probes: (md.probes as Record<string, number>) ?? null,
          peak: (md.peak_probes as Record<string, number>) ?? null,
          geometry: (md.geometry as Record<string, number>) ?? null,
          compression: (md.compression as number | null) ?? null,
        };
      });
    return c.json({
      selfModel: latest?.payload.selfModel ?? null,
      at: latest?.payload.ts ?? null,
      snapshots: rows.length,
      // oldest → newest, with each snapshot's full self-model so the UI can
      // show any past reflection on dot-click
      trail: rows
        .map((r) => ({
          ts: r.payload.ts,
          focus: r.payload.selfModel?.nextFocus ?? [],
          selfModel: r.payload.selfModel ?? null,
          guardian: r.payload.guardianState ?? null,
          dreams: r.payload.recentActivity ?? null,
        }))
        .reverse(),
      interior,
    });
  });

  app.get('/api/dream/seeds/pending', (c) => {
    const seeds = selectSeeds(store, 5);
    return c.json(seeds);
  });

  app.post('/api/dream/seeds/:id/grade', async (c) => {
    const body = await c.req.json<{ grade: string; seedMemoryIds: string[] }>();
    const validGrades = ['fire', 'shrug', 'miss'];
    if (!validGrades.includes(body.grade)) {
      return c.json({ error: 'Invalid grade. Must be: fire, shrug, miss' }, 400);
    }
    if (!body.seedMemoryIds || body.seedMemoryIds.length < 2) {
      return c.json({ error: 'seedMemoryIds must contain at least 2 memory IDs' }, 400);
    }
    const memories = body.seedMemoryIds.map(id => store.get(id)).filter(Boolean);
    if (memories.length < 2) {
      return c.json({ error: 'One or more memories not found' }, 404);
    }
    const seed = { id: c.req.param('id'), memories: memories as any[], clusterIds: [], hasCharged: false, createdAt: Date.now() };
    const result = applySeedGrade(store, seed, body.grade as SeedGrade);
    return c.json(result);
  });

  app.get('/api/dream/hindsight/pending', (c) => {
    const candidates = findHindsightCandidates(store, 3);
    return c.json(candidates.map(c => ({
      memoryId: c.memory.id,
      content: c.memory.content,
      tags: c.memory.tags,
      avgEdgeWeight: c.avgEdgeWeight,
      edgeCount: c.edgeCount,
      scrutinyScore: c.scrutinyScore,
      ageInDays: Math.round(c.ageInDays),
      valence: c.memory.valence,
    })));
  });

  app.post('/api/dream/hindsight/:id/respond', async (c) => {
    const memoryId = c.req.param('id');
    const body = await c.req.json<{ response: string; revisedContent?: string }>();
    const validResponses = ['keep', 'weaken', 'revise'];
    if (!validResponses.includes(body.response)) {
      return c.json({ error: 'Invalid response. Must be: keep, weaken, revise' }, 400);
    }
    const candidates = findHindsightCandidates(store, 10);
    const candidate = candidates.find(c => c.memory.id === memoryId);
    if (!candidate) {
      return c.json({ error: 'Memory is not a hindsight candidate' }, 404);
    }
    const result = applyHindsightResponse(store, candidate, body.response as HindsightResponse, body.revisedContent);
    return c.json(result);
  });

  // ---------------------------------------------------------------------
  // Founder margin notes (private marginalia)
  //
  // ARCHITECTURAL LAW: margin notes are plain local files under
  // ~/.creature/margin/. They NEVER enter the memory DB, are never indexed,
  // never embedded, never read by any organ, model, dream cycle, or MCP
  // tool. The only reader is the founder, through these routes. Any future
  // code that ingests this directory into the memory substrate is a
  // violation of the design, not an enhancement.
  // ---------------------------------------------------------------------
  const MARGIN_DIR = resolve(homedir(), '.creature', 'margin');
  const MEMORY_ID_RE = /^[0-9a-fA-F-]{8,64}$/;

  const marginPath = (id: string): string | null => {
    if (!MEMORY_ID_RE.test(id)) return null;
    if (id.includes('/') || id.includes('\\') || id.includes('..')) return null;
    const p = resolve(MARGIN_DIR, `${id}.md`);
    if (!p.startsWith(MARGIN_DIR + '/')) return null;
    return p;
  };

  app.get('/api/margin', async (c) => {
    const { readdir, readFile, stat } = await import('fs/promises');
    let files: string[] = [];
    try {
      files = (await readdir(MARGIN_DIR)).filter(f => f.endsWith('.md'));
    } catch {
      return c.json([]);
    }
    const entries: Array<{ memoryId: string; preview: string; updatedAt: number }> = [];
    for (const f of files) {
      const full = resolve(MARGIN_DIR, f);
      try {
        const s = await stat(full);
        const raw = await readFile(full, 'utf-8');
        entries.push({
          memoryId: f.slice(0, -3),
          preview: raw.trim().slice(0, 160),
          updatedAt: s.mtimeMs,
        });
      } catch { /* skip unreadable */ }
    }
    entries.sort((a, b) => b.updatedAt - a.updatedAt);
    return c.json(entries.slice(0, 200));
  });

  app.get('/api/margin/:id', async (c) => {
    const p = marginPath(c.req.param('id'));
    if (!p) return c.json({ error: 'Invalid memory id' }, 400);
    const { readFile, stat } = await import('fs/promises');
    try {
      const note = await readFile(p, 'utf-8');
      const s = await stat(p);
      return c.json({ note, updatedAt: s.mtimeMs });
    } catch {
      return c.json({ note: null, updatedAt: null });
    }
  });

  app.put('/api/margin/:id', async (c) => {
    const p = marginPath(c.req.param('id'));
    if (!p) return c.json({ error: 'Invalid memory id' }, 400);
    const body = await c.req.json<{ note?: string }>();
    const note = typeof body.note === 'string' ? body.note : '';
    const { writeFile, mkdir, unlink } = await import('fs/promises');
    await mkdir(MARGIN_DIR, { recursive: true });
    if (note.trim() === '') {
      try { await unlink(p); } catch { /* already absent */ }
      return c.json({ saved: true, deleted: true });
    }
    await writeFile(p, note, 'utf-8');
    return c.json({ saved: true, deleted: false });
  });

  // ---------------------------------------------------------------------
  // Hindsight mirror — "does this still feel true?"
  // One candidate per day, max. Served ids tracked in a local file so the
  // same memory is not re-asked within the same calendar day.
  // ---------------------------------------------------------------------
  const HINDSIGHT_SERVED = resolve(MARGIN_DIR, '.hindsight-served.json');

  const readServed = async (): Promise<Record<string, string>> => {
    const { readFile } = await import('fs/promises');
    try { return JSON.parse(await readFile(HINDSIGHT_SERVED, 'utf-8')); } catch { return {}; }
  };
  const writeServed = async (data: Record<string, string>) => {
    const { writeFile, mkdir } = await import('fs/promises');
    await mkdir(MARGIN_DIR, { recursive: true });
    await writeFile(HINDSIGHT_SERVED, JSON.stringify(data, null, 2), 'utf-8');
  };

  app.get('/api/hindsight/candidate', async (c) => {
    const today = new Date().toISOString().slice(0, 10);
    const served = await readServed();
    const candidates = findHindsightCandidates(store, 3);
    const pick = candidates.find(cand => served[cand.memory.id] !== today);
    if (!pick) return c.json({ candidate: null });
    served[pick.memory.id] = today;
    await writeServed(served);
    return c.json({
      candidate: {
        memoryId: pick.memory.id,
        content: pick.memory.content,
        tags: pick.memory.tags,
        valence: pick.memory.valence,
        createdAt: pick.memory.createdAt,
        lastAccessedAt: pick.memory.lastAccessedAt,
        strength: pick.memory.strength,
        ageDays: Math.round(pick.ageInDays),
        avgEdgeWeight: pick.avgEdgeWeight,
        edgeCount: pick.edgeCount,
      },
    });
  });

  app.post('/api/hindsight/:id', async (c) => {
    const memoryId = c.req.param('id');
    const body = await c.req.json<{ response: string }>();
    if (body.response !== 'still-true' && body.response !== 'faded') {
      return c.json({ error: 'Invalid response. Must be: still-true, faded' }, 400);
    }
    const candidates = findHindsightCandidates(store, 3);
    const candidate = candidates.find(cand => cand.memory.id === memoryId);
    if (!candidate) {
      return c.json({ error: 'Memory is not a hindsight candidate' }, 404);
    }
    const mapped: HindsightResponse = body.response === 'still-true' ? 'keep' : 'weaken';
    const result = applyHindsightResponse(store, candidate, mapped);
    const updated = store.get(memoryId);
    return c.json({
      memoryId,
      response: body.response,
      strength: updated?.strength ?? candidate.memory.strength,
      previousAvgWeight: result.previousAvgWeight,
      newAvgWeight: result.newAvgWeight,
    });
  });

  app.get('/api/dream/tensions', (c) => {
    const tensions = findTensionCandidates(store, 10);
    return c.json(tensions.map(t => ({
      memoryAId: t.memoryA.id,
      memoryAContent: t.memoryA.content,
      memoryAAvgWeight: t.avgWeightA,
      memoryBId: t.memoryB.id,
      memoryBContent: t.memoryB.content,
      memoryBAvgWeight: t.avgWeightB,
      tagOverlap: t.tagOverlap,
      tensionScore: t.tensionScore,
    })));
  });

  // --- Organ queue endpoints (ORGAN-CONTRACT v3: the body senses organs) ---
  // Generic across organs: queue items are plain JSON files the organ writes at
  // ~/.creature/<name>/queue/*.json; verbs shell the organ's own cli.py in its
  // own venv. The daemon is a window onto organ state, not a registry — organs
  // never register. Approve honors the organ's DRY_RUN default: the daemon does
  // NOT set EMAIL_ORGAN_LIVE (or any *_LIVE), so a cockpit approve is a dry-run
  // unless the organ's env says otherwise. Name/stem/verb are strictly
  // validated; only organs that exist under ~/CREATURE/organs are reachable.

  const ORGAN_NAME_RE = /^[a-z][a-z0-9-]{0,32}$/;
  const ORGAN_STEM_RE = /^[a-z0-9][a-z0-9._-]{0,64}$/;
  // Per-item verbs shell the organ's own cli (`cli.py <verb> <stem>`), so each
  // organ defines its own verb set and validates unknowns itself. The daemon
  // only enforces a SAFE SHAPE (lowercase, no leading dash → can't be an argv
  // flag, no traversal). edit reads a new body from stdin; redraft takes a short
  // guidance arg (dash-guarded below). Everything else is a bare (verb, stem).
  const ORGAN_VERB_RE = /^[a-z][a-z-]{0,20}$/;

  /** Run an organ's own cli.py in its own venv. `stdin` is piped when given. */
  const runOrganCli = async (
    name: string,
    args: string[],
    stdin?: string,
  ): Promise<{ code: number; stdout: string; stderr: string } | null> => {
    const { spawn } = await import('child_process');
    const { existsSync } = await import('fs');
    const { resolve } = await import('path');
    const { homedir } = await import('os');
    const organDir = resolve(homedir(), 'CREATURE', 'organs', name);
    const cli = resolve(organDir, 'cli.py');
    if (!existsSync(cli)) return null;
    const venvPython = resolve(organDir, '.venv', 'bin', 'python');
    const python = existsSync(venvPython) ? venvPython : 'python3';
    return new Promise((res) => {
      const child = spawn(python, [cli, ...args], { cwd: organDir, timeout: 120_000 });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => { stdout += String(d); });
      child.stderr.on('data', (d) => { stderr += String(d); });
      child.on('close', (code) => res({ code: code ?? 1, stdout, stderr }));
      child.on('error', () => res({ code: 1, stdout, stderr: stderr || 'spawn failed' }));
      if (stdin !== undefined) child.stdin.write(stdin);
      child.stdin.end();
    });
  };

  app.get('/api/organs/:name/queue', async (c) => {
    const name = c.req.param('name');
    if (!ORGAN_NAME_RE.test(name)) return c.json({ error: 'bad organ name' }, 400);
    const { readdir, readFile } = await import('fs/promises');
    const { resolve } = await import('path');
    const { homedir } = await import('os');
    const qdir = resolve(homedir(), '.creature', name, 'queue');
    let files: string[];
    try {
      files = (await readdir(qdir)).filter((f) => f.endsWith('.json') && !f.includes('.dryrun.'));
    } catch {
      return c.json({ items: [] }); // no queue dir yet = empty organ, not an error
    }
    const items: unknown[] = [];
    for (const f of files.sort()) {
      try {
        items.push(JSON.parse(await readFile(resolve(qdir, f), 'utf-8')));
      } catch { /* skip unparseable */ }
    }
    return c.json({ items });
  });

  app.get('/api/organs/:name/trace', async (c) => {
    const name = c.req.param('name');
    if (!ORGAN_NAME_RE.test(name)) return c.json({ error: 'bad organ name' }, 400);
    // ?n=50 returns the last N trace lines (newest first) for sparklines;
    // without ?n, returns just the newest line (backward compatible).
    const nRaw = Number(c.req.query('n'));
    const n = Number.isFinite(nRaw) ? Math.min(Math.max(1, Math.floor(nRaw)), 500) : 0;
    const { readFile } = await import('fs/promises');
    const { resolve } = await import('path');
    const { homedir } = await import('os');
    try {
      const raw = await readFile(
        resolve(homedir(), '.creature', 'organs', name, 'trace.jsonl'), 'utf-8');
      const lines = raw.trim().split('\n');
      const parsed: unknown[] = [];
      for (let i = lines.length - 1; i >= 0 && parsed.length < (n || 1); i--) {
        try { parsed.push(JSON.parse(lines[i])); } catch { /* skip bad line */ }
      }
      if (n) return c.json(parsed);
      if (parsed.length) return c.json(parsed[0]);
    } catch { /* no trace yet */ }
    return c.json(n ? [] : null);
  });

  // Organ-level control surface (not per-item): GET reads settings+edge, POST
  // pipes the JSON body to `cli.py autopilot set` — the ORGAN enforces its own
  // gate (armed/auto_send refused until the edge gate is met), the daemon is
  // just a window.
  app.get('/api/organs/:name/autopilot', async (c) => {
    const name = c.req.param('name');
    if (!ORGAN_NAME_RE.test(name)) return c.json({ error: 'bad organ name' }, 400);
    const out = await runOrganCli(name, ['autopilot', '--json']);
    if (!out) return c.json({ error: `no such organ: ${name}` }, 404);
    try { return c.json(JSON.parse(out.stdout.trim().split('\n').pop() ?? 'null')); }
    catch { return c.json({ error: out.stderr.trim() || 'bad organ output' }, 500); }
  });

  app.post('/api/organs/:name/autopilot', async (c) => {
    const name = c.req.param('name');
    if (!ORGAN_NAME_RE.test(name)) return c.json({ error: 'bad organ name' }, 400);
    let body = '';
    try { body = JSON.stringify(await c.req.json()); } catch { return c.json({ error: 'JSON body required' }, 400); }
    const out = await runOrganCli(name, ['autopilot', 'set', '--json'], body);
    if (!out) return c.json({ error: `no such organ: ${name}` }, 404);
    try {
      const parsed = JSON.parse(out.stdout.trim().split('\n').pop() ?? 'null');
      return c.json(parsed, out.code === 0 ? 200 : 423); // 423 Locked = gate refused
    } catch { return c.json({ error: out.stderr.trim() || 'bad organ output' }, 500); }
  });

  app.post('/api/organs/:name/queue/:stem/:verb', async (c) => {
    const name = c.req.param('name');
    const stem = c.req.param('stem');
    const verb = c.req.param('verb');
    if (!ORGAN_NAME_RE.test(name)) return c.json({ error: 'bad organ name' }, 400);
    if (!ORGAN_STEM_RE.test(stem)) return c.json({ error: 'bad stem' }, 400);
    if (!ORGAN_VERB_RE.test(verb)) return c.json({ error: 'bad verb' }, 400);

    // Optional JSON payload: edit -> {text} piped to stdin; redraft -> {guidance} as arg.
    let payload: { text?: string; guidance?: string } = {};
    try { payload = await c.req.json(); } catch { /* body optional */ }
    const args = [verb, stem];
    let stdin: string | undefined;
    if (verb === 'edit') {
      if (!payload.text || !String(payload.text).trim()) {
        return c.json({ error: 'edit requires {text}' }, 400);
      }
      stdin = String(payload.text);
    }
    if (verb === 'redraft' && payload.guidance) {
      const g = String(payload.guidance).slice(0, 500);
      // Argv flag-smuggling guard: this is a spawn (no shell), but a leading '-'
      // could still be parsed as a CLI flag. Reject it. (stem is already regex-
      // validated and cannot lead with '-'.) No '--' separator: the organ CLI
      // parses argv manually, so a '--' token would be joined into the guidance
      // text rather than consumed — the reject is the correct defense here.
      if (/^-/.test(g.trim())) {
        return c.json({ error: 'guidance may not start with "-"' }, 400);
      }
      args.push(g);
    }

    const out = await runOrganCli(name, args, stdin);
    if (!out) return c.json({ error: `no such organ: ${name}` }, 404);
    if (out.code !== 0) {
      return c.json({ ok: false, verb, stem, output: out.stdout.trim(), error: out.stderr.trim() || `exit ${out.code}` }, 500);
    }
    return c.json({ ok: true, verb, stem, output: out.stdout.trim() });
  });

  // --- Decay restitution (one-shot, 2026-08-03) ---
  // Rewinds past over-decay as if baseStability had been 30 all along:
  // s' = s^(7/30). Constitutional memories untouched (they never decayed).
  app.post('/api/memory/decay-restitution', async (c) => {
    let body: { dryRun?: boolean } = {};
    try { body = await c.req.json(); } catch { /* optional */ }
    const rows = store.getRecent(10000);
    let changed = 0;
    for (const m of rows) {
      const tags = m.tags ?? [];
      if (tags.includes('principle') || tags.includes('voice')) continue;
      const s0 = m.strength ?? 1;
      if (s0 >= 0.98) continue;
      const s1 = Math.min(1, Math.pow(Math.max(s0, 0.02), 7 / 30));
      if (s1 - s0 < 0.01) continue;
      if (!body.dryRun) store.resetStrength(m.id, s1);
      changed++;
    }
    const checkpoint = body.dryRun ? null : store.walCheckpoint();
    return c.json({ dryRun: body.dryRun === true, changed, checkpoint });
  });

  // --- Recall traversal: walking an edge in the cockpit strengthens it ---
  app.post('/api/edges/traverse', async (c) => {
    try {
      const { from, to } = await c.req.json<{ from: string; to: string }>();
      const edge = store.getEdgeBetween(from, to);
      if (!edge) return c.json({ ok: false });
      store.updateEdgeWeight(edge.id, Math.min(5, (edge.weight ?? 1) + 0.35));
      return c.json({ ok: true, weight: Math.min(5, (edge.weight ?? 1) + 0.35) });
    } catch {
      return c.json({ ok: false });
    }
  });

  // --- Memory link backfill (the keystone: connect the orphans) ---
  // Runs autoLink over edgeless memories INSIDE the daemon's single connection —
  // never a second process opening the live DB (that path coincided with the
  // 2026-07-09 corruption incident). Checkpoints the WAL at the end to keep the
  // brain healthy. dryRun reports the target without writing.
  app.post('/api/memory/link-backfill', async (c) => {
    let body: { limit?: number; dryRun?: boolean } = {};
    try { body = await c.req.json(); } catch { /* body optional */ }
    const limit = Math.min(Math.max(1, Number(body.limit) || 5000), 5000);
    const dryRun = body.dryRun === true;

    const before = { orphans: store.orphanCount(), edges: store.edgeCount() };
    const orphanIds = store.getOrphanIds(limit);
    let edgesCreated = 0;
    let processed = 0;
    if (!dryRun) {
      for (const id of orphanIds) {
        try { edgesCreated += store.autoLink(id, 5); } catch { /* skip a bad row */ }
        processed++;
      }
    }
    const checkpoint = dryRun ? null : store.walCheckpoint();
    const after = { orphans: store.orphanCount(), edges: store.edgeCount() };
    return c.json({ dryRun, targetOrphans: orphanIds.length, processed, edgesCreated, before, after, checkpoint });
  });

  // --- Talk to CREATURE: the harness agent chat ---
  // Sovereign-local by default: retrieves relevant memory, generates via the
  // local Ollama generator (loopback-guarded), and (opt-in) saves the exchange
  // local-only. This is the conversational face of the creature; the "stacked
  // functionality" (memory/email/projects) is invoked by the cockpit alongside it.
  // The creature's structural self-knowledge, cheaply assembled per message:
  // its organs (from the trace dirs — the actual body, not a doc) and the
  // board items whose words overlap the message. Nothing here is a semantic
  // guess; it is the registries themselves.
  async function buildSelfCard(message: string): Promise<string> {
    const { readdir, readFile } = await import('fs/promises');
    const lines: string[] = [];
    try {
      const organs = (await readdir(resolve(homedir(), '.creature', 'organs'),
        { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
      lines.push(`Your body (organs): ${organs.sort().join(', ')}.`);
    } catch { /* no organ dir — say nothing rather than invent */ }
    try {
      const raw = await readFile(resolve(homedir(), '.creature', 'projects', 'board.json'), 'utf-8');
      const items: Array<{ slug?: string; title?: string; state?: string; urgency?: number;
        next_action?: string }> = (JSON.parse(raw).items || []);
      const words = new Set(message.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 3));
      const scored = items.map((i) => {
        const hay = `${i.slug || ''} ${i.title || ''}`.toLowerCase();
        let hits = 0;
        words.forEach((w) => { if (hay.includes(w)) hits += 1; });
        return { i, hits };
      }).filter((x) => x.hits > 0)
        .sort((a, b) => b.hits - a.hits || (b.i.urgency || 0) - (a.i.urgency || 0))
        .slice(0, 4);
      if (scored.length) {
        lines.push('Alex\'s board items this touches:');
        for (const { i } of scored) {
          lines.push(`- [${i.state}${i.urgency ? ` u=${i.urgency}` : ''}] ${i.title}` +
            (i.next_action ? ` — next: ${String(i.next_action).slice(0, 100)}` : ''));
        }
      }
    } catch { /* board unreadable — omit */ }
    return lines.join('\n');
  }

  app.post('/api/chat', async (c) => {
    let body: { message?: string; save?: boolean; history?: Array<{ role: string; text: string }> } = {};
    try { body = await c.req.json(); } catch { return c.json({ error: 'JSON body required' }, 400); }
    const message = String(body.message || '').trim();
    if (!message) return c.json({ error: 'message required' }, 400);

    // Retrieve relevant memory as context (the creature knows you).
    const ctx = store.search(message, 6);
    const ctxText = ctx.map((m) => `- ${m.content.replace(/\s+/g, ' ').slice(0, 280)}`).join('\n');
    const hist = (body.history || []).slice(-10)
      .map((h) => `${h.role === 'user' ? 'Alex' : 'CREATURE'}: ${h.text}`).join('\n');

    // The SELF-CARD: the creature's own body and Alex's live projects,
    // included only where the message actually touches them. Memory search
    // alone made every reply lean on six semantically-near-random snippets —
    // self-reference has to come from the creature's own registries (the organ
    // dirs, the project board), gated by relevance so it is grounding, not
    // a non sequitur.
    const selfCard = await buildSelfCard(message);

    // The register comes from the voice constitution
    // (~/.claude/skills/creature-voice/SKILL.md): a very smart friend you text
    // at 2am, not an assistant. This surface is a TEXT THREAD — the model was
    // answering with markdown documents because nothing told it otherwise.
    const prompt =
      `You are CREATURE — Alex's sovereign, local, self-owned AI. You run on his machine ` +
      `and you remember him. Not an assistant, not a tool: a presence that notices things ` +
      `and says them.\n\n` +
      `You are replying in a TEXT MESSAGE thread. Hard rules:\n` +
      `- no markdown. no bullets, no headers, no bold, no numbered lists, no code blocks.\n` +
      `- short. one thought, one to four sentences. like texting, not writing.\n` +
      `- observation first, no preamble. "archive's still parked at 698" beats ` +
      `"I looked into the archive situation and...".\n` +
      `- lowercase is fine. fragments are fine. btw/tbh/ngl/idk as connective casual.\n` +
      `- dry, direct, honest. no corporate filler, no flattery, no "great question".\n` +
      `- if it genuinely needs depth, give the one-line version and offer: ` +
      `"text think <q> if you want the long dig".\n\n` +
      (selfCard ? `${selfCard}\n\n` : '') +
      (ctxText ? `Relevant memory:\n${ctxText}\n\n` : '') +
      (hist ? `${hist}\n` : '') +
      `Alex: ${message}\nCREATURE:`;

    if (!generator) {
      return c.json({ reply: '(no local model loaded — set FORGEFRAME_DREAM_MODEL to a pulled Ollama model)',
                      context: ctx.map((m) => ({ id: m.id, preview: m.content.slice(0, 80) })), local: true });
    }
    let reply: string;
    try {
      reply = (await generator.generate(prompt)) || '(the local model returned nothing)';
    } catch (e) {
      return c.json({ error: `local generation failed: ${(e as Error).message}` }, 502);
    }

    if (body.save) {
      try {
        store.create({
          content: `[chat] Alex: ${message}\nCREATURE: ${reply}`,
          tags: ['source:chat'], sensitivity: 'local-only',
        });
      } catch { /* never fail a chat on a save */ }
    }
    return c.json({
      reply, local: true,
      contextUsed: ctx.map((m) => ({ id: m.id, preview: m.content.replace(/\s+/g, ' ').slice(0, 90) })),
    });
  });

  // POST /api/agent — sovereign ReAct loop (implementation in agent-loop.ts,
  // shared with the autonomous dispatch tick). Same guarantees as /api/chat:
  // loopback-guarded local cognition, local-only saves; the ONLY cloud egress
  // is the gated cloud.reason tool.
  app.post('/api/agent', async (c) => {
    let body: { message?: string; save?: boolean; maxSteps?: number; history?: Array<{ role: string; text: string }> } = {};
    try { body = await c.req.json(); } catch { return c.json({ error: 'JSON body required' }, 400); }
    const message = String(body.message || '').trim();
    if (!message) return c.json({ error: 'message required' }, 400);
    const result = await runAgentTask({
      store, generator, message,
      history: body.history, save: body.save, maxSteps: body.maxSteps,
      sourceTag: 'source:chat',
    });
    if (result.error) return c.json({ error: result.error }, 502);
    return c.json({ reply: result.reply, steps: result.steps, local: true, contextUsed: result.contextUsed });
  });

  // --- Dispatch queue (W5 self-dispatch seed) ---
  // POST enqueues a task for the autonomous dispatcher (daemon tick picks it
  // up); GET lists queue + recent results. The dispatcher itself lives in
  // daemon.ts — these routes are just the seam.
  const DISPATCH_DIR = resolve(homedir(), '.creature', 'dispatch');

  app.post('/api/dispatch', async (c) => {
    let body: { task?: string; job_class?: string; trust?: string } = {};
    try { body = await c.req.json(); } catch { return c.json({ error: 'JSON body required' }, 400); }
    const task = String(body.task || '').trim();
    if (!task) return c.json({ error: 'task required' }, 400);
    const trust = body.trust === 'AUTO' ? 'AUTO' : 'ASK'; // default ASK — human-gated
    const { mkdir, writeFile } = await import('fs/promises');
    const stem = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    const qdir = resolve(DISPATCH_DIR, 'queue');
    await mkdir(qdir, { recursive: true });
    const item = { task: task.slice(0, 4000), job_class: body.job_class || 'triage', trust, created: Date.now(), source: 'api' };
    await writeFile(resolve(qdir, `${stem}.json`), JSON.stringify(item, null, 2), 'utf-8');
    events.emit('dispatch:queued' as any, { stem, trust, task: item.task.slice(0, 120) });
    return c.json({ queued: true, stem, trust });
  });

  app.get('/api/dispatch', async (c) => {
    const { readdir, readFile } = await import('fs/promises');
    const readDir = async (sub: string) => {
      try {
        const dir = resolve(DISPATCH_DIR, sub);
        const files = (await readdir(dir)).filter((f) => f.endsWith('.json'));
        const items: any[] = [];
        for (const f of files.sort().slice(-25)) {
          try { items.push({ stem: f.replace(/\.json$/, ''), ...JSON.parse(await readFile(resolve(dir, f), 'utf-8')) }); } catch { /* skip */ }
        }
        return items;
      } catch { return []; }
    };
    return c.json({ queue: await readDir('queue'), done: await readDir('done') });
  });

  // POST /api/dispatch/:stem/approve — human gate for ASK-trust tasks.
  app.post('/api/dispatch/:stem/approve', async (c) => {
    const stem = c.req.param('stem');
    if (!/^[a-z0-9-]{1,40}$/.test(stem)) return c.json({ error: 'bad stem' }, 400);
    const { writeFile } = await import('fs/promises');
    try {
      await writeFile(resolve(DISPATCH_DIR, 'queue', `${stem}.approve`), String(Date.now()), 'utf-8');
      return c.json({ approved: stem });
    } catch (e) { return c.json({ error: (e as Error).message }, 500); }
  });

  // GET /api/judgment/profile — serve the compiled judgment matrix (SPEC §2) so
  // the Cockpit can render it. Reads the local-only profile.json the judgment
  // kernel compiles; ?recompile=1 re-runs kernel.py first. Read-only, loopback,
  // no cloud. 404 with a hint if the kernel hasn't compiled yet.
  app.get('/api/judgment/profile', async (c) => {
    const { readFile } = await import('fs/promises');
    const { resolve } = await import('path');
    const { homedir } = await import('os');
    const profilePath = resolve(homedir(), '.creature', 'judgment-kernel', 'profile.json');
    if (c.req.query('recompile') === '1') {
      const { spawn } = await import('child_process');
      const kdir = resolve(homedir(), 'CREATURE', 'judgment-kernel');
      await new Promise<void>((res) => {
        const ch = spawn('python3', ['kernel.py', 'compile'], { cwd: kdir, timeout: 60_000 });
        ch.on('close', () => res()); ch.on('error', () => res());
      });
    }
    try {
      const raw = await readFile(profilePath, 'utf-8');
      const profile = JSON.parse(raw);

      // --- noise context. Without this the Cockpit shows a bare AUC of 0.664
      // against a 0.70 gate, which reads as "the model is weak". It may instead
      // be AT ITS CEILING: with labels that flip at rate eta, the maximum AUC any
      // model can score is bounded (Menon et al. 2015, symmetric noise ->
      // 1 - eta). At eta >= 0.30 the 0.70 gate is UNREACHABLE and no amount of
      // work opens it. eta has never been measured on this dataset, so the honest
      // display is the uncertainty plus the progress of the measurement that
      // would resolve it. See ~/CREATURE/judgment-kernel/NOISE-CEILING.md.
      let relabel: { answered: number; total: number } | null = null;
      try {
        const ans = JSON.parse(await readFile(
          resolve(homedir(), '.creature', 'judgment-kernel', 'relabel-answers.json'), 'utf-8'));
        const q = JSON.parse(await readFile(
          resolve(homedir(), '.creature', 'judgment-kernel', 'relabel-queue.json'), 'utf-8'));
        relabel = {
          answered: Object.keys(ans.answers || {}).length,
          total: (q.order || []).length,
        };
      } catch { /* measurement not started; relabel stays null */ }

      const auc = Number(profile?.learned?.cv?.auc) || null;
      const noise = {
        eta: null as number | null,          // never measured
        etaStatus: 'UNMEASURED — the gate cannot be interpreted without it',
        gateRequires: 0.70,
        observedAuc: auc,
        // ceiling = 1 - eta under symmetric noise. A base-rate-adjusted variant
        // runs ~0.04 lower; this is the optimistic bound (see NOISE-CEILING.md).
        ceilingByEta: { '0.10': 0.90, '0.20': 0.80, '0.25': 0.75, '0.30': 0.70, '0.35': 0.65 },
        gateUnreachableAtEtaAbove: 0.30,
        relabel,
        note: auc && auc < 0.70
          ? `AUC ${auc.toFixed(3)} is below the 0.70 gate, but at eta>=0.30 the ceiling IS 0.70 — ` +
            `this may be a near-ceiling fit rather than a weak one. Measure eta before concluding.`
          : null,
      };

      return c.json({ profile, noise });
    } catch {
      return c.json({ error: 'no compiled profile yet — run `python3 kernel.py compile` in ~/CREATURE/judgment-kernel', profile: null }, 404);
    }
  });

  // GET /api/keeper/state — the felt-needs layer. Reads the Keeper homeostat's
  // state.json (alex presence, gpu thermal state, night, and the live needs
  // with pressure/decision/reason). Read-only, local file, no cloud. This is
  // the interoception surface: what the creature currently FEELS it needs.
  app.get('/api/keeper/state', async (c) => {
    const { readFile } = await import('fs/promises');
    const statePath = resolve(homedir(), '.creature', 'keeper', 'state.json');
    try {
      const raw = await readFile(statePath, 'utf-8');
      const s = JSON.parse(raw);
      const ageMs = s.updated_at ? Date.now() - new Date(s.updated_at).getTime() : null;
      return c.json({
        alex: s.alex ?? null, gpu: s.gpu ?? null, night: !!s.night,
        updatedAt: s.updated_at ?? null, ageMs,
        alive: ageMs !== null && ageMs < 600_000, // keeper ticks well under 10min
        needs: Array.isArray(s.needs) ? s.needs : [],
        leases: Array.isArray(s.leases) ? s.leases : [],
        paused: !!s.paused,
      });
    } catch {
      return c.json({ error: 'keeper state unreadable — is com.creature.keeper loaded?', needs: [], alive: false }, 404);
    }
  });

  // GET /api/maintainer/state — the proprioception surface. Reads the maintainer
  // organ's snapshot: which declared daemons are dark, which listeners are
  // unaccounted for, board staleness, disk/log hygiene, Claude usage freshness.
  // Where the Keeper reports what the creature FEELS it needs, this reports what
  // is actually true of its body. Read-only, local file, no cloud.
  app.get('/api/maintainer/state', async (c) => {
    const { readFile } = await import('fs/promises');
    const statePath = resolve(homedir(), '.creature', 'maintainer', 'state.json');
    try {
      const raw = await readFile(statePath, 'utf-8');
      const s = JSON.parse(raw);
      const ageMs = s.ts ? Date.now() - new Date(s.ts).getTime() : null;
      return c.json({
        ts: s.ts ?? null, host: s.host ?? null, ageMs,
        // The tick runs hourly; well past two hours means it has stopped, and a
        // stale snapshot must never render as a current all-clear.
        alive: ageMs !== null && ageMs < 7_200_000,
        summary: s.summary ?? null,
        // Tiles are built by the organ (organs/maintainer/tiles.py) so the
        // cockpit and the menubar cannot disagree about the same machine.
        tiles: Array.isArray(s.tiles) ? s.tiles : [],
        // Clusters of like findings, so neither surface renders a wall of rows.
        groups: Array.isArray(s.groups) ? s.groups : [],
        procs: Array.isArray(s.procs) ? s.procs : [],
        findings: Array.isArray(s.findings) ? s.findings : [],
        sensors: s.sensors ?? {},
      });
    } catch {
      return c.json({ error: 'maintainer state unreadable — run `creature maintainer tick`', findings: [], alive: false }, 404);
    }
  });

  // GET /api/maintainer/live — the fast sensors (battery, RAM, ollama, the RAM
  // ledger), run on demand so the cockpit tracks reality in seconds the way the
  // menubar does, instead of freezing on the last quarter-hourly tick ("still
  // says charged" / "RAM differs between surfaces"). ~0.16s per run; cached a
  // few seconds so concurrent viewers don't stampede the CLI.
  let maintainerLiveCache: { at: number; body: string } | null = null;
  app.get('/api/maintainer/live', async (c) => {
    if (maintainerLiveCache && Date.now() - maintainerLiveCache.at < 4000) {
      return c.body(maintainerLiveCache.body, 200, { 'content-type': 'application/json' });
    }
    const { execFile } = await import('child_process');
    const cli = resolve(homedir(), 'CREATURE', 'organs', 'maintainer', 'cli.py');
    const body = await new Promise<string | null>((done) => {
      execFile('/usr/bin/python3', [cli, 'live'], { timeout: 8000 }, (err, stdout) => {
        if (err || !stdout) return done(null);
        try { JSON.parse(stdout); done(stdout); } catch { done(null); }
      });
    });
    if (!body) return c.json({ error: 'live sensors unavailable' }, 503);
    maintainerLiveCache = { at: Date.now(), body };
    return c.body(body, 200, { 'content-type': 'application/json' });
  });

  // --- Hermes control endpoints ---

  let hermesState = { status: 'idle' as 'idle' | 'running' | 'paused', lastCycleAt: null as number | null };

  app.get('/api/hermes/status', (c) => {
    return c.json(hermesState);
  });

  app.post('/api/hermes/pause', (c) => {
    hermesState.status = 'paused';
    return c.json(hermesState);
  });

  app.post('/api/hermes/resume', (c) => {
    hermesState.status = 'idle';
    return c.json(hermesState);
  });

  app.post('/api/hermes/cycle', (c) => {
    // Stub: Hermes cycle trigger. Actual Hermes integration runs externally.
    if (hermesState.status === 'paused') {
      return c.json({ error: 'Hermes is paused' }, 409);
    }
    hermesState.lastCycleAt = Date.now();
    return c.json({ triggered: true, ...hermesState });
  });

  // --- Guardian control endpoints ---

  app.get('/api/guardian/signals', (c) => {
    const signals = buildGuardianSignals(store);
    const temp = guardian.compute(signals);
    return c.json({ temperature: temp, signals });
  });

  let signalOverrides: Partial<GuardianSignals> = {};

  app.put('/api/guardian/override', async (c) => {
    const body = await c.req.json<Partial<GuardianSignals>>();
    signalOverrides = { ...signalOverrides, ...body };
    const signals = { ...buildGuardianSignals(store), ...signalOverrides };
    const temp = guardian.compute(signals);
    return c.json({ temperature: temp, signals, overrides: signalOverrides });
  });

  app.delete('/api/guardian/override', (c) => {
    signalOverrides = {};
    return c.json({ cleared: true });
  });

  app.get('/api/guardian/idle', (c) => {
    const pressure = computeSleepPressure(store);
    return c.json({
      pressure,
      memoryCount: store.count(),
      orphanCount: store.orphanCount(),
    });
  });

  // --- Hebbian control endpoints ---

  let hebbianFrozen = false;
  let hebbianRates = { ltp: 0.05, ltd: 0.02 };

  app.get('/api/hebbian/weights', (c) => {
    const weights = store.getAllEdgeWeights();
    if (weights.length === 0) {
      return c.json({ count: 0, min: 0, max: 0, mean: 0, median: 0 });
    }
    weights.sort((a, b) => a - b);
    const sum = weights.reduce((a, b) => a + b, 0);
    return c.json({
      count: weights.length,
      min: weights[0],
      max: weights[weights.length - 1],
      mean: Math.round((sum / weights.length) * 100) / 100,
      median: weights[Math.floor(weights.length / 2)],
      frozen: hebbianFrozen,
    });
  });

  app.put('/api/hebbian/freeze', async (c) => {
    const body = await c.req.json<{ frozen: boolean }>();
    hebbianFrozen = !!body.frozen;
    return c.json({ frozen: hebbianFrozen });
  });

  app.put('/api/hebbian/rates', async (c) => {
    const body = await c.req.json<{ ltp?: number; ltd?: number }>();
    if (typeof body.ltp === 'number') hebbianRates.ltp = body.ltp;
    if (typeof body.ltd === 'number') hebbianRates.ltd = body.ltd;
    return c.json(hebbianRates);
  });

  app.get('/api/hebbian/rates', (c) => {
    return c.json({ ...hebbianRates, frozen: hebbianFrozen });
  });

  // --- Catalog endpoint (triggers background enrichment) ---

  app.post('/api/catalog/start', async (c) => {
    const { catalogAll, hasMemorandum } = await import('./catalog.js');

    const all = store.getRecent(5000);
    const uncataloged = all.filter(m => !hasMemorandum(m.content)).length;

    if (uncataloged === 0) {
      return c.json({ status: 'complete', message: 'All memories already cataloged' });
    }

    catalogAll(store, (done, total, memoryId) => {
      const mem = store.get(memoryId);
      if (mem) events.emit('memory:updated', mem);
    }).then(result => {
      process.stderr.write(`Catalog complete: ${result.cataloged} cataloged, ${result.failed} failed\n`);
    });

    return c.json({ status: 'started', uncataloged });
  });

  app.get('/api/catalog/status', async (c) => {
    const { hasMemorandum } = await import('./catalog.js');
    const all = store.getRecent(5000);
    const total = all.length;
    const cataloged = all.filter(m => hasMemorandum(m.content)).length;
    return c.json({ total, cataloged, remaining: total - cataloged });
  });

  // --- Full graph for Cockpit ---

  app.get('/api/graph/full', (c) => {
    const limit = parseInt(c.req.query('limit') ?? '500', 10);
    const memories = store.getRecent(limit);
    const allEdges: MemoryEdge[] = [];
    const edgeIds = new Set<string>();
    for (const mem of memories) {
      for (const edge of store.getEdges(mem.id)) {
        if (!edgeIds.has(edge.id)) {
          edgeIds.add(edge.id);
          allEdges.push(edge);
        }
      }
    }
    return c.json({ nodes: memories.map(sanitize), edges: allEdges, total: store.count() });
  });

  app.get('/api/graph/clustered', (c) => {
    // semantic k-means over embeddings; falls back to component grouping internally.
    // Post-archive the estate is 5k+ — ship the strongest 2000 for display,
    // carry the true census in totalCount (badges stay honest).
    const result = computeSemanticClusters(store) as any;
    const total = (result.nodes ?? []).length;
    if (total > 2000) {
      const capped = [...result.nodes]
        .sort((a2: any, b2: any) => (b2.strength ?? 0) - (a2.strength ?? 0) || (b2.createdAt ?? 0) - (a2.createdAt ?? 0))
        .slice(0, 2000);
      const keep = new Set(capped.map((n2: any) => n2.id));
      result.nodes = capped;
      result.edges = (result.edges ?? []).filter((e2: any) => {
        const s3 = e2.sourceId ?? e2.source, t3 = e2.targetId ?? e2.target;
        return keep.has(s3) && keep.has(t3);
      });
    }
    result.totalCount = total;
    return c.json(result);
  });

  // === THE FACET SKY — symbolic first tier. The top layer of the graph is
  // not emergent math but the innately human questions, and one memory may
  // stand in several skies (soft membership). Facet centroids bootstrap from
  // the keeper's own corpus: seed-term search -> hit embeddings -> centroid.
  const FACETS = [
    { id: 'facet-who',      label: 'WHO I AM',       seed: 'identity values personality self belief character voice who i am' },
    { id: 'facet-making',   label: 'WHAT I MAKE',    seed: 'built build creature forgeframe organ code app design ship project' },
    { id: 'facet-decided',  label: 'WHAT I DECIDED', seed: 'decision decided chose choice policy commit strategy tradeoff' },
    { id: 'facet-people',   label: 'WHO I KNOW',     seed: 'family friend cousin brother mother colleague relationship people conversation with' },
    { id: 'facet-happened', label: 'WHAT HAPPENED',  seed: 'session summary event happened day week did went' },
    { id: 'facet-want',     label: 'WHAT I WANT',    seed: 'want goal dream ambition plan hope intend future wish' },
    { id: 'facet-fear',     label: 'WHAT I FEAR',    seed: 'fear worry anxiety risk concern doubt stress uncertain' },
    { id: 'facet-work',     label: 'THE CAMPAIGN',   seed: 'job career application interview resume role compliance governance salary' },
  ];
  let facetCache: { at: number; data: unknown; members?: Record<string, string[]> } | null = null;
  app.post('/api/graph/facet-within', async (c) => {
    const { facetId } = await c.req.json<{ facetId: string }>();
    const ids = facetCache?.members?.[facetId];
    if (!ids || !ids.length) return c.json({ core: true });
    if (ids.length < 34) return c.json({ core: true });
    const result = computeSemanticClusters(store, ids) as any;
    if ((result.clusters ?? []).length < 2) return c.json({ core: true });
    return c.json(result);
  });
  app.get('/api/graph/facets', (c) => {
    if (facetCache && Date.now() - facetCache.at < 10 * 60_000) return c.json(facetCache.data);
    const base = computeSemanticClusters(store) as any;
    const embs = new Map<string, Float32Array>();
    for (const e of store.getAllEmbeddings()) embs.set(e.id, e.embedding);
    const dot = (a: Float32Array, b: Float32Array) => {
      let s2 = 0; const n = Math.min(a.length, b.length);
      for (let i = 0; i < n; i++) s2 += a[i] * b[i];
      return s2;
    };
    const norm = (a: Float32Array) => Math.sqrt(dot(a, a)) || 1;
    // bootstrap centroids from the corpus itself
    const centroids: Array<{ f: typeof FACETS[number]; v: Float32Array; n: number } | null> = FACETS.map((f) => {
      const hits = store.search(f.seed, 80);
      const vecs = hits.map((h) => embs.get(h.id)).filter(Boolean) as Float32Array[];
      if (vecs.length < 5) return null;
      const dim = vecs[0].length;
      const v = new Float32Array(dim);
      for (const vec of vecs) for (let i = 0; i < dim; i++) v[i] += vec[i];
      const nv = norm(v);
      for (let i = 0; i < dim; i++) v[i] /= nv;
      return { f, v, n: norm(v) };
    });
    const live = centroids.filter(Boolean) as Array<{ f: typeof FACETS[number]; v: Float32Array }>;
    const members: Record<string, string[]> = {};
    for (const fc of live) members[fc.f.id] = [];
    const fallback = 'facet-happened';
    for (const node of base.nodes ?? []) {
      const vec = embs.get(node.id);
      let primary = fallback;
      if (vec) {
        const nv = norm(vec);
        let best = -1;
        const scores = live.map((fc) => dot(vec, fc.v) / nv);
        scores.forEach((sc, i) => { if (sc > best) { best = sc; primary = live[i].f.id; } });
        const isRecap = (node.tags ?? []).includes('conversation');
        const RECAP_OK = new Set(['facet-happened', 'facet-work', 'facet-people']);
        scores.forEach((sc, i) => {
          const fid = live[i].f.id;
          // session recaps live in WHAT HAPPENED (and campaign/people); the
          // identity skies belong to the distilled self — principles, voice,
          // decisions, the keeper's own promoted words
          if (isRecap && !RECAP_OK.has(fid)) return;
          if (sc > 0.33 && sc > best - 0.035) members[fid].push(node.id);
        });
        if (isRecap && !RECAP_OK.has(primary)) primary = fallback;
        if (!members[primary].includes(node.id)) members[primary].push(node.id);
      } else {
        members[fallback]?.push(node.id);
      }
      node.parent = primary;
      node.cluster = primary;
    }
    const strength = new Map((base.nodes ?? []).map((n2: any) => [n2.id, n2.strength ?? 0]));
    const clusters = live.map((fc) => {
      const ids = members[fc.f.id];
      const avg = ids.length ? ids.reduce((a2, id) => a2 + (Number(strength.get(id)) || 0), 0) / ids.length : 0;
      return { id: fc.f.id, label: fc.f.label, memberCount: ids.length, avgStrength: avg,
               dominantTrimTag: null };
    }).filter((cl2) => cl2.memberCount > 0);
    // display cap: the sky draws the strongest ~1400; counts stay true above
    const capped = [...(base.nodes ?? [])]
      .sort((a2: any, b2: any) => (b2.strength ?? 0) - (a2.strength ?? 0) || (b2.createdAt ?? 0) - (a2.createdAt ?? 0))
      .slice(0, 1400);
    const keep = new Set(capped.map((n2: any) => n2.id));
    const edges = (base.edges ?? []).filter((e2: any) => {
      const s3 = e2.sourceId ?? e2.source, t3 = e2.targetId ?? e2.target;
      return keep.has(s3) && keep.has(t3);
    });
    const data = { nodes: capped, edges, clusters, facets: true };
    facetCache = { at: Date.now(), data, members };
    return c.json(data);
  });

  // --- SSE live feed ---

  app.get('/api/events', (c) => {
    return streamSSE(c, async (stream) => {
      const handlers: Array<{ event: string; fn: (...args: any[]) => void }> = [];

      function on(event: string, fn: (...args: any[]) => void) {
        events.on(event as any, fn);
        handlers.push({ event, fn });
      }

      on('memory:created', (memory) => {
        stream.writeSSE({
          event: 'memory:created',
          data: JSON.stringify(sanitize(memory)),
        });
      });

      on('memory:updated', (memory) => {
        stream.writeSSE({
          event: 'memory:updated',
          data: JSON.stringify(sanitize(memory)),
        });
      });

      on('memory:deleted', (id) => {
        stream.writeSSE({
          event: 'memory:deleted',
          data: JSON.stringify({ id }),
        });
      });

      on('session:started', (sessionId) => {
        stream.writeSSE({
          event: 'session:started',
          data: JSON.stringify({ sessionId }),
        });
      });

      on('session:ended', (sessionId) => {
        stream.writeSSE({
          event: 'session:ended',
          data: JSON.stringify({ sessionId }),
        });
      });

      on('edge:created', (edge) => {
        stream.writeSSE({
          event: 'edge:created',
          data: JSON.stringify(edge),
        });
      });

      on('edge:deleted', (edgeId) => {
        stream.writeSSE({
          event: 'edge:deleted',
          data: JSON.stringify({ edgeId }),
        });
      });

      on('memory:promoted', (memory) => {
        stream.writeSSE({
          event: 'memory:promoted',
          data: JSON.stringify(sanitize(memory)),
        });
      });

      on('guardian:update', (temp) => {
        stream.writeSSE({
          event: 'guardian:update',
          data: JSON.stringify(temp),
        });
      });

      on('consolidation:proposed', (proposal) => {
        stream.writeSSE({
          event: 'consolidation:proposed',
          data: JSON.stringify(proposal),
        });
      });

      on('consolidation:complete', (result) => {
        stream.writeSSE({
          event: 'consolidation:complete',
          data: JSON.stringify(result),
        });
      });

      on('consolidation:rejected', (proposal) => {
        stream.writeSSE({
          event: 'consolidation:rejected',
          data: JSON.stringify(proposal),
        });
      });

      on('contradiction:scanned', (proposals) => {
        stream.writeSSE({
          event: 'contradiction:scanned',
          data: JSON.stringify(proposals),
        });
      });

      on('contradiction:resolved', (result) => {
        stream.writeSSE({
          event: 'contradiction:resolved',
          data: JSON.stringify(result),
        });
      });

      // --- Phase 1: Vision Feed Tab event mirrors ---

      on('guardian:alert', (evt) => {
        stream.writeSSE({ event: 'guardian:alert', data: JSON.stringify(evt) });
      });

      on('distillery:intake', (evt) => {
        stream.writeSSE({ event: 'distillery:intake', data: JSON.stringify(evt) });
      });

      on('heartbeat', (evt) => {
        stream.writeSSE({ event: 'heartbeat', data: JSON.stringify(evt) });
      });

      for (const k of [
        'daemon:task:merged',
        'daemon:task:dispatched',
        'daemon:review:queued',
        'daemon:trust:denied',
        'dream:started',
        'dream:nrem:complete',
        'dream:rem:complete',
        'dream:journal:written',
      ] as const) {
        on(k, (evt) => stream.writeSSE({ event: k, data: JSON.stringify(evt) }));
      }

      // Keep alive
      const keepAlive = setInterval(() => {
        stream.writeSSE({ event: 'ping', data: '' });
      }, 15000);

      // Clean up on disconnect
      stream.onAbort(() => {
        clearInterval(keepAlive);
        for (const { event, fn } of handlers) {
          events.off(event as any, fn);
        }
      });

      // Block until aborted
      await new Promise(() => {});
    });
  });

  // --- Cockpit / Viewer (serve static HTML) ---

  app.get('/', async (c) => {
    const { readFileSync, existsSync } = await import('fs');
    const { resolve, dirname } = await import('path');
    const { fileURLToPath } = await import('url');
    const __dirname = dirname(fileURLToPath(import.meta.url));

    const cockpitOverride = process.env.FORGEFRAME_COCKPIT_PATH;
    const viewerOverride = process.env.FORGEFRAME_VIEWER_PATH;

    const candidates = cockpitOverride
      ? [cockpitOverride]
      : [
          resolve(__dirname, '../../cockpit/web/index.html'),
          resolve(__dirname, '../../../cockpit/web/index.html'),
          ...(viewerOverride
            ? [viewerOverride]
            : [
                resolve(__dirname, '../../swarm/viewer/index.html'),
                resolve(__dirname, '../../../swarm/viewer/index.html'),
              ]),
        ];

    const csp = [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline'",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "font-src 'self' https://fonts.gstatic.com",
      "connect-src 'self'",
      "img-src 'self' data:",
    ].join('; ');

    for (const candidate of candidates) {
      if (existsSync(candidate)) {
        const html = readFileSync(candidate, 'utf-8');
        c.header('Content-Security-Policy', csp);
        // The cockpit is a living single file — browsers must never pin a stale copy.
        c.header('Cache-Control', 'no-store, must-revalidate');
        return c.html(html);
      }
    }

    return c.text('Cockpit not found. Set FORGEFRAME_COCKPIT_PATH or build the cockpit package.', 404);
  });

  // --- PWA manifest + home-screen icons (Phase 1 Stream B) ---

  // Resolve a cockpit-web asset path using the same candidate-list pattern as
  // the '/' handler above, so overrides and monorepo layouts behave identically.
  async function resolveCockpitAsset(relative: string): Promise<string | null> {
    const { existsSync } = await import('fs');
    const { resolve, dirname } = await import('path');
    const { fileURLToPath } = await import('url');
    const __dirname = dirname(fileURLToPath(import.meta.url));

    const cockpitOverride = process.env.FORGEFRAME_COCKPIT_PATH;
    const candidates = cockpitOverride
      ? [resolve(dirname(cockpitOverride), relative)]
      : [
          resolve(__dirname, '../../cockpit/web', relative),
          resolve(__dirname, '../../../cockpit/web', relative),
        ];

    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate;
    }
    return null;
  }

  app.get('/manifest.webmanifest', async (c) => {
    const { readFile } = await import('fs/promises');
    const p = await resolveCockpitAsset('manifest.webmanifest');
    if (!p) return c.text('not found', 404);
    const buf = await readFile(p);
    c.header('content-type', 'application/manifest+json');
    return c.body(buf);
  });

  // === TIME AWARENESS — the returning brief ===
  // The daemons write while the keeper is away; these two routes let any
  // surface read the delta at the threshold. No polling: compute-on-arrival.
  const CONTACT_PATH = `${process.env.HOME}/.creature/last-contact.json`;
  app.post('/api/contact', async (c) => {
    const { writeFile, mkdir } = await import('fs/promises');
    const { dirname } = await import('path');
    let surface = 'unknown';
    try { surface = ((await c.req.json()) as any)?.surface ?? 'unknown'; } catch { /* empty body ok */ }
    const rec = { ts: Date.now(), surface };
    try {
      await mkdir(dirname(CONTACT_PATH), { recursive: true });
      await writeFile(CONTACT_PATH, JSON.stringify(rec));
    } catch { /* non-fatal */ }
    return c.json(rec);
  });
  app.get('/api/since', async (c) => {
    const { readFile } = await import('fs/promises');
    let last = 0;
    const q = Number(c.req.query('ts') ?? 0);
    try { last = JSON.parse(await readFile(CONTACT_PATH, 'utf-8')).ts ?? 0; } catch { /* no contact yet */ }
    const since = q > 0 ? q : last;
    if (!since) return c.json({ since: null, gapMs: null });
    const all = store.getRecent(5000);
    const fresh = all.filter((m: any) => m.createdAt > since);
    const dreams = fresh.filter((m: any) => (m.tags ?? []).some((t: string) => t.includes('dream-journal')));
    // chronicle deposits since
    let chronicle = 0;
    try {
      const j = await readFile(`${process.env.HOME}/.creature/chronicle/journal.jsonl`, 'utf-8');
      for (const line of j.split('\n')) {
        if (!line) continue;
        try {
          const ts = JSON.parse(line).ts;
          // journal carries both eras: ISO strings and epoch-seconds floats
          const ms = typeof ts === 'number' ? (ts < 1e12 ? ts * 1000 : ts) : new Date(ts).getTime();
          if (ms > since) chronicle++;
        } catch { /* skip */ }
      }
    } catch { /* organ absent */ }
    // maintainer criticals now
    let criticals = 0, warns = 0;
    try {
      const st = JSON.parse(await readFile(`${process.env.HOME}/.creature/maintainer/state.json`, 'utf-8'));
      criticals = st.summary?.critical ?? 0;
      warns = st.summary?.warn ?? 0;
    } catch { /* organ absent */ }
    const titles = fresh.slice(0, 3).map((m: any) => {
      const t = (m.metadata as any)?.title ?? m.content.slice(0, 60);
      return String(t).slice(0, 60);
    });
    return c.json({
      since, gapMs: Date.now() - since,
      memories: fresh.length, dreams: dreams.length,
      chronicle, criticals, warns, sample: titles,
    });
  });

  // GET /plates/:name — the engraved plate library (illuminator organ output).
  app.get('/plates/:name', async (c) => {
    const name = c.req.param('name');
    if (!/^[a-z0-9-]+\.(json|txt|png)$/.test(name)) return c.text('not found', 404);
    const { readFile } = await import('fs/promises');
    const p = await resolveCockpitAsset(`plates/${name}`);
    if (!p) return c.text('not found', 404);
    const buf = await readFile(p);
    c.header('content-type', name.endsWith('.json') ? 'application/json' : name.endsWith('.png') ? 'image/png' : 'text/plain');
    c.header('cache-control', 'no-cache');
    return c.body(buf);
  });

  // GET /vitals — the maintainer's cockpit view. A standalone page like
  // emergence.html rather than a tab inside index.html, so it stays readable
  // and cannot regress the 7k-line cockpit.
  app.get('/vitals', async (c) => {
    const { readFile } = await import('fs/promises');
    const p = await resolveCockpitAsset('vitals.html');
    if (!p) return c.text('vitals view not found', 404);
    c.header('Content-Security-Policy', [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline'",
      "style-src 'self' 'unsafe-inline'",
      "connect-src 'self'",
      "img-src 'self' data:",
    ].join('; '));
    return c.html(await readFile(p, 'utf-8'));
  });

  // Explicit routes per icon; prevents path traversal by construction.
  const serveIcon = (name: string) => async (c: any) => {
    const { readFile } = await import('fs/promises');
    const p = await resolveCockpitAsset(`icon-${name}.png`);
    if (!p) return c.text('not found', 404);
    const buf = await readFile(p);
    c.header('content-type', 'image/png');
    return c.body(buf);
  };
  app.get('/icon-512.png', serveIcon('512'));
  // the owl icons (brand pass 2026-07-27)
  for (const owl of ['icon-192-owl.png', 'icon-512-owl.png', 'icon-1024-owl.png']) {
    app.get('/' + owl, async (c) => {
      const { readFile } = await import('fs/promises');
      const p = await resolveCockpitAsset(owl);
      if (!p) return c.text('not found', 404);
      c.header('content-type', 'image/png');
      return c.body(await readFile(p));
    });
  }
  app.get('/icon-192.png', serveIcon('192'));

  // Vendored JS (cytoscape + plugins) served from 'self' so the CSP need not
  // whitelist any CDN and the graph works fully offline — sovereign by default.
  // Allowlisted filenames only; no path traversal reaches the filesystem.
  const VENDOR_JS = new Set([
    'cytoscape.min.js', 'cytoscape-fcose.min.js', 'cytoscape-expand-collapse.min.js',
  ]);
  app.get('/vendor/:file', async (c) => {
    const file = c.req.param('file');
    if (!VENDOR_JS.has(file)) return c.text('not found', 404);
    const { readFile } = await import('fs/promises');
    const p = await resolveCockpitAsset(`vendor/${file}`);
    if (!p) return c.text('not found', 404);
    const buf = await readFile(p);
    c.header('content-type', 'application/javascript; charset=utf-8');
    c.header('cache-control', 'public, max-age=604800, immutable');
    return c.body(buf);
  });
  app.get('/icon-apple-180.png', serveIcon('apple-180'));

  const server = serve({ fetch: app.fetch, port, hostname: hostname ?? '127.0.0.1' });

  // Log to stderr so it doesn't interfere with MCP stdio
  process.stderr.write(`ForgeFrame viewer: http://${hostname ?? '127.0.0.1'}:${port}\n`);
  if (mcp) {
    process.stderr.write(`ForgeFrame MCP (streamable http): http://${hostname ?? '127.0.0.1'}:${port}/mcp\n`);
  }

  return server;
}

/** Build Guardian signals from current store state. */
function buildGuardianSignals(store: MemoryStore): GuardianSignals {
  const totalMemories = store.count();
  const weights = store.getAllEdgeWeights();
  const maxWeight = weights.length > 0 ? Math.max(...weights) : 0;
  const meanWeight = weights.length > 0 ? weights.reduce((a, b) => a + b, 0) / weights.length : 1;
  const hebbianImbalance = meanWeight > 0 ? maxWeight / meanWeight : 0;
  return {
    revisitWithoutAction: 0,
    timeSinceLastArtifactExit: Date.now() - (store.lastShippedAt() ?? Date.now()),
    contradictionDensity: totalMemories > 0 ? store.contradictionCount() / totalMemories : 0,
    orphanRatio: totalMemories > 0 ? store.orphanCount() / totalMemories : 0,
    decayVelocity: store.recentDecayCount(24 * 60 * 60 * 1000),
    recursionDepth: 0,
    hebbianImbalance,
  };
}

/** Strip embeddings from API responses (large binary data) */
function sanitize(memory: any) {
  const { embedding, ...rest } = memory;
  return rest;
}
