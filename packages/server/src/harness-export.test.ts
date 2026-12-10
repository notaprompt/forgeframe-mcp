import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ALL_HARNESSES,
  exportHarnesses,
  exportMemoryBrief,
  mergeCodexToml,
  mergeHermesYaml,
  resolveDestination,
  type MemoryBriefEntry,
} from './harness-export.js';

describe('harness-export', () => {
  let workDir: string;

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), 'forgeframe-harness-export-'));
  });

  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  it('generates valid configs for all 11 harnesses with exact target paths and schemas', () => {
    const result = exportHarnesses({
      harnesses: [...ALL_HARNESSES],
      outDir: workDir,
      dryRun: true,
    });

    expect(result.dryRun).toBe(true);
    expect(result.artifacts).toHaveLength(11);

    const byHarness = new Map(result.artifacts.map((a) => [a.harness, a]));

    // 1. Hermes (YAML)
    const hermes = byHarness.get('hermes')!;
    expect(hermes.format).toBe('yaml');
    expect(hermes.relativePath).toBe('.hermes/config.yaml');
    expect(hermes.content).toContain('mcp_servers:');
    expect(hermes.content).toContain('forgeframe:');
    expect(hermes.content).toContain('"@forgeframe/server"');
    expect(hermes.destination).toBe('unpaid-pilot');
    expect(hermes.pilotWarning).toContain('Unpaid Services Terms');

    // 2. Amp (JSON $schema + amp.mcpServers)
    const amp = byHarness.get('amp')!;
    const ampJson = JSON.parse(amp.content);
    expect(amp.relativePath).toBe('.config/amp/settings.json');
    expect(ampJson.$schema).toBe('https://ampcode.com/cli-settings.schema.json');
    expect(ampJson['amp.mcpServers'].forgeframe.command).toBe('npx');

    // 3. fx
    const fx = byHarness.get('fx')!;
    expect(fx.relativePath).toBe('.fx/mcp.json');
    expect(JSON.parse(fx.content).mcpServers.forgeframe.args).toEqual(['-y', '@forgeframe/server']);

    // 4. omp
    const omp = byHarness.get('omp')!;
    expect(omp.relativePath).toBe('.omp/agent/mcp.json');
    expect(JSON.parse(omp.content).mcpServers.forgeframe.command).toBe('npx');

    // 5. OpenClaw (mcp.servers + type local + enabled true)
    const openclaw = byHarness.get('openclaw')!;
    const openclawJson = JSON.parse(openclaw.content);
    expect(openclaw.relativePath).toBe('.openclaw/openclaw.json');
    expect(openclawJson.mcp.servers.forgeframe).toMatchObject({
      type: 'local',
      command: 'npx',
      args: ['-y', '@forgeframe/server'],
      enabled: true,
    });

    // 6. OpenCode (mcp.servers + command as string[])
    const opencode = byHarness.get('opencode')!;
    const opencodeJson = JSON.parse(opencode.content);
    expect(opencode.relativePath).toBe('.config/opencode/opencode.json');
    expect(opencodeJson.$schema).toBe('https://opencode.ai/config.json');
    expect(opencodeJson.mcp.servers.forgeframe).toMatchObject({
      type: 'local',
      command: ['npx', '-y', '@forgeframe/server'],
      enabled: true,
    });

    // 7. Pi
    const pi = byHarness.get('pi')!;
    expect(pi.relativePath).toBe('.pi/agent/mcp.json');
    expect(JSON.parse(pi.content).mcpServers.forgeframe.command).toBe('npx');

    // 8. Claude Code
    const claude = byHarness.get('claude-code')!;
    expect(claude.relativePath).toBe('.claude.json');
    expect(claude.destination).toBe('frontier');
    expect(JSON.parse(claude.content).mcpServers.forgeframe.command).toBe('npx');

    // 9. Codex CLI (TOML)
    const codex = byHarness.get('codex')!;
    expect(codex.format).toBe('toml');
    expect(codex.relativePath).toBe('.codex/config.toml');
    expect(codex.content).toContain('[mcp_servers.forgeframe]');
    expect(codex.content).toContain('command = "npx"');
    expect(codex.content).toContain('args = ["-y", "@forgeframe/server"]');

    // 10. Gemini CLI
    const gemini = byHarness.get('gemini-cli')!;
    expect(gemini.relativePath).toBe('.gemini/settings.json');
    expect(JSON.parse(gemini.content).mcpServers.forgeframe.command).toBe('npx');

    // 11. Cursor
    const cursor = byHarness.get('cursor')!;
    expect(cursor.relativePath).toBe('.cursor/mcp.json');
    expect(JSON.parse(cursor.content).mcpServers.forgeframe.command).toBe('npx');

    // Dry run must write zero files
    for (const a of result.artifacts) {
      expect(a.written).toBe(false);
      expect(existsSync(a.targetPath)).toBe(false);
    }
  });

  it('injects FORGEFRAME_PROXY_URL across JSON, YAML, and TOML when includeProxy is true', () => {
    const result = exportHarnesses({
      harnesses: ['hermes', 'opencode', 'codex', 'amp'],
      outDir: workDir,
      dryRun: true,
      includeProxy: true,
      paidApi: true,
    });

    const map = new Map(result.artifacts.map((a) => [a.harness, a]));
    expect(map.get('hermes')!.destination).toBe('frontier');
    expect(map.get('hermes')!.content).toContain('FORGEFRAME_PROXY_URL: "http://127.0.0.1:4100"');
    expect(map.get('codex')!.content).toContain('[mcp_servers.forgeframe.env]');
    expect(map.get('codex')!.content).toContain('FORGEFRAME_PROXY_URL = "http://127.0.0.1:4100"');
    expect(JSON.parse(map.get('opencode')!.content).mcp.servers.forgeframe.env).toEqual({
      FORGEFRAME_PROXY_URL: 'http://127.0.0.1:4100',
    });
    expect(JSON.parse(map.get('amp')!.content)['amp.mcpServers'].forgeframe.env).toEqual({
      FORGEFRAME_PROXY_URL: 'http://127.0.0.1:4100',
    });
  });

  it('merges non-destructively into existing JSON, YAML, and TOML configs', () => {
    // Existing JSON (Claude Code / Amp / OpenCode)
    const claudePath = join(workDir, '.claude.json');
    writeFileSync(
      claudePath,
      JSON.stringify({ theme: 'dark', mcpServers: { existingTool: { command: 'node', args: ['x.js'] } } }, null, 2),
    );

    // Existing YAML (Hermes)
    mkdirSync(join(workDir, '.hermes'), { recursive: true });
    writeFileSync(
      join(workDir, '.hermes/config.yaml'),
      [
        'model: gemini-4-carbon',
        'mcp_servers:',
        '  filesystem:',
        '    command: "npx"',
        '  forgeframe:',
        '    command: "old-cmd"',
        'logging: true',
      ].join('\n'),
    );

    // Existing TOML (Codex)
    mkdirSync(join(workDir, '.codex'), { recursive: true });
    writeFileSync(
      join(workDir, '.codex/config.toml'),
      [
        'model = "gpt-5"',
        '',
        '[mcp_servers.other]',
        'command = "uvx"',
        '',
        '[mcp_servers.forgeframe]',
        'command = "stale"',
        'args = ["old"]',
      ].join('\n'),
    );

    const res = exportHarnesses({
      harnesses: ['claude-code', 'hermes', 'codex'],
      outDir: workDir,
      dryRun: false,
    });

    expect(res.artifacts.every((a) => a.written)).toBe(true);

    const claudeMerged = JSON.parse(readFileSync(claudePath, 'utf-8'));
    expect(claudeMerged.theme).toBe('dark');
    expect(claudeMerged.mcpServers.existingTool.command).toBe('node');
    expect(claudeMerged.mcpServers.forgeframe.command).toBe('npx');

    const hermesMerged = readFileSync(join(workDir, '.hermes/config.yaml'), 'utf-8');
    expect(hermesMerged).toContain('model: gemini-4-carbon');
    expect(hermesMerged).toContain('filesystem:');
    expect(hermesMerged).toContain('logging: true');
    expect(hermesMerged).not.toContain('old-cmd');
    expect(hermesMerged).toContain('"@forgeframe/server"');

    const codexMerged = readFileSync(join(workDir, '.codex/config.toml'), 'utf-8');
    expect(codexMerged).toContain('model = "gpt-5"');
    expect(codexMerged).toContain('[mcp_servers.other]');
    expect(codexMerged).not.toContain('stale');
    expect(codexMerged).toContain('args = ["-y", "@forgeframe/server"]');
  });

  it('enforces sensitivity tiers across local, frontier, and unpaid-pilot destinations', () => {
    const sample: MemoryBriefEntry[] = [
      { id: 'pub-1', content: 'Use Vitest for tests', tags: ['testing'], sensitivity: 'public' },
      { id: 'sens-1', content: 'Account 4921 incident note', tags: ['ops', 'internal'], sensitivity: 'sensitive' },
      { id: 'priv-1', content: 'Personal therapy journal entry', tags: ['journal'], sensitivity: 'local-only' },
    ];

    const localBrief = exportMemoryBrief(sample, 'local');
    expect(localBrief.entries).toHaveLength(3);
    expect(localBrief.redactedCount).toBe(0);
    expect(localBrief.blockedIds).toEqual([]);
    expect(localBrief.entries[1].content).toBe('Account 4921 incident note');

    const pilotBrief = exportMemoryBrief(sample, 'unpaid-pilot');
    expect(pilotBrief.blockedIds).toEqual(['priv-1']);
    expect(pilotBrief.redactedCount).toBe(2);
    expect(pilotBrief.entries).toHaveLength(2);
    expect(pilotBrief.entries[0].content).toBe('Use Vitest for tests');
    expect(pilotBrief.entries[1].redacted).toBe(true);
    expect(pilotBrief.entries[1].content).toBe('[REDACTED:sensitive id=sens-1 tags=ops,internal]');

    const frontierBrief = exportMemoryBrief(sample, 'frontier');
    expect(frontierBrief.blockedIds).toEqual(['priv-1']);
    expect(frontierBrief.entries.some((e) => e.content.includes('Personal therapy journal'))).toBe(false);

    // Exporting memory briefs writes filtered markdown for harnesses that support briefs
    const out = exportHarnesses({
      harnesses: ['hermes', 'claude-code', 'codex', 'cursor', 'gemini-cli'],
      outDir: workDir,
      memories: sample,
      dryRun: false,
    });
    const briefs = out.artifacts.filter((a) => a.kind === 'memory-brief');
    expect(briefs).toHaveLength(5);
    for (const b of briefs) {
      expect(b.content).toContain('Use Vitest for tests');
      expect(b.content).toContain('[REDACTED:sensitive id=sens-1 tags=ops,internal]');
      expect(b.content).not.toContain('Personal therapy journal entry');
      expect(existsSync(b.targetPath)).toBe(true);
    }
  });

  it('handles resolveDestination and pure merge edge cases', () => {
    expect(resolveDestination('hermes', false)).toBe('unpaid-pilot');
    expect(resolveDestination('hermes', true)).toBe('frontier');
    expect(resolveDestination('claude-code', false)).toBe('frontier');

    const freshYaml = mergeHermesYaml(undefined, 'npx', ['-y', '@forgeframe/server']);
    expect(freshYaml).toContain('mcp_servers:');
    const freshToml = mergeCodexToml(undefined, 'npx', ['-y', '@forgeframe/server']);
    expect(freshToml).toContain('[mcp_servers.forgeframe]');
  });
});
