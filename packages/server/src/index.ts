/**
 * @forgeframe/server — MCP Memory Server
 *
 * Persistent semantic memory for any MCP client.
 * Local-first, no cloud dependency.
 */

export { createServer, createMcpDeps, buildMcpServer, createMcpSessionFactory } from './server.js';
export type { ServerInstance, McpDeps } from './server.js';
export type { ServerConfig } from './config.js';
export { ServerEvents } from './events.js';
export { ProvenanceLogger } from './provenance.js';
export { isDaemonRunning, stopDaemon, serveDaemon } from './daemon.js';
export { generateToken, showToken, revokeToken, loadToken, loadFrontierToken, loadMcpTokens } from './token.js';
export type { McpTokens } from './token.js';
export { registerMcpRoutes } from './mcp-http.js';
export type { McpHttpOptions, McpSessionHandle } from './mcp-http.js';
export type { SeamTier } from './seam.js';
export type { DaemonOptions, DaemonStatus } from './daemon.js';
// ForgeAgent is internal/experimental — not exported until tool execution is wired.
// See agent.ts and agent-cli.ts for CLI usage via `forgeframe agent run`.
export { SERVER_ORGAN_MANIFEST, createServerOrganLifecycle } from './organ.js';
export { registerOrganTools } from './organ-tools.js';
export { DistilleryIntake } from './distillery.js';
export type { DistilleryConfig, SyncResult } from './distillery.js';
export { LoraDataPrep, LoraTrainer, LoraValidator, LoraConverter, registerLoraTools } from './lora/index.js';
export { catalogAll, catalogMemory, hasMemorandum } from './catalog.js';
export { LOOM_ORGAN_MANIFEST, createLoomOrganLifecycle } from './loom/index.js';
export {
  ALL_HARNESSES,
  PILOT_HARNESSES,
  FRONTIER_HARNESSES,
  isPilotHarness,
  resolveDestination,
  exportMemoryBrief,
  exportHarnesses,
  mergeHermesYaml,
  mergeCodexToml,
} from './harness-export.js';
export type {
  PilotHarness,
  FrontierHarness,
  TargetHarness,
  MemorySensitivity,
  ExportDestination,
  MemoryBriefEntry,
  FilteredMemoryEntry,
  FilteredMemoryBrief,
  HarnessExportOptions,
  GeneratedArtifact,
  HarnessExportResult,
} from './harness-export.js';
// OllamaOrganAdapter — re-exported once ollama-organ.ts lands (dynamic import in server.ts)
