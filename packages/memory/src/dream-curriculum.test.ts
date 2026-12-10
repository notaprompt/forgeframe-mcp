import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore } from './store.js';
import { emitCurriculum, normalizeQuote } from './dream-curriculum.js';
import type { Generator } from './generator.js';

const HOUR = 60 * 60 * 1000;

/** Long enough to quote, splits into first sentence + remainder. */
function episodeContent(label: string): string {
  return (
    `The ${label} exchange started with a question about memory decay curves. ` +
    `The better move was to quote the actual half-life constants from the store config ` +
    `instead of guessing, and to say plainly which memories were past the drift threshold.`
  );
}

describe('emitCurriculum', () => {
  let store: MemoryStore;
  let dir: string;
  let outPath: string;
  const now = 1_786_000_000_000;

  beforeEach(() => {
    store = new MemoryStore({ dbPath: ':memory:' });
    dir = mkdtempSync(join(tmpdir(), 'curriculum-'));
    outPath = join(dir, 'voice', 'curriculum.jsonl');
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('emits zero pairs on an empty day and writes nothing', async () => {
    const result = await emitCurriculum(store, { now, outPath });
    expect(result.pairs).toHaveLength(0);
    expect(result.written).toBe(false);
    expect(existsSync(outPath)).toBe(false);
  });

  it('emits zero pairs when the day yields nothing quotable', async () => {
    store.create({ content: 'too short to quote', tags: ['feedback'], createdAt: now - HOUR });
    const result = await emitCurriculum(store, { now, outPath });
    expect(result.pairs).toHaveLength(0);
    expect(result.written).toBe(false);
  });

  it('ignores episodes outside the 24h window and memories without episode tags', async () => {
    store.create({ content: episodeContent('stale'), tags: ['feedback'], createdAt: now - 48 * HOUR });
    store.create({ content: episodeContent('untagged'), tags: ['insight'], createdAt: now - HOUR });
    const result = await emitCurriculum(store, { now, outPath });
    expect(result.pairs).toHaveLength(0);
  });

  it('caps at 3 pairs, ordered by salience (length + strength)', async () => {
    const strong = [
      store.create({ content: episodeContent('first'), tags: ['feedback'], createdAt: now - HOUR }),
      store.create({ content: episodeContent('second'), tags: ['conversation'], createdAt: now - 2 * HOUR }),
      store.create({ content: episodeContent('third'), tags: ['feedback'], createdAt: now - 3 * HOUR }),
    ];
    const weak = [
      store.create({ content: episodeContent('fourth'), tags: ['feedback'], createdAt: now - 4 * HOUR }),
      store.create({ content: episodeContent('fifth'), tags: ['conversation'], createdAt: now - 5 * HOUR }),
    ];
    for (const m of weak) store.resetStrength(m.id, 0.1);

    const result = await emitCurriculum(store, { now, outPath, write: false });
    expect(result.pairs).toHaveLength(3);
    expect(result.considered).toBe(5);
    const quotedIds = result.pairs.flatMap((p) => p.source_ids);
    for (const m of strong) expect(quotedIds).toContain(m.id);
    for (const m of weak) expect(quotedIds).not.toContain(m.id);
  });

  it('better_response is always a substring of a source memory (quote fidelity)', async () => {
    store.create({ content: episodeContent('quoted'), tags: ['feedback'], createdAt: now - HOUR });
    store.create({
      content: 'A single unbroken clause about routing tiers that never terminates into sentences but runs long enough to be quotable on its own',
      tags: ['conversation'],
      createdAt: now - 2 * HOUR,
    });

    const result = await emitCurriculum(store, { now, outPath, write: false });
    expect(result.pairs.length).toBeGreaterThan(0);
    for (const pair of result.pairs) {
      const sources = pair.source_ids.map((id) => store.get(id)).filter((m) => m !== null);
      expect(sources.length).toBeGreaterThan(0);
      const quoted = sources.some((m) => normalizeQuote(m!.content).includes(pair.better_response));
      expect(quoted).toBe(true);
    }
  });

  it('splits multi-sentence episodes: first sentence becomes the situation', async () => {
    const m = store.create({ content: episodeContent('split'), tags: ['feedback'], createdAt: now - HOUR });
    const result = await emitCurriculum(store, { now, outPath, write: false });
    expect(result.pairs).toHaveLength(1);
    const pair = result.pairs[0];
    expect(pair.situation).toBe('The split exchange started with a question about memory decay curves.');
    expect(pair.better_response.startsWith('The better move was to quote')).toBe(true);
    expect(pair.source_ids).toEqual([m.id]);
    expect(pair.emitted_at).toBe(new Date(now).toISOString());
  });

  it('falls back to a metadata template when content does not split', async () => {
    store.create({
      content: 'One long unbroken clause about the seam guard and the sovereignty tiers that runs past the quotable minimum without a sentence break',
      tags: ['conversation', 'sovereignty'],
      createdAt: now - HOUR,
    });
    const result = await emitCurriculum(store, { now, outPath, write: false });
    expect(result.pairs).toHaveLength(1);
    expect(result.pairs[0].situation).toMatch(/^A conversation episode from \d{4}-\d{2}-\d{2} about sovereignty\./);
  });

  it('turns a recent contradiction resolution into a pair quoting the winner', async () => {
    // resolveContradictionProposal stamps resolvedAt with the real clock, so
    // this test anchors everything to Date.now() instead of the fixed epoch.
    const realNow = Date.now();
    const a = store.create({ content: episodeContent('losing'), tags: ['feedback'], createdAt: realNow - 3 * HOUR });
    const b = store.create({ content: episodeContent('winning'), tags: ['feedback'], createdAt: realNow - 2 * HOUR });
    const edge = store.createEdge({ sourceId: a.id, targetId: b.id, relationType: 'contradicts' });
    const proposal = store.createContradictionProposal({
      memoryAId: a.id,
      memoryBId: b.id,
      edgeId: edge.id,
      analysis: 'b corrects a',
      isConstitutionalTension: false,
    });
    store.supersede(a.id, b.id);
    store.resolveContradictionProposal(proposal.id, 'supersede-a-with-b');

    const result = await emitCurriculum(store, { now: realNow, outPath, write: false });
    const resolutionPair = result.pairs.find((p) => p.source_ids.includes(a.id));
    expect(resolutionPair).toBeDefined();
    expect(resolutionPair!.source_ids).toEqual([a.id, b.id]);
    expect(normalizeQuote(b.content).includes(resolutionPair!.better_response)).toBe(true);
    expect(resolutionPair!.situation).toContain('An earlier memory held:');
    // The superseded loser is never quoted as a better response.
    for (const p of result.pairs) {
      expect(normalizeQuote(a.content).includes(p.better_response)).toBe(false);
    }
    // The winner is quoted exactly once even though it is also an episode candidate.
    const quotingWinner = result.pairs.filter((p) =>
      normalizeQuote(b.content).includes(p.better_response),
    );
    expect(quotingWinner).toHaveLength(1);
  });

  it('appends JSONL lines across runs', async () => {
    store.create({ content: episodeContent('persisted'), tags: ['feedback'], createdAt: now - HOUR });
    const first = await emitCurriculum(store, { now, outPath });
    const second = await emitCurriculum(store, { now: now + HOUR, outPath });
    expect(first.written).toBe(true);
    expect(second.written).toBe(true);

    const lines = readFileSync(outPath, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      const parsed = JSON.parse(line);
      expect(typeof parsed.situation).toBe('string');
      expect(typeof parsed.better_response).toBe('string');
      expect(Array.isArray(parsed.source_ids)).toBe(true);
      expect(typeof parsed.emitted_at).toBe('string');
    }
  });

  it('write:false never touches the filesystem', async () => {
    store.create({ content: episodeContent('dry'), tags: ['feedback'], createdAt: now - HOUR });
    const result = await emitCurriculum(store, { now, outPath, write: false });
    expect(result.pairs).toHaveLength(1);
    expect(result.written).toBe(false);
    expect(existsSync(outPath)).toBe(false);
  });

  it('generator polishes the situation but never the quoted response', async () => {
    store.create({ content: episodeContent('polished'), tags: ['feedback'], createdAt: now - HOUR });
    const generator: Generator = {
      generate: async () => 'A polished one-sentence framing of the situation.',
    };
    const result = await emitCurriculum(store, { now, outPath, write: false, generator });
    expect(result.pairs[0].situation).toBe('A polished one-sentence framing of the situation.');
    expect(result.pairs[0].better_response.startsWith('The better move was to quote')).toBe(true);
  });

  it('falls back to the template situation when the generator fails', async () => {
    store.create({ content: episodeContent('fallback'), tags: ['feedback'], createdAt: now - HOUR });
    const generator: Generator = { generate: async () => null };
    const result = await emitCurriculum(store, { now, outPath, write: false, generator });
    expect(result.pairs[0].situation).toBe('The fallback exchange started with a question about memory decay curves.');
  });
});
