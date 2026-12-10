import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemoryStore } from '@forgeframe/memory';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const CLI_DIST = resolve(__dirname, '../dist/cli.js');

describe('harness-export CLI integration (subprocess + SQLite + disk)', () => {
  let workDir: string;
  let dbPath: string;

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), 'ff-export-int-'));
    dbPath = join(workDir, 'test-memory.db');
  });

  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  it('exports real SQLite memories to all 11 harnesses with sensitivity redaction and proxy env', () => {
    const store = new MemoryStore({ dbPath });
    store.create({
      content: 'Use Vitest for deterministic checks',
      tags: ['testing'],
      sensitivity: 'public',
    });
    store.create({
      content: 'Sensitive incident token SECRET-SENS-42',
      tags: ['ops'],
      sensitivity: 'sensitive',
    });
    store.create({
      content: 'Private diary entry SECRET-LOCAL-99',
      tags: ['private'],
      sensitivity: 'local-only',
    });
    store.close();

    const outDir = join(workDir, 'exported');
    const stdout = execFileSync(
      process.execPath,
      [
        CLI_DIST,
        'export',
        '--harness',
        'all',
        '--out-dir',
        outDir,
        '--include-proxy',
        '--with-brief',
        '--db',
        dbPath,
        '--json',
      ],
      { encoding: 'utf-8' },
    );

    const parsed = JSON.parse(stdout);
    expect(parsed.dryRun).toBe(false);
    expect(parsed.artifacts.filter((a: any) => a.kind === 'mcp-config')).toHaveLength(11);

    const expectedConfigs = [
      '.hermes/config.yaml',
      '.config/amp/settings.json',
      '.fx/mcp.json',
      '.omp/agent/mcp.json',
      '.openclaw/openclaw.json',
      '.config/opencode/opencode.json',
      '.pi/agent/mcp.json',
      '.claude.json',
      '.codex/config.toml',
      '.gemini/settings.json',
      '.cursor/mcp.json',
    ];
    for (const rel of expectedConfigs) {
      const full = join(outDir, rel);
      expect(existsSync(full), `missing exported config: ${rel}`).toBe(true);
      const raw = readFileSync(full, 'utf-8');
      expect(raw).toContain('FORGEFRAME_PROXY_URL');
      if (rel.endsWith('.json')) {
        expect(() => JSON.parse(raw)).not.toThrow();
      }
    }

    expect(readFileSync(join(outDir, '.hermes/config.yaml'), 'utf-8')).toContain('forgeframe:');
    expect(readFileSync(join(outDir, '.codex/config.toml'), 'utf-8')).toContain('[mcp_servers.forgeframe.env]');

    const briefPaths = [
      '.hermes/SOUL_FORGEFRAME.md',
      'CLAUDE.md',
      'AGENTS.md',
      'GEMINI.md',
      '.cursor/rules/forgeframe-memory.mdc',
    ];
    for (const rel of briefPaths) {
      const full = join(outDir, rel);
      expect(existsSync(full), `missing brief: ${rel}`).toBe(true);
      const md = readFileSync(full, 'utf-8');
      expect(md).toContain('Use Vitest for deterministic checks');
      expect(md).toContain('[REDACTED:sensitive');
      expect(md).not.toContain('SECRET-SENS-42');
      expect(md).not.toContain('SECRET-LOCAL-99');
    }
  });

  it('idempotently re-exports onto existing sibling configs without duplicating blocks', () => {
    const outDir = join(workDir, 'idempotent');
    mkdirSync(join(outDir, '.hermes'), { recursive: true });
    mkdirSync(join(outDir, '.codex'), { recursive: true });

    writeFileSync(
      join(outDir, '.hermes/config.yaml'),
      [
        'model: gemini-4-carbon',
        'mcp_servers:',
        '  prime_lab:',
        '    command: "prime"',
        'logging: true',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(outDir, '.codex/config.toml'),
      [
        'model = "gpt-5"',
        '',
        '[mcp_servers.sibling]',
        'command = "uvx"',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(outDir, '.claude.json'),
      JSON.stringify({ theme: 'dark', mcpServers: { sibling: { command: 'node', args: ['a.js'] } } }, null, 2),
    );

    const runArgs = [CLI_DIST, 'export', '--harness', 'hermes,codex,claude-code', '--out-dir', outDir];
    execFileSync(process.execPath, runArgs, { encoding: 'utf-8' });
    execFileSync(process.execPath, runArgs, { encoding: 'utf-8' });

    const hermesText = readFileSync(join(outDir, '.hermes/config.yaml'), 'utf-8');
    expect(hermesText).toContain('prime_lab:');
    expect(hermesText).toContain('logging: true');
    expect(hermesText.match(/^\s{2}forgeframe:/gm)).toHaveLength(1);

    const codexText = readFileSync(join(outDir, '.codex/config.toml'), 'utf-8');
    expect(codexText).toContain('[mcp_servers.sibling]');
    expect(codexText.match(/^\[mcp_servers\.forgeframe\]/gm)).toHaveLength(1);

    const claudeJson = JSON.parse(readFileSync(join(outDir, '.claude.json'), 'utf-8'));
    expect(claudeJson.theme).toBe('dark');
    expect(claudeJson.mcpServers.sibling.command).toBe('node');
    expect(claudeJson.mcpServers.forgeframe.command).toBe('npx');
  });

  it('respects --dry-run on disk and rejects unknown harness names with exit code 1', () => {
    const dryDir = join(workDir, 'dry');
    const out = execFileSync(
      process.execPath,
      [CLI_DIST, 'export', '--harness', 'all', '--out-dir', dryDir, '--dry-run', '--json'],
      { encoding: 'utf-8' },
    );
    const parsed = JSON.parse(out);
    expect(parsed.dryRun).toBe(true);
    expect(parsed.artifacts).toHaveLength(11);
    expect(existsSync(dryDir)).toBe(false);

    const bad = spawnSync(
      process.execPath,
      [CLI_DIST, 'export', '--harness', 'nonexistent', '--out-dir', dryDir],
      { encoding: 'utf-8' },
    );
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain('Unknown harness: nonexistent');
    expect(bad.stderr).toContain('Valid:');
  });
});
