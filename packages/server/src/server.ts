/**
 * @forgeframe/server — Server Assembly
 */

import { join } from 'path';
import { homedir } from 'os';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { MemoryStore, MemoryRetriever, OllamaEmbedder, OllamaGenerator } from '@forgeframe/memory';
import type { Session, Embedder, Generator } from '@forgeframe/memory';
import { MEMORY_ORGAN_MANIFEST, createMemoryOrganLifecycle } from '@forgeframe/memory';
import { OrganRegistryImpl, detectResourceBudget, createConsoleLogger } from '@forgeframe/core';
import type { Logger, LoraTrainingRun } from '@forgeframe/core';
import { loadConfig, type ServerConfig } from './config.js';
import { ProvenanceLogger } from './provenance.js';
import { ServerEvents } from './events.js';
import { registerTools } from './tools.js';
import { registerResources } from './resources.js';
import { registerPrompts } from './prompts.js';
import { ingestMarkdownDir, syncSource } from './ingest.js';
import { registerOrganTools } from './organ-tools.js';
import { DistilleryIntake } from './distillery.js';
import { LoraDataPrep, LoraTrainer, registerLoraTools } from './lora/index.js';
import type { SeamTier } from './seam.js';

export interface ServerInstance {
  server: McpServer;
  store: MemoryStore;
  events: ServerEvents;
  session: Session;
  embedder: Embedder | null;
  generator: Generator;
  registry: OrganRegistryImpl;
  /** Shared dependency bundle — build additional per-connection MCP servers from it. */
  deps: McpDeps;
  shutdown: () => void;
}

/**
 * Everything an MCP server instance needs besides the caller's session and
 * seam tier. One bundle is shared by every transport (stdio, Streamable HTTP)
 * so all transports serve the exact same tool/resource surface — one resident
 * brain, many bodies.
 */
export interface McpDeps {
  store: MemoryStore;
  retriever: MemoryRetriever;
  embedder: Embedder | null;
  generator: Generator;
  provenance: ProvenanceLogger;
  events: ServerEvents;
  config: ServerConfig;
  registry: OrganRegistryImpl;
  loraDataPrep: LoraDataPrep | null;
  loraTrainer: LoraTrainer | null;
  loraRuns: Map<string, LoraTrainingRun>;
  /** Resolved at call time — the intake is wired asynchronously after startup. */
  getDistilleryIntake: () => DistilleryIntake | null;
}

/**
 * Assemble the shared MCP dependency bundle around an existing store/events
 * pair. Used by createServer (stdio path) and by the daemon (Streamable HTTP
 * path). Registers the built-in memory organ (fire-and-forget).
 */
export function createMcpDeps(opts: {
  config: ServerConfig;
  store: MemoryStore;
  events: ServerEvents;
  logger?: Logger;
  getDistilleryIntake?: () => DistilleryIntake | null;
}): McpDeps {
  const { config, store, events } = opts;
  const log = opts.logger ?? createConsoleLogger();

  const embedder = new OllamaEmbedder({
    ollamaUrl: config.ollamaUrl,
    model: config.embeddingModel,
  });
  const generator = new OllamaGenerator({
    ollamaUrl: config.ollamaUrl,
    model: config.generatorModel ?? 'qwen3:32b',
  });
  const retriever = new MemoryRetriever(store, embedder, { hebbian: true });
  const provenance = new ProvenanceLogger(config.provenancePath);

  const budget = detectResourceBudget();
  const registry = new OrganRegistryImpl({ logger: log, budget });
  registry
    .register(MEMORY_ORGAN_MANIFEST, createMemoryOrganLifecycle(store, retriever))
    .catch((err) => log.warn('Failed to register memory organ:', err));

  // --- LoRA Pipeline ---
  const loraRuns = new Map<string, LoraTrainingRun>();
  let loraDataPrep: LoraDataPrep | null = null;
  let loraTrainer: LoraTrainer | null = null;

  if (config.loraBaseModel) {
    const loraOutputDir = config.loraOutputDir ?? join(homedir(), '.forgeframe', 'lora');
    loraDataPrep = new LoraDataPrep(store, {
      outputDir: loraOutputDir,
      minStrength: 0.5,
      baseModel: config.loraBaseModel,
    }, log);
    loraTrainer = new LoraTrainer({
      baseModel: config.loraBaseModel,
      mlxLmPath: config.loraMlxLmPath ?? 'python',
      outputDir: loraOutputDir,
      maxEpochs: 2,
      learningRate: 1e-4,
      loraRank: 8,
      loraAlpha: 16,
      validationThreshold: 0.05,
      minStrength: 0.5,
    }, log);
  }

  return {
    store,
    retriever,
    embedder,
    generator,
    provenance,
    events,
    config,
    registry,
    loraDataPrep,
    loraTrainer,
    loraRuns,
    getDistilleryIntake: opts.getDistilleryIntake ?? (() => null),
  };
}

/**
 * Construct an McpServer with the FULL tool/resource/prompt surface.
 *
 * This is THE single registration path — the stdio transport (bin.ts) and
 * the Streamable HTTP transport (:3001/mcp) both consume it, so the two
 * transports can never diverge.
 *
 * @param seamTier Per-session sovereignty tier. Omitted on stdio, where the
 *                 seam resolves per-call from FORGEFRAME_SEAM (fail closed).
 */
export function buildMcpServer(deps: McpDeps, session: Session, seamTier?: SeamTier): McpServer {
  const server = new McpServer(
    { name: deps.config.serverName, version: deps.config.serverVersion },
    { capabilities: { logging: {} } },
  );

  registerTools(
    server,
    deps.store,
    deps.retriever,
    deps.embedder,
    deps.generator,
    deps.provenance,
    deps.events,
    deps.config,
    session,
    seamTier,
  );
  registerResources(server, deps.store, deps.config, seamTier);
  registerPrompts(server);
  registerOrganTools(server, deps.registry);
  registerLoraTools(server, deps.loraDataPrep, deps.loraTrainer, deps.loraRuns);

  // Distillery sync tool (available even if not configured — returns helpful error)
  server.tool('distillery_sync', 'Sync items from the Distillery pipeline into ForgeFrame memory', {}, async () => {
    const intake = deps.getDistilleryIntake();
    if (!intake) return { content: [{ type: 'text' as const, text: JSON.stringify({ error: 'Distillery not configured. Set FORGEFRAME_DISTILLERY_DB.' }) }], isError: true };
    const result = await intake.sync();
    return { content: [{ type: 'text' as const, text: JSON.stringify(result) }] };
  });

  return server;
}

/**
 * Factory for per-connection MCP servers on the Streamable HTTP transport.
 * Each connection gets its own store session (so provenance and session
 * tooling attribute work per body) and its own McpServer pinned to the seam
 * tier resolved from the caller's bearer token.
 */
export function createMcpSessionFactory(
  deps: McpDeps,
): (tier: SeamTier) => { server: McpServer; onClose: () => void } {
  return (tier: SeamTier) => {
    const session = deps.store.startSession({
      metadata: { transport: 'streamable-http', seam: tier },
    });
    deps.events.emit('session:started', session.id);
    const server = buildMcpServer(deps, session, tier);
    return {
      server,
      onClose: () => {
        try {
          if (!deps.store.isSessionEnded(session.id)) deps.store.endSession(session.id);
        } catch { /* session cleanup is best-effort */ }
        deps.events.emit('session:ended', session.id);
      },
    };
  };
}

export function createServer(overrides?: Partial<ServerConfig>): ServerInstance {
  const config = loadConfig(overrides);
  const log = createConsoleLogger();
  const store = new MemoryStore({ dbPath: config.dbPath, autoLinkOnCreate: true });
  const events = new ServerEvents();

  // --- Distillery Intake (wired asynchronously below) ---
  let distilleryIntake: DistilleryIntake | null = null;

  const deps = createMcpDeps({
    config,
    store,
    events,
    logger: log,
    getDistilleryIntake: () => distilleryIntake,
  });
  const { embedder, generator, retriever, registry } = deps;

  let session: Session | null = null;
  if (config.sessionId) {
    session = store.getSession(config.sessionId);
    if (session && session.endedAt !== null) session = null;
  }
  if (!session) {
    session = store.startSession();
  }

  const server = buildMcpServer(deps, session);

  if (config.decayOnStartup) {
    applyConstitutionalDecay(store);
    events.emit('memory:decayed', 0);
  }

  // Warn if Ollama is unreachable (semantic search degrades to keyword-only)
  embedder!.embed('health-check').then((result) => {
    if (!result) {
      process.stderr.write(
        `[forgeframe] warning: Ollama not reachable at ${config.ollamaUrl} — semantic search disabled, keyword-only mode active\n`,
      );
    }
  });

  // All async initialization runs sequentially in a single async chain
  (async () => {
    // Ollama organ discovery (dynamic import — safe if file missing)
    try {
      const mod = './ollama-organ.js';
      const { OllamaOrganAdapter } = await import(/* webpackIgnore: true */ mod);
      const ollamaAdapter = new OllamaOrganAdapter({
        ollamaUrl: config.ollamaUrl,
        registry,
        logger: log,
      });
      const registered = await ollamaAdapter.discoverAndRegister();
      if (registered.length > 0) {
        log.info(`Ollama organs registered: ${registered.join(', ')}`);
      }
    } catch (err) {
      log.warn('Ollama organ discovery skipped:', err);
    }

    // Wire Distillery intake (conditional)
    if (config.distilleryDbPath) {
      try {
        distilleryIntake = new DistilleryIntake(store, embedder!, {
          distilleryDbPath: config.distilleryDbPath,
          pollIntervalMs: config.distilleryPollMs ?? 0,
        }, log);
        const syncResult = await distilleryIntake.sync();
        log.info(`Distillery sync: ${syncResult.imported} imported, ${syncResult.skipped} skipped`);
        if (config.distilleryPollMs && config.distilleryPollMs > 0) {
          distilleryIntake.startPolling();
        }
      } catch (err) {
        log.warn('Distillery intake failed to initialize:', err);
      }
    }

    // Ingestion
    if (config.ingestDir) {
      await ingestMarkdownDir(config.ingestDir, store, embedder!).catch(() => {});
    }
    if (config.sources) {
      const seen = new Set<string>();
      for (const source of config.sources) {
        if (seen.has(source.name)) continue;
        seen.add(source.name);
        await syncSource(source, store, embedder!).catch(() => {});
      }
    }
  })();

  events.emit('session:started', session.id);

  function shutdown() {
    if (distilleryIntake) {
      distilleryIntake.stopPolling();
    }
    try { store.endSession(session!.id); } catch {}
    events.emit('session:ended', session!.id);
    store.close();
  }

  return { server, store, events, session, embedder, generator, registry, deps, shutdown };
}

/**
 * Apply decay, skipping constitutional memories.
 * Constitutional exclusion is handled at the SQL level in store.applyDecay()
 * to avoid race conditions in multi-process (swarm) environments.
 *
 * Legacy constitutional memories (metadata.constitutional === true) are
 * restored to full strength after decay as they cannot be excluded by tag.
 */
function applyConstitutionalDecay(store: MemoryStore): void {
  // Decay all non-constitutional memories (principle/voice excluded in SQL)
  store.applyDecay();

  // Handle legacy constitutional memories that use metadata instead of tags
  const legacyConstitutional = store.listByTag('source:claude-code', 500)
    .filter((m) => (m.metadata as Record<string, unknown>)?.constitutional === true);

  for (const m of legacyConstitutional) {
    store.resetStrength(m.id, 1.0);
  }
}
