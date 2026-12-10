/**
 * @forgeframe/server — Cross-Harness Sovereign Exporter
 *
 * Exports inspectable local ForgeFrame MCP configurations, localhost proxy
 * wiring, and sensitivity-filtered memory briefs across third-party agent
 * harnesses (Google AI Ultra pilot harnesses + frontier coding harnesses).
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export const PILOT_HARNESSES = [
  'hermes',
  'amp',
  'fx',
  'omp',
  'openclaw',
  'opencode',
  'pi',
] as const;

export const FRONTIER_HARNESSES = [
  'claude-code',
  'codex',
  'gemini-cli',
  'cursor',
] as const;

export const ALL_HARNESSES = [...PILOT_HARNESSES, ...FRONTIER_HARNESSES] as const;

export type PilotHarness = (typeof PILOT_HARNESSES)[number];
export type FrontierHarness = (typeof FRONTIER_HARNESSES)[number];
export type TargetHarness = (typeof ALL_HARNESSES)[number];

export type MemorySensitivity = 'public' | 'sensitive' | 'local-only';
export type ExportDestination = 'local' | 'frontier' | 'unpaid-pilot';

export interface MemoryBriefEntry {
  id: string;
  content: string;
  tags?: string[];
  sensitivity?: MemorySensitivity;
}

export interface FilteredMemoryEntry {
  id: string;
  content: string;
  tags: string[];
  sensitivity: MemorySensitivity;
  redacted: boolean;
}

export interface FilteredMemoryBrief {
  entries: FilteredMemoryEntry[];
  redactedCount: number;
  blockedIds: string[];
  destination: ExportDestination;
}

export interface HarnessExportOptions {
  harnesses: TargetHarness[];
  outDir?: string;
  homeDir?: string;
  projectDir?: string;
  projectMode?: boolean;
  includeProxy?: boolean;
  paidApi?: boolean;
  dryRun?: boolean;
  memories?: MemoryBriefEntry[];
  proxyUrl?: string;
  serverCommand?: string;
  serverArgs?: string[];
  existingConfigs?: Record<string, string>;
}

export interface GeneratedArtifact {
  harness: TargetHarness;
  kind: 'mcp-config' | 'memory-brief';
  format: 'json' | 'yaml' | 'toml' | 'markdown';
  targetPath: string;
  relativePath: string;
  content: string;
  destination: ExportDestination;
  pilotWarning?: string;
  written: boolean;
}

export interface HarnessExportResult {
  artifacts: GeneratedArtifact[];
  brief?: FilteredMemoryBrief;
  dryRun: boolean;
}

const DEFAULT_PROXY_URL = 'http://127.0.0.1:4100';
const DEFAULT_SERVER_CMD = 'npx';
const DEFAULT_SERVER_ARGS = ['-y', '@forgeframe/server'];

export function isPilotHarness(harness: TargetHarness): harness is PilotHarness {
  return (PILOT_HARNESSES as readonly string[]).includes(harness);
}

export function resolveDestination(harness: TargetHarness, paidApi = false): ExportDestination {
  if (isPilotHarness(harness) && !paidApi) {
    return 'unpaid-pilot';
  }
  return 'frontier';
}

/**
 * Filter memories by sensitivity before exporting context into an external harness.
 * - `local-only` memories are dropped and recorded in `blockedIds` for non-local destinations.
 * - `sensitive` memories are redacted to `[REDACTED:sensitive id=<id> tags=<tags>]` for non-local destinations.
 * - `local` destination preserves all memories unredacted.
 */
export function exportMemoryBrief(
  memories: MemoryBriefEntry[],
  destination: ExportDestination,
): FilteredMemoryBrief {
  if (destination === 'local') {
    return {
      entries: memories.map((m) => ({
        id: m.id,
        content: m.content,
        tags: [...(m.tags ?? [])],
        sensitivity: m.sensitivity ?? 'public',
        redacted: false,
      })),
      redactedCount: 0,
      blockedIds: [],
      destination,
    };
  }

  const entries: FilteredMemoryEntry[] = [];
  const blockedIds: string[] = [];
  let redactedCount = 0;

  for (const m of memories) {
    const sensitivity: MemorySensitivity = m.sensitivity ?? 'public';
    const tags = [...(m.tags ?? [])];
    if (sensitivity === 'local-only') {
      blockedIds.push(m.id);
      redactedCount += 1;
      continue;
    }
    if (sensitivity === 'sensitive') {
      redactedCount += 1;
      const tagLabel = tags.length > 0 ? tags.join(',') : 'none';
      entries.push({
        id: m.id,
        content: `[REDACTED:sensitive id=${m.id} tags=${tagLabel}]`,
        tags,
        sensitivity,
        redacted: true,
      });
      continue;
    }
    entries.push({
      id: m.id,
      content: m.content,
      tags,
      sensitivity,
      redacted: false,
    });
  }

  return {
    entries,
    redactedCount,
    blockedIds,
    destination,
  };
}

function renderMemoryMarkdown(harness: TargetHarness, brief: FilteredMemoryBrief): string {
  const headerLines = [
    `# ForgeFrame Memory Brief (${harness})`,
    '',
    `Destination boundary: \`${brief.destination}\` | Exported: ${brief.entries.length} | Filtered/Redacted: ${brief.redactedCount} | Blocked local-only: ${brief.blockedIds.length}`,
    '',
  ];

  if (harness === 'cursor') {
    headerLines.unshift(
      '---',
      'description: ForgeFrame sovereignty-filtered memory brief for Cursor',
      'alwaysApply: true',
      '---',
      '',
    );
  }

  if (brief.entries.length === 0) {
    headerLines.push('No exportable public memories in this snapshot. Query `@forgeframe/server` MCP tools locally for recall.');
    return headerLines.join('\n') + '\n';
  }

  const rows = brief.entries.map((e) => {
    const tagSuffix = e.tags.length > 0 ? ` [${e.tags.join(', ')}]` : '';
    return `- **${e.id}** (${e.sensitivity}${e.redacted ? ', redacted' : ''})${tagSuffix}: ${e.content}`;
  });

  return [...headerLines, ...rows, ''].join('\n');
}

function parseJsonSafe(raw?: string): Record<string, unknown> {
  if (!raw || raw.trim().length === 0) return {};
  const parsed = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Existing JSON config must be an object');
  }
  return parsed as Record<string, unknown>;
}

function mergeNestedJsonServer(
  existingRaw: string | undefined,
  pathKeys: string[],
  serverName: string,
  serverPayload: Record<string, unknown>,
  schemaUrl?: string,
): string {
  const root = parseJsonSafe(existingRaw);
  if (schemaUrl && !('$schema' in root)) {
    root.$schema = schemaUrl;
  }

  let cursor: Record<string, unknown> = root;
  for (const key of pathKeys) {
    const next = cursor[key];
    if (typeof next !== 'object' || next === null || Array.isArray(next)) {
      cursor[key] = {};
    }
    cursor = cursor[key] as Record<string, unknown>;
  }
  cursor[serverName] = serverPayload;

  return JSON.stringify(root, null, 2) + '\n';
}

export function mergeHermesYaml(
  existingRaw: string | undefined,
  command: string,
  args: string[],
  env?: Record<string, string>,
): string {
  const lines = existingRaw ? existingRaw.replace(/\r\n/g, '\n').split('\n') : [];
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();

  const blockLines = [
    '  forgeframe:',
    `    command: ${JSON.stringify(command)}`,
    `    args: [${args.map((a) => JSON.stringify(a)).join(', ')}]`,
  ];
  if (env && Object.keys(env).length > 0) {
    blockLines.push('    env:');
    for (const [k, v] of Object.entries(env)) {
      blockLines.push(`      ${k}: ${JSON.stringify(v)}`);
    }
  }

  const mcpIdx = lines.findIndex((l) => /^mcp_servers\s*:\s*(#.*)?$/.test(l));
  if (mcpIdx === -1) {
    const out = lines.length > 0 ? [...lines, '', 'mcp_servers:', ...blockLines] : ['mcp_servers:', ...blockLines];
    return out.join('\n') + '\n';
  }

  // Find end of mcp_servers top-level section
  let sectionEnd = lines.length;
  for (let i = mcpIdx + 1; i < lines.length; i++) {
    const l = lines[i];
    if (l.trim() !== '' && !/^\s/.test(l) && !l.startsWith('#')) {
      sectionEnd = i;
      break;
    }
  }

  // Strip any existing `  forgeframe:` entry inside mcp_servers
  const cleanedSection: string[] = [];
  let skippingForgeframe = false;
  for (let i = mcpIdx + 1; i < sectionEnd; i++) {
    const l = lines[i];
    if (/^\s{2}forgeframe\s*:/.test(l)) {
      skippingForgeframe = true;
      continue;
    }
    if (skippingForgeframe) {
      if (l.trim() !== '' && !/^\s{4,}/.test(l)) {
        skippingForgeframe = false;
      } else {
        continue;
      }
    }
    cleanedSection.push(l);
  }

  const updated = [
    ...lines.slice(0, mcpIdx + 1),
    ...cleanedSection,
    ...blockLines,
    ...lines.slice(sectionEnd),
  ];
  return updated.join('\n') + '\n';
}

export function mergeCodexToml(
  existingRaw: string | undefined,
  command: string,
  args: string[],
  env?: Record<string, string>,
): string {
  const lines = existingRaw ? existingRaw.replace(/\r\n/g, '\n').split('\n') : [];
  const filtered: string[] = [];
  let skipping = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^\[mcp_servers\.forgeframe(\.env)?\]$/.test(trimmed)) {
      skipping = true;
      continue;
    }
    if (skipping && /^\[[^\]]+\]$/.test(trimmed)) {
      skipping = false;
    }
    if (!skipping) {
      filtered.push(line);
    }
  }

  while (filtered.length > 0 && filtered[filtered.length - 1].trim() === '') {
    filtered.pop();
  }

  const block = [
    '[mcp_servers.forgeframe]',
    `command = ${JSON.stringify(command)}`,
    `args = [${args.map((a) => JSON.stringify(a)).join(', ')}]`,
  ];
  if (env && Object.keys(env).length > 0) {
    block.push('');
    block.push('[mcp_servers.forgeframe.env]');
    for (const [k, v] of Object.entries(env)) {
      block.push(`${k} = ${JSON.stringify(v)}`);
    }
  }

  const out = filtered.length > 0 ? [...filtered, '', ...block] : block;
  return out.join('\n') + '\n';
}

function getHarnessRelativePaths(harness: TargetHarness, projectMode: boolean): { configRel: string; briefRel?: string } {
  switch (harness) {
    case 'hermes':
      return { configRel: '.hermes/config.yaml', briefRel: '.hermes/SOUL_FORGEFRAME.md' };
    case 'amp':
      return { configRel: projectMode ? '.amp/settings.json' : '.config/amp/settings.json' };
    case 'fx':
      return { configRel: projectMode ? '.mcp.json' : '.fx/mcp.json' };
    case 'omp':
      return { configRel: projectMode ? '.omp/mcp.json' : '.omp/agent/mcp.json' };
    case 'openclaw':
      return { configRel: '.openclaw/openclaw.json' };
    case 'opencode':
      return { configRel: projectMode ? 'opencode.json' : '.config/opencode/opencode.json' };
    case 'pi':
      return { configRel: projectMode ? '.pi/mcp.json' : '.pi/agent/mcp.json' };
    case 'claude-code':
      return { configRel: projectMode ? '.mcp.json' : '.claude.json', briefRel: 'CLAUDE.md' };
    case 'codex':
      return { configRel: '.codex/config.toml', briefRel: 'AGENTS.md' };
    case 'gemini-cli':
      return { configRel: '.gemini/settings.json', briefRel: 'GEMINI.md' };
    case 'cursor':
      return { configRel: '.cursor/mcp.json', briefRel: '.cursor/rules/forgeframe-memory.mdc' };
  }
}

function resolveTargetPath(
  harness: TargetHarness,
  relativePath: string,
  opts: HarnessExportOptions,
): string {
  if (opts.outDir) {
    return resolve(opts.outDir, relativePath);
  }
  const home = opts.homeDir ?? homedir();
  if (opts.projectMode && opts.projectDir) {
    return resolve(opts.projectDir, relativePath);
  }
  if (harness === 'fx' && !opts.projectMode && process.env.FX_HOME && relativePath === '.fx/mcp.json') {
    return join(process.env.FX_HOME, 'mcp.json');
  }
  return join(home, relativePath);
}

export function exportHarnesses(opts: HarnessExportOptions): HarnessExportResult {
  const projectMode = Boolean(opts.projectMode);
  const includeProxy = Boolean(opts.includeProxy);
  const paidApi = Boolean(opts.paidApi);
  const dryRun = Boolean(opts.dryRun);
  const proxyUrl = opts.proxyUrl ?? DEFAULT_PROXY_URL;
  const serverCmd = opts.serverCommand ?? DEFAULT_SERVER_CMD;
  const serverArgs = opts.serverArgs ?? DEFAULT_SERVER_ARGS;
  const envBlock = includeProxy ? { FORGEFRAME_PROXY_URL: proxyUrl } : undefined;

  // For memory brief filtering across mixed harnesses, compute strict brief when memories are passed.
  const anyPilot = opts.harnesses.some((h) => isPilotHarness(h)) && !paidApi;
  const briefDestination: ExportDestination = anyPilot ? 'unpaid-pilot' : 'frontier';
  const sharedBrief = opts.memories ? exportMemoryBrief(opts.memories, briefDestination) : undefined;

  const artifacts: GeneratedArtifact[] = [];

  for (const harness of opts.harnesses) {
    const destination = resolveDestination(harness, paidApi);
    const { configRel, briefRel } = getHarnessRelativePaths(harness, projectMode);
    const targetPath = resolveTargetPath(harness, configRel, opts);
    const existingRaw =
      opts.existingConfigs?.[harness] ??
      opts.existingConfigs?.[configRel] ??
      (existsSync(targetPath) ? readFileSync(targetPath, 'utf-8') : undefined);

    let format: 'json' | 'yaml' | 'toml' = 'json';
    let content: string;

    if (harness === 'hermes') {
      format = 'yaml';
      content = mergeHermesYaml(existingRaw, serverCmd, serverArgs, envBlock);
    } else if (harness === 'codex') {
      format = 'toml';
      content = mergeCodexToml(existingRaw, serverCmd, serverArgs, envBlock);
    } else if (harness === 'amp') {
      content = mergeNestedJsonServer(
        existingRaw,
        ['amp.mcpServers'],
        'forgeframe',
        { command: serverCmd, args: serverArgs, ...(envBlock ? { env: envBlock } : {}) },
        'https://ampcode.com/cli-settings.schema.json',
      );
    } else if (harness === 'openclaw') {
      content = mergeNestedJsonServer(
        existingRaw,
        ['mcp', 'servers'],
        'forgeframe',
        { type: 'local', command: serverCmd, args: serverArgs, enabled: true, ...(envBlock ? { env: envBlock } : {}) },
      );
    } else if (harness === 'opencode') {
      content = mergeNestedJsonServer(
        existingRaw,
        ['mcp', 'servers'],
        'forgeframe',
        { type: 'local', command: [serverCmd, ...serverArgs], enabled: true, ...(envBlock ? { env: envBlock } : {}) },
        'https://opencode.ai/config.json',
      );
    } else {
      // fx, omp, pi, claude-code, gemini-cli, cursor all share standard `mcpServers`
      content = mergeNestedJsonServer(
        existingRaw,
        ['mcpServers'],
        'forgeframe',
        { command: serverCmd, args: serverArgs, ...(envBlock ? { env: envBlock } : {}) },
      );
    }

    const pilotWarning =
      destination === 'unpaid-pilot'
        ? 'Google AI Ultra pilot operates under Unpaid Services Terms: local-only memories are blocked and sensitive memories are redacted unless --paid-api is set.'
        : undefined;

    if (!dryRun) {
      mkdirSync(dirname(targetPath), { recursive: true });
      writeFileSync(targetPath, content, 'utf-8');
    }

    artifacts.push({
      harness,
      kind: 'mcp-config',
      format,
      targetPath,
      relativePath: configRel,
      content,
      destination,
      pilotWarning,
      written: !dryRun,
    });

    if (opts.memories && briefRel) {
      const brief = exportMemoryBrief(opts.memories, destination);
      const briefPath = resolveTargetPath(harness, briefRel, opts);
      const briefContent = renderMemoryMarkdown(harness, brief);
      if (!dryRun) {
        mkdirSync(dirname(briefPath), { recursive: true });
        writeFileSync(briefPath, briefContent, 'utf-8');
      }
      artifacts.push({
        harness,
        kind: 'memory-brief',
        format: 'markdown',
        targetPath: briefPath,
        relativePath: briefRel,
        content: briefContent,
        destination,
        pilotWarning,
        written: !dryRun,
      });
    }
  }

  return {
    artifacts,
    brief: sharedBrief,
    dryRun,
  };
}
