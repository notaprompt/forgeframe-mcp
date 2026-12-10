import { describe, it, expect } from 'vitest';
import { synthesizeSelfModel, biasSeedsBySelfModel, type SelfModel } from './self-model.js';
import type { Generator } from './generator.js';
import type { DreamSeed } from './dream-seeding.js';

const gen = (out: string | null): Generator => ({ generate: async () => out });

const baseInput = {
  tensionSummaries: ['tension score 0.71 (tag overlap 2)'],
  seedSummaries: ['2-memory pair from clusters [0, 2] (charged)'],
  guardianState: 'calm',
};

/** Minimal DreamSeed with only the fields biasSeedsBySelfModel reads. */
function seed(tags: string[][]): DreamSeed {
  return {
    memories: tags.map((t) => ({ tags: t })),
    clusterIds: [0],
    hasCharged: false,
  } as unknown as DreamSeed;
}

describe('synthesizeSelfModel', () => {
  it('returns null without a generator', async () => {
    expect(await synthesizeSelfModel({ generator: null, ...baseInput })).toBeNull();
  });

  it('parses a reasoned self-model from JSON output', async () => {
    const g = gen('{"identity":"I am a graph that keeps its principles and sheds its noise","trajectory":"denser this week","tension":"career vs vision","nextFocus":["Career","provenance"]}');
    const sm = await synthesizeSelfModel({ generator: g, ...baseInput });
    expect(sm).not.toBeNull();
    expect(sm!.identity).toContain('principles');
    expect(sm!.trajectory).toBe('denser this week');
    expect(sm!.nextFocus).toEqual(['career', 'provenance']); // lowercased, normalized
  });

  it('extracts JSON even when wrapped in prose/markdown', async () => {
    const g = gen('Here is my reflection:\n```json\n{"identity":"a memory","trajectory":"x","tension":"y","nextFocus":["z"]}\n```');
    const sm = await synthesizeSelfModel({ generator: g, ...baseInput });
    expect(sm?.identity).toBe('a memory');
  });

  it('returns null on non-JSON or missing identity (fail-safe)', async () => {
    expect(await synthesizeSelfModel({ generator: gen('no json here'), ...baseInput })).toBeNull();
    expect(await synthesizeSelfModel({ generator: gen('{"trajectory":"x"}'), ...baseInput })).toBeNull();
    expect(await synthesizeSelfModel({ generator: gen(null), ...baseInput })).toBeNull();
  });

  it('never throws when the generator throws', async () => {
    const g: Generator = { generate: async () => { throw new Error('ollama down'); } };
    await expect(synthesizeSelfModel({ generator: g, ...baseInput })).resolves.toBeNull();
  });

  it('strips degenerate graph-vocabulary from nextFocus (the fixed-point guard)', async () => {
    const g = gen('{"identity":"a mind","trajectory":"x","tension":"y","nextFocus":["memory","pattern","career","cluster","association","golem"]}');
    const sm = await synthesizeSelfModel({ generator: g, ...baseInput });
    expect(sm!.nextFocus).toEqual(['career', 'golem']); // generic tokens dropped in code
  });

  it('feeds seed tags and the anti-repetition rule into the prompt', async () => {
    let seen = '';
    const g: Generator = { generate: async (p: string) => { seen = p; return '{"identity":"a mind","trajectory":"x","tension":"y","nextFocus":["career"]}'; } };
    await synthesizeSelfModel({ generator: g, ...baseInput, seedTags: ['career-application', 'golem', 'reframed'] });
    expect(seen).toContain('career-application, golem, reframed');
    expect(seen).toContain('never generic graph words');
    expect(seen).toContain('Do not repeat your previous nextFocus verbatim');
  });

  it('excludes degenerate tokens from the theme list shown to the model', async () => {
    let seen = '';
    const g: Generator = { generate: async (p: string) => { seen = p; return '{"identity":"a mind","trajectory":"x","tension":"y","nextFocus":["career"]}'; } };
    await synthesizeSelfModel({ generator: g, ...baseInput, seedTags: ['memory', 'career'] });
    expect(seen).toContain('themes from your memories: career');
  });
});

describe('biasSeedsBySelfModel — the arrow', () => {
  const sm: SelfModel = { identity: 'x', trajectory: 'y', tension: 'z', nextFocus: ['career'] };

  it('reorders seeds toward nextFocus themes', () => {
    const seeds = [
      seed([['reframed', 'payments']]),        // no match
      seed([['career-agent'], ['job-search']]), // matches "career" (substring)
    ];
    const out = biasSeedsBySelfModel(seeds, sm);
    expect(out[0]).toBe(seeds[1]); // the career seed moved to front
  });

  it('is a stable no-op when there is no focus or no self-model', () => {
    const seeds = [seed([['a']]), seed([['b']])];
    expect(biasSeedsBySelfModel(seeds, null)).toBe(seeds);
    expect(biasSeedsBySelfModel(seeds, { ...sm, nextFocus: [] })).toBe(seeds);
  });

  it('never drops a seed', () => {
    const seeds = [seed([['a']]), seed([['career']]), seed([['b']])];
    expect(biasSeedsBySelfModel(seeds, sm)).toHaveLength(3);
  });
});
