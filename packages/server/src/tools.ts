/**
 * @forgeframe/server — MCP Tool Handlers
 */

import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Memory, MemoryStore, MemoryRetriever, Session, Embedder, Generator, MeStatePayload, Sensitivity } from '@forgeframe/memory';
import {
  GuardianComputer,
  ConsolidationEngine,
  ContradictionEngine,
  buildRoadmap,
  loadLatestMeState,
} from '@forgeframe/memory';
import type { ProvenanceLogger } from './provenance.js';
import type { ServerEvents } from './events.js';
import type { ServerConfig } from './config.js';
import { sovereigntyCheck } from './sovereignty.js';
import { applySeam, type SeamTier } from './seam.js';
import { coerceArray, coerceInt, coerceNumber } from './zod-coerce.js';

const startTime = Date.now();

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

function toolResult(data: unknown): ToolResult {
  return { content: [{ type: 'text' as const, text: JSON.stringify(data) }] };
}

function toolError(err: unknown): ToolResult {
  const message = err instanceof Error ? err.message : String(err);
  return {
    content: [{ type: 'text' as const, text: JSON.stringify({ error: message }) }],
    isError: true,
  };
}

/** Compact memory shape for hydration — matches memory_roadmap's shape. */
export interface HydrationMemory {
  id: string;
  content: string;
  strength: number;
  tags: string[];
  createdAt: number;
  lastAccessedAt: number;
  // Sovereignty tier. Propagated so hydration consumers can see at a glance
  // which memories are safe to surface to frontier models.
  sensitivity: Sensitivity;
}

/** me:state payload + the sensitivity of the underlying memory row. */
export interface HydrationMeState extends MeStatePayload {
  sensitivity: Sensitivity;
}

export interface HydrationPayload {
  me: HydrationMeState | null;
  entrenched: HydrationMemory[];
  active: HydrationMemory[];
  drifting: HydrationMemory[];
  /** Voice constitution from the creature-voice+principle memory, if present. */
  creatureVoice: string | null;
}

function shapeHydrationMemory(m: Memory): HydrationMemory {
  return {
    id: m.id,
    content: m.content.slice(0, 200),
    strength: m.strength,
    tags: m.tags,
    createdAt: m.createdAt,
    lastAccessedAt: m.lastAccessedAt,
    sensitivity: m.sensitivity,
  };
}

function emptyHydration(): HydrationPayload {
  return { me: null, entrenched: [], active: [], drifting: [], creatureVoice: null };
}

/**
 * Build the session_start hydration payload by composing loadLatestMeState
 * and buildRoadmap. Never throws — on failure returns an empty payload and
 * logs a structured line prefixed `[session_start]`. Hydration is an
 * add-on to session creation; it must not block session availability.
 *
 * Exported for direct testing.
 */
export async function buildSessionHydration(opts: {
  store: MemoryStore;
  /** Max memories per bucket. Default 10 — hydration stays lean. */
  maxPerBucket?: number;
  /** Structured logger. Defaults to console.warn with [session_start] prefix. */
  log?: (line: string) => void;
  /**
   * Seam tier for this caller's session. When omitted the seam resolves from
   * FORGEFRAME_SEAM (stdio path). Explicit tiers come from the Streamable
   * HTTP transport's per-connection token mapping.
   */
  seamTier?: SeamTier;
}): Promise<HydrationPayload> {
  const {
    store,
    maxPerBucket = 10,
    // eslint-disable-next-line no-console
    log = (line: string) => console.warn(line),
    seamTier,
  } = opts;

  const [meResult, roadmapResult] = await Promise.allSettled([
    loadLatestMeState({ store }),
    buildRoadmap({ store, maxPerBucket }),
  ]);

  const payload = emptyHydration();

  if (meResult.status === 'fulfilled') {
    const row = meResult.value;
    // Seam: the me:state payload is parsed FROM the memory's content, so a
    // redacted content string cannot carry a partial payload. If the row does
    // not pass the seam fully intact, withhold the whole payload (fail closed).
    const seamed = row ? applySeam([row], seamTier)[0] : undefined;
    payload.me = row && seamed && seamed.content === row.content
      ? { ...row.payload, sensitivity: row.sensitivity }
      : null;
  } else {
    const reason = meResult.reason instanceof Error
      ? meResult.reason.message
      : String(meResult.reason);
    log(`[session_start] hydration me:state failed: ${reason}`);
  }

  if (roadmapResult.status === 'fulfilled') {
    payload.entrenched = applySeam(roadmapResult.value.entrenched, seamTier).map(shapeHydrationMemory);
    payload.active = applySeam(roadmapResult.value.active, seamTier).map(shapeHydrationMemory);
    payload.drifting = applySeam(roadmapResult.value.drifting, seamTier).map(shapeHydrationMemory);
  } else {
    const reason = roadmapResult.reason instanceof Error
      ? roadmapResult.reason.message
      : String(roadmapResult.reason);
    log(`[session_start] hydration roadmap failed: ${reason}`);
  }

  // Pull the creature-voice constitutional memory if it exists.
  // CREATURE OS surfaces consume this field to inject the voice constitution
  // into their system prompts. See: CREATURE OS Phase 1 spec
  // (docs/superpowers/specs/2026-04-25-creature-os-design.md §Channel adaptation)
  // and Stream E brief (~/.creature/sprint/briefs/E-creature-os.md).
  try {
    const candidates = store.listByTag('creature-voice', 10);
    const constitutional = candidates.find(
      m => m.tags.includes('creature-voice') && m.tags.includes('principle')
    );
    if (constitutional) {
      // Seam: a withheld marker is not a usable voice constitution — only
      // surface the voice if it passes the seam fully intact (fail closed).
      const seamed = applySeam([constitutional], seamTier)[0];
      if (seamed && seamed.content === constitutional.content) {
        payload.creatureVoice = constitutional.content;
      }
    }
  } catch {
    log('[session_start] hydration creature-voice failed: store error');
  }

  return payload;
}

export function registerTools(
  server: McpServer,
  store: MemoryStore,
  retriever: MemoryRetriever,
  embedder: Embedder | null,
  generator: Generator,
  provenance: ProvenanceLogger,
  events: ServerEvents,
  config: ServerConfig,
  session: Session,
  /**
   * Seam tier for this server instance's caller. Omitted on the stdio path
   * (tier resolves per-call from FORGEFRAME_SEAM, fail closed). The
   * Streamable HTTP transport passes the tier resolved from the caller's
   * bearer token, fixed for the lifetime of the MCP session.
   */
  seamTier?: SeamTier,
): void {
  const sessionRef = { current: session };
  const guardian = new GuardianComputer();
  const consolidation = new ConsolidationEngine(store, generator);
  const contradictions = new ContradictionEngine(store, generator);

  server.tool(
    'memory_save',
    'Save a memory for later retrieval',
    {
      content: z.string().describe('The content to remember'),
      tags: coerceArray(z.string()).optional().describe('Tags for categorization'),
      metadata: z.record(z.unknown()).optional().describe('Arbitrary metadata'),
      valence: z.enum(['charged', 'neutral', 'grounding']).optional()
        .describe('Emotional valence (auto-classified if omitted)'),
      sensitivity: z.enum(['public', 'sensitive', 'local-only']).optional()
        .describe("Sovereignty tier. 'public' = may cross to frontier models; 'sensitive' (default) = content withheld at the frontier seam; 'local-only' = never leaves local inference."),
      createdAt: coerceInt().optional()
        .describe('Archive backfill only: historical creation time in ms since epoch'),
    },
    async ({ content, tags, metadata, valence, sensitivity, createdAt }) => {
      try {
        let embedding: number[] | undefined;
        if (embedder) {
          const vec = await embedder.embed(content);
          if (vec) embedding = vec;
        }

        const memory = store.create({
          content,
          embedding,
          tags: tags ?? [],
          metadata: metadata ?? {},
          sessionId: sessionRef.current.id,
          valence,
          // Default flip (seam enforcement): unspecified sensitivity is
          // 'sensitive', not 'public'. Explicit values are respected.
          sensitivity: sensitivity ?? 'sensitive',
          createdAt,
        });

        provenance.log({
          timestamp: Date.now(),
          action: 'memory_save',
          memoryId: memory.id,
          sessionId: sessionRef.current.id,
        });

        events.emit('memory:created', memory);

        return toolResult(memory);
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    'memory_search',
    'Search memories by query. Each result includes validity (1 = current, 0 = superseded by a newer memory) and neighbors (ids of up to 10 memories connected by any edge, strongest first).',
    {
      query: z.string().describe('Search query'),
      limit: coerceInt().optional().describe('Max results (default 10)'),
      tags: coerceArray(z.string()).optional().describe('Filter by tags'),
      minStrength: coerceNumber().optional().describe('Minimum memory strength (0-1)'),
    },
    async ({ query, limit, tags, minStrength }) => {
      try {
        const results = await retriever.semanticQuery({
          text: query,
          limit: limit ?? 10,
          tags,
          minStrength,
        });

        // Recall-through-edge strengthening (MemoryBank move, 2026-08-06):
        // memories retrieved TOGETHER that share an edge earn that edge a
        // bump — the weave that answers real questions survives LTD; the
        // rest composts. Capped, fail-silent.
        try {
          const rids = (results as any[]).slice(0, 8).map((r: any) => r.memory?.id ?? r.id).filter(Boolean);
          let bumps = 0;
          for (let i = 0; i < rids.length && bumps < 12; i++) {
            for (let j = i + 1; j < rids.length && bumps < 12; j++) {
              const edge = store.getEdgeBetween(rids[i], rids[j]);
              if (edge) {
                store.updateEdgeWeight(edge.id, Math.min(5, (edge.weight ?? 1) + 0.25));
                bumps++;
              }
            }
          }
        } catch { /* strengthening must never break search */ }

        provenance.log({
          timestamp: Date.now(),
          action: 'memory_search',
          query,
          sessionId: sessionRef.current.id,
          metadata: { resultCount: results.length },
        });

        const formatted = applySeam(results.map((r) => ({
          id: r.memory.id,
          content: r.memory.content,
          score: r.score,
          strength: r.memory.strength,
          tags: r.memory.tags,
          createdAt: r.memory.createdAt,
          sensitivity: r.memory.sensitivity,
          // v1 enrichment (2026-04-21 team meeting):
          // validity: 0 if a newer memory has superseded this one, else 1.
          // neighbors: ids of memories connected by any edge (in/out), capped at 10.
          validity: r.validity,
          neighbors: r.neighbors,
        })), seamTier);

        // TODO(phase-4): relocate to provider boundary once call-site is chosen.
        // Currently observability-only — assumes frontier destination to maximize
        // visibility. Phase 4 will inject real destination from the router.
        sovereigntyCheck(
          store,
          {
            memoryIds: results.map((r) => r.memory.id),
            destination: 'frontier',
          },
        );

        return toolResult(formatted);
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    'memory_list_recent',
    'List most recent memories',
    {
      limit: coerceInt().optional().describe('Number of memories to return (default 20)'),
    },
    async ({ limit }) => {
      try {
        const memories = store.getRecent(limit ?? 20);

        const formatted = applySeam(memories.map((m) => ({
          id: m.id,
          content: m.content,
          strength: m.strength,
          tags: m.tags,
          createdAt: m.createdAt,
          sensitivity: m.sensitivity,
        })), seamTier);

        return toolResult(formatted);
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    'memory_update',
    'Update an existing memory by ID',
    {
      id: z.string().describe('Memory ID to update'),
      content: z.string().optional().describe('New content'),
      tags: coerceArray(z.string()).optional().describe('New tags (replaces existing)'),
      metadata: z.record(z.unknown()).optional().describe('New metadata (replaces existing)'),
    },
    async ({ id, content, tags, metadata }) => {
      try {
        let embedding: number[] | undefined;
        if (content && embedder) {
          const vec = await embedder.embed(content);
          if (vec) embedding = vec;
        }

        const updated = store.update(id, { content, embedding, tags, metadata });

        if (!updated) {
          return toolResult({ error: 'Memory not found' });
        }

        provenance.log({
          timestamp: Date.now(),
          action: 'memory_update',
          memoryId: id,
          sessionId: sessionRef.current.id,
        });

        events.emit('memory:updated', updated);

        // Seam: the returned row can carry pre-existing content the caller
        // never supplied (e.g. a tags-only update), so it must pass the seam.
        // If the row is local-only at the frontier, confirm the write without
        // serving the row.
        const seamed = applySeam([updated], seamTier)[0];
        return toolResult(seamed ?? { id: updated.id, updated: true });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    'memory_list_by_tag',
    'List memories filtered by tag',
    {
      tag: z.string().describe('Tag to filter by'),
      limit: coerceInt().optional().describe('Max results (default 50)'),
    },
    async ({ tag, limit }) => {
      try {
        const memories = store.listByTag(tag, limit ?? 50);

        const formatted = applySeam(memories.map((m) => ({
          id: m.id,
          content: m.content,
          strength: m.strength,
          tags: m.tags,
          createdAt: m.createdAt,
          sensitivity: m.sensitivity,
        })), seamTier);

        return toolResult(formatted);
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    'memory_delete',
    'Delete a memory by ID',
    {
      id: z.string().describe('Memory ID to delete'),
    },
    async ({ id }) => {
      try {
        const existed = store.delete(id);

        if (existed) {
          provenance.log({
            timestamp: Date.now(),
            action: 'memory_delete',
            memoryId: id,
            sessionId: sessionRef.current.id,
          });

          events.emit('memory:deleted', id);
        }

        return toolResult({ deleted: existed });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    'memory_status',
    'Get memory server status',
    {},
    async () => {
      try {
        const status = {
          memoryCount: store.count(),
          sessionId: sessionRef.current.id,
          dbPath: config.dbPath,
          uptimeMs: Date.now() - startTime,
          serverName: config.serverName,
          serverVersion: config.serverVersion,
          currentSession: sessionRef.current,
        };

        return toolResult(status);
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    'session_start',
    'Start a new session, ending the current one if active. Returns the session plus a hydration payload: latest me:state snapshot and roadmap buckets (entrenched, active, drifting) so a fresh session boots oriented.',
    {
      metadata: z.record(z.unknown()).optional().describe('Arbitrary session metadata'),
    },
    async ({ metadata }) => {
      try {
        // End only THIS process's session, not all active sessions.
        // Multiple agents may have concurrent active sessions.
        if (sessionRef.current && !store.isSessionEnded(sessionRef.current.id)) {
          store.endSession(sessionRef.current.id);
          events.emit('session:ended', sessionRef.current.id);
          provenance.log({
            timestamp: Date.now(),
            action: 'session_end',
            sessionId: sessionRef.current.id,
          });
        }

        const newSession = store.startSession({ metadata: metadata ?? {} });
        sessionRef.current = newSession;

        provenance.log({
          timestamp: Date.now(),
          action: 'session_start',
          sessionId: newSession.id,
        });

        events.emit('session:started', newSession.id);

        // Hydrate the session with me:state + roadmap buckets. Never throws:
        // on failure returns an empty payload so callers always see the shape.
        // Creating the session is primary; hydration is a bonus.
        const hydration = await buildSessionHydration({ store, seamTier });

        return toolResult({ ...newSession, hydration });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    'session_end',
    'End the current active session',
    {},
    async () => {
      try {
        // End THIS process's session, not an arbitrary active one.
        const mySession = sessionRef.current;
        if (store.isSessionEnded(mySession.id)) {
          return toolResult({ error: 'Session already ended' });
        }

        store.endSession(mySession.id);

        provenance.log({
          timestamp: Date.now(),
          action: 'session_end',
          sessionId: mySession.id,
        });

        events.emit('session:ended', mySession.id);

        return toolResult({ ended: mySession.id });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    'session_list',
    'List sessions with optional filtering',
    {
      status: z.enum(['active', 'ended', 'all']).optional().describe('Filter by session status (default: all)'),
      limit: coerceInt().optional().describe('Max results (default 50)'),
    },
    async ({ status, limit }) => {
      try {
        const sessions = store.listSessions({ status: status ?? 'all', limit: limit ?? 50 });

        return toolResult(sessions);
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    'session_current',
    'Get the current active session',
    {},
    async () => {
      try {
        const active = store.getActiveSession();
        if (!active) {
          return toolResult({ error: 'No active session' });
        }

        return toolResult(active);
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    'memory_reindex',
    'Backfill embeddings for memories that have none',
    {
      limit: coerceInt().optional().describe('Max memories to reindex (default 100)'),
    },
    async ({ limit }) => {
      try {
        if (!embedder) {
          return toolResult({ error: 'No embedder configured' });
        }

        const batch = store.getWithoutEmbedding(limit ?? 100);
        let indexed = 0;

        for (const mem of batch) {
          const vec = await embedder.embed(mem.content);
          if (vec) {
            store.update(mem.id, { embedding: vec });
            indexed++;
          }
        }

        return toolResult({ reindexed: indexed, total: batch.length });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    'memory_link',
    'Create a typed edge between two memories',
    {
      sourceId: z.string().describe('Source memory ID'),
      targetId: z.string().describe('Target memory ID'),
      relationType: z.enum(['led-to', 'contradicts', 'supersedes', 'implements', 'similar', 'derived-from', 'related']).describe('Relationship type'),
      weight: coerceNumber().pipe(z.number().min(0).max(1)).optional().describe('Edge weight (0-1)'),
    },
    async ({ sourceId, targetId, relationType, weight }) => {
      try {
        const edge = store.createEdge({ sourceId, targetId, relationType, weight });
        events.emit('edge:created', edge);
        return { content: [{ type: 'text' as const, text: JSON.stringify(edge) }] };
      } catch (e: any) {
        return { content: [{ type: 'text' as const, text: e.message }], isError: true };
      }
    },
  );

  server.tool(
    'memory_graph',
    'Retrieve N-hop subgraph around a memory',
    {
      memoryId: z.string().describe('Center node memory ID'),
      hops: coerceInt().pipe(z.number().int().min(1).max(5)).optional().describe('Number of hops (default 2)'),
    },
    async ({ memoryId, hops }) => {
      const subgraph = store.getSubgraph(memoryId, hops ?? 2);
      const nodes = applySeam(subgraph.nodes.map((m: any) => ({
        id: m.id,
        content: m.content.slice(0, 200),
        tags: m.tags,
        strength: m.strength,
        memoryType: m.memoryType,
        sensitivity: m.sensitivity,
      })), seamTier);
      // Seam: edges touching a removed (local-only) node would leak its id —
      // drop them so withheld nodes stay invisible.
      const visibleIds = new Set(nodes.map((n) => n.id));
      const edges = subgraph.edges.filter(
        (e) => visibleIds.has(e.sourceId) && visibleIds.has(e.targetId),
      );
      const result = {
        nodes,
        edges,
        nodeCount: nodes.length,
        edgeCount: edges.length,
      };
      return { content: [{ type: 'text' as const, text: JSON.stringify(result) }] };
    },
  );

  server.tool(
    'memory_promote',
    'Promote a memory to artifact status (draft state)',
    {
      memoryId: z.string().describe('Memory ID to promote'),
    },
    async ({ memoryId }) => {
      const promoted = store.promote(memoryId);
      if (!promoted) {
        return { content: [{ type: 'text' as const, text: 'Memory not found' }], isError: true };
      }
      events.emit('memory:promoted', promoted);
      return { content: [{ type: 'text' as const, text: JSON.stringify({ id: promoted.id, memoryType: promoted.memoryType, readiness: promoted.readiness }) }] };
    },
  );

  server.tool(
    'guardian_temp',
    'Query current Guardian temperature and cognitive signals',
    {},
    async () => {
      const totalMemories = store.count();
      const weights = store.getAllEdgeWeights();
      const maxWeight = weights.length > 0 ? Math.max(...weights) : 0;
      const meanWeight = weights.length > 0 ? weights.reduce((a, b) => a + b, 0) / weights.length : 1;
      const hebbianImbalance = meanWeight > 0 ? maxWeight / meanWeight : 0;
      const signals = {
        revisitWithoutAction: 0,
        timeSinceLastArtifactExit: Date.now() - (store.lastShippedAt() ?? Date.now()),
        contradictionDensity: totalMemories > 0 ? store.contradictionCount() / totalMemories : 0,
        orphanRatio: totalMemories > 0 ? store.orphanCount() / totalMemories : 0,
        decayVelocity: store.recentDecayCount(24 * 60 * 60 * 1000),
        recursionDepth: 0,
        hebbianImbalance,
      };
      const temp = guardian.compute(signals);
      return { content: [{ type: 'text' as const, text: JSON.stringify(temp) }] };
    },
  );

  server.tool(
    'consolidation_scan',
    'Scan for memory clusters ready for consolidation. Returns candidates (avg weight > 1.2, size >= 5). Pass propose=true to generate proposals via local LLM.',
    {
      propose: z.boolean().optional().describe('If true, generate consolidation proposals for each candidate via local LLM'),
    },
    async ({ propose }) => {
      try {
        const candidates = consolidation.findCandidateClusters();
        if (!propose) {
          return toolResult({ candidates, count: candidates.length });
        }

        const proposals = [];
        for (const cluster of candidates) {
          const proposal = await consolidation.propose(cluster);
          if (proposal) {
            proposals.push(proposal);
            events.emit('consolidation:proposed', proposal);
          }
        }

        return toolResult({ candidates: candidates.length, proposals, proposalCount: proposals.length });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    'consolidation_approve',
    'Approve a consolidation proposal. Creates consolidated memory, migrates edges, decays sources.',
    {
      proposalId: z.string().describe('Proposal ID to approve'),
    },
    async ({ proposalId }) => {
      try {
        const result = consolidation.approve(proposalId);
        if (!result) {
          return toolResult({ error: 'Proposal not found or not pending' });
        }
        events.emit('consolidation:complete', result);
        return toolResult(result);
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    'consolidation_reject',
    'Reject a consolidation proposal. Sets 7-day cooldown.',
    {
      proposalId: z.string().describe('Proposal ID to reject'),
    },
    async ({ proposalId }) => {
      try {
        const proposal = consolidation.reject(proposalId);
        if (!proposal) {
          return toolResult({ error: 'Proposal not found or not pending' });
        }
        events.emit('consolidation:rejected', proposal);
        return toolResult(proposal);
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    'contradiction_scan',
    'Scan for contradictions in memory graph. Finds contradicts edges, generates LLM analysis. Constitutional tensions are surfaced but cannot be auto-resolved.',
    {},
    async () => {
      try {
        const proposals = await contradictions.scan();
        events.emit('contradiction:scanned', proposals);
        return toolResult({ proposals, count: proposals.length });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    'contradiction_resolve',
    'Resolve a contradiction proposal. Actions: supersede-a-with-b, supersede-b-with-a, merge, keep-both. Constitutional tensions cannot be resolved.',
    {
      proposalId: z.string().describe('Proposal ID to resolve'),
      action: z.enum(['supersede-a-with-b', 'supersede-b-with-a', 'merge', 'keep-both']).describe('Resolution action'),
    },
    async ({ proposalId, action }) => {
      try {
        const result = contradictions.resolve(proposalId, action);
        if (!result) {
          return toolResult({ error: 'Proposal not found, not pending, or is a constitutional tension' });
        }
        events.emit('contradiction:resolved', result);
        return toolResult(result);
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    'memory_roadmap',
    'View the creature\'s memory state as 4 buckets: active (new), pending (settling), entrenched (stable), drifting (decaying).',
    {
      activeWindowHours: coerceNumber().optional()
        .describe('Hours back to count as "active" (default 24)'),
      entrenchedStrength: coerceNumber().optional()
        .describe('Strength threshold for entrenched bucket (default 0.85)'),
      driftingThreshold: coerceNumber().optional()
        .describe('driftScore threshold for drifting bucket (default 0.6)'),
      maxPerBucket: coerceInt().optional()
        .describe('Max memories per bucket (default 25)'),
    },
    async ({ activeWindowHours, entrenchedStrength, driftingThreshold, maxPerBucket }) => {
      try {
        const buckets = await buildRoadmap({
          store,
          activeWindowHours,
          entrenchedStrength,
          driftingThreshold,
          maxPerBucket,
        });

        // Shape each memory as a compact view — roadmap is a surface, not a dump.
        const shape = (m: { id: string; content: string; strength: number; tags: string[]; createdAt: number; lastAccessedAt: number }) => ({
          id: m.id,
          content: m.content.slice(0, 200),
          strength: m.strength,
          tags: m.tags,
          createdAt: m.createdAt,
          lastAccessedAt: m.lastAccessedAt,
        });

        // Seam before shaping so counts reflect what is actually served.
        const active = applySeam(buckets.active, seamTier).map(shape);
        const pending = applySeam(buckets.pending, seamTier).map(shape);
        const entrenched = applySeam(buckets.entrenched, seamTier).map(shape);
        const drifting = applySeam(buckets.drifting, seamTier).map(shape);

        const payload = {
          active,
          pending,
          entrenched,
          drifting,
          counts: {
            active: active.length,
            pending: pending.length,
            entrenched: entrenched.length,
            drifting: drifting.length,
          },
        };

        provenance.log({
          timestamp: Date.now(),
          action: 'memory_roadmap',
          sessionId: sessionRef.current.id,
          metadata: payload.counts,
        });

        return toolResult(payload);
      } catch (err) {
        return toolError(err);
      }
    },
  );
}
