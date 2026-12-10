import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { createServer, type Server } from 'http';
import { classifyScenario, composeStateHeader, resetStateHeaderCache } from './state-header.js';

const HOUR = 3_600_000;

/** A store stub: one dream journal from just now, one from two days ago. */
const stubStore = {
  listByTag: (tag: string) => tag === 'dream-journal'
    ? [{ createdAt: Date.now() }, { createdAt: Date.now() - 48 * HOUR }] as any[]
    : [],
} as any;

const throwingStore = {
  listByTag: () => { throw new Error('store closed'); },
} as any;

/** No listener on the discard port — the probe fails fast. */
const DEAD_OLLAMA = 'http://127.0.0.1:9';

async function writeFixtures(dir: string) {
  await mkdir(join(dir, 'maintainer'), { recursive: true });
  await mkdir(join(dir, 'chronicle'), { recursive: true });
  await writeFile(join(dir, 'last-contact.json'),
    JSON.stringify({ ts: Date.now() - HOUR, surface: 'test' }));
  await writeFile(join(dir, 'maintainer', 'state.json'),
    JSON.stringify({ ts: new Date().toISOString(), summary: { critical: 1, warn: 2 } }));
  // Chronicle ts is seconds (float), matching the real journal.
  await writeFile(join(dir, 'chronicle', 'journal.jsonl'),
    JSON.stringify({ ts: (Date.now() - 30 * HOUR) / 1000, title: 'old' }) + '\n' +
    JSON.stringify({ ts: (Date.now() - 2 * HOUR) / 1000, title: 'latest' }) + '\n');
}

describe('composeStateHeader', () => {
  let dir: string;

  beforeEach(async () => {
    resetStateHeaderCache();
    dir = await mkdtemp(join(tmpdir(), 'state-header-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('renders every field with provenance when sources exist', async () => {
    await writeFixtures(dir);
    const server: Server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"version":"0.0.0-test"}');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as any).port;
    try {
      const s = await composeStateHeader(stubStore,
        { creatureDir: dir, ollamaUrl: `http://127.0.0.1:${port}` });

      // The header stamps LOCAL time with an explicit zone (the creature caught
      // the UTC ambiguity itself on 2026-08-10); computedAt stays ISO/UTC for
      // machines. Assert the human-facing contract: local clock + named zone.
      expect(s.header).toMatch(/^== STATE \(computed \d{4}-\d{2}-\d{2}T\d{2}:\d{2} \S+ — all times below are LOCAL\) ==/);
      expect(s.computedAt).toMatch(/Z$/);
      expect(s.fields.gap).toMatch(/^1h.*\(contact 20/);
      expect(s.fields.maintainer).toMatch(/^1 critical, 2 warn \(.+ ago\)$/);
      expect(s.fields.dreamsToday).toBe('1 (since local midnight)');
      expect(s.fields.chronicle).toMatch(/^last deposit 2h.* ago \(20/);
      expect(s.fields.ollama).toBe('up (probed at compute)');
      // A 1h gap is engaged-but-not-short: the local hour at test time decides
      // between the night shift and the fallback; either way the line renders
      // the enum with its provenance suffix.
      expect(['steady', 'late-session']).toContain(s.fields.scenario);
      expect(s.header).toContain(`scenario: ${s.fields.scenario} (from gap+hour)`);
      for (const line of ['gap: ', 'scenario: ', 'maintainer: ', 'dreams today: ', 'chronicle: ', 'ollama: ']) {
        expect(s.header).toContain(`\n${line}`);
      }
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  it('fails to unknown per field when sources are missing or broken', async () => {
    const s = await composeStateHeader(throwingStore,
      { creatureDir: dir, ollamaUrl: DEAD_OLLAMA });

    expect(s.fields.gap).toBe('unknown');
    expect(s.fields.maintainer).toBe('unknown');
    expect(s.fields.dreamsToday).toBe('unknown');
    expect(s.fields.chronicle).toBe('unknown');
    expect(s.fields.ollama).toBe('unreachable (probed at compute)');
    expect(s.fields.scenario).toBe('steady');
    expect(s.header).toContain('gap: unknown');
    expect(s.header).toContain('scenario: steady (from gap+hour)');
  });

  it('classifies a 72h silence as long-away-return whatever the hour', async () => {
    await writeFixtures(dir);
    await writeFile(join(dir, 'last-contact.json'),
      JSON.stringify({ ts: Date.now() - 72 * HOUR, surface: 'test' }));
    const s = await composeStateHeader(stubStore,
      { creatureDir: dir, ollamaUrl: DEAD_OLLAMA });
    expect(s.fields.scenario).toBe('long-away-return');
    expect(s.header).toContain('scenario: long-away-return (from gap+hour)');
  });

  it('serves from the 30s cache until reset, and ttlMs: 0 bypasses it', async () => {
    const first = await composeStateHeader(throwingStore,
      { creatureDir: dir, ollamaUrl: DEAD_OLLAMA });
    expect(first.fields.gap).toBe('unknown');

    // Underlying state changes, but within the TTL the cached block returns.
    await writeFixtures(dir);
    const cached = await composeStateHeader(stubStore,
      { creatureDir: dir, ollamaUrl: DEAD_OLLAMA });
    expect(cached).toBe(first);

    resetStateHeaderCache();
    const fresh = await composeStateHeader(stubStore,
      { creatureDir: dir, ollamaUrl: DEAD_OLLAMA });
    expect(fresh.fields.gap).toMatch(/\(contact 20/);

    const bypass = await composeStateHeader(stubStore,
      { creatureDir: dir, ollamaUrl: DEAD_OLLAMA, ttlMs: 0 });
    expect(bypass).not.toBe(fresh);
    expect(bypass.fields.gap).toMatch(/\(contact 20/);
  });
});

describe('classifyScenario', () => {
  const MIN = 60_000;

  it('maps each situation to its scenario', () => {
    expect(classifyScenario({ gapMs: 10 * MIN, hour: 14, chronicleAgeMs: HOUR }))
      .toBe('deep-work');
    expect(classifyScenario({ gapMs: HOUR, hour: 23, chronicleAgeMs: HOUR }))
      .toBe('late-session');
    expect(classifyScenario({ gapMs: 2 * HOUR, hour: 3, chronicleAgeMs: null }))
      .toBe('late-session');
    expect(classifyScenario({ gapMs: 20 * HOUR, hour: 21, chronicleAgeMs: HOUR }))
      .toBe('just-returned');
    expect(classifyScenario({ gapMs: 72 * HOUR, hour: 14, chronicleAgeMs: null }))
      .toBe('long-away-return');
    expect(classifyScenario({ gapMs: 5 * HOUR, hour: 14, chronicleAgeMs: 8 * HOUR }))
      .toBe('quiet-day');
    expect(classifyScenario({ gapMs: null, hour: 14, chronicleAgeMs: null }))
      .toBe('steady');
    // Engaged but neither short nor late: nothing distinctive about the moment.
    expect(classifyScenario({ gapMs: 2 * HOUR, hour: 14, chronicleAgeMs: HOUR }))
      .toBe('steady');
  });

  it('resolves overlaps by precedence', () => {
    // Away 5h in the daytime with an active chronicle: work is landing, so
    // it reads as a return, not a quiet day.
    expect(classifyScenario({ gapMs: 5 * HOUR, hour: 14, chronicleAgeMs: 30 * MIN }))
      .toBe('just-returned');
    // > 48h dominates everything, whatever the hour.
    expect(classifyScenario({ gapMs: 100 * HOUR, hour: 23, chronicleAgeMs: null }))
      .toBe('long-away-return');
    // A 10-minute gap at 23:xx is the night shift, not deep work.
    expect(classifyScenario({ gapMs: 10 * MIN, hour: 23, chronicleAgeMs: HOUR }))
      .toBe('late-session');
    // The same 10-minute gap in the evening shoulder (20-22h) is just steady.
    expect(classifyScenario({ gapMs: 10 * MIN, hour: 21, chronicleAgeMs: HOUR }))
      .toBe('steady');
  });
});
