import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { MemoryStore } from './store.js';
import type { Generator } from './generator.js';
import { writeDreamJournal, buildNarrativePrompt } from './dream-journal.js';
import type { DreamJournalInput } from './dream-journal.js';

const NARRATIVE_TEXT =
  'I pruned two weak edges and let decay run its course. One cluster surfaced a dedup proposal worth reviewing. The graph feels tighter than it did before this cycle.';

/** Returns a fixed narrative and records every prompt it was given. */
class MockGenerator implements Generator {
  prompts: string[] = [];
  async generate(prompt: string): Promise<string | null> {
    this.prompts.push(prompt);
    return NARRATIVE_TEXT;
  }
}

class NullGenerator implements Generator {
  async generate(_prompt: string): Promise<string | null> {
    return null;
  }
}

class ThrowingGenerator implements Generator {
  async generate(_prompt: string): Promise<string | null> {
    throw new Error('ollama exploded');
  }
}

function makeInput(overrides: Partial<DreamJournalInput> = {}): DreamJournalInput {
  return {
    phase: 'nrem',
    duration: 5000,
    sleepPressureBefore: 60,
    sleepPressureAfter: 20,
    edgesPruned: 2,
    decayApplied: true,
    clustersFound: 1,
    dedupProposals: 1,
    valenceBackfilled: 0,
    errors: [],
    ...overrides,
  };
}

describe('writeDreamJournal — tags', () => {
  let store: MemoryStore;

  beforeEach(() => {
    store = new MemoryStore({ dbPath: ':memory:' });
  });

  afterEach(() => {
    store.close();
  });

  it('writes a journal memory with correct tags', async () => {
    const input = makeInput();
    const { memory } = await writeDreamJournal(store, input, null);

    expect(memory).not.toBeNull();
    expect(memory!.tags).toContain('dream-journal');
    expect(memory!.tags).toContain('nrem');
    // Date tag matches YYYY-MM-DD format
    const dateTag = memory!.tags.find((t) => /^\d{4}-\d{2}-\d{2}$/.test(t));
    expect(dateTag).toBeDefined();
  });

  it('uses phase in tags matching input', async () => {
    const { memory } = await writeDreamJournal(store, makeInput({ phase: 'rem' }), null);
    expect(memory).not.toBeNull();
    expect(memory!.tags).toContain('rem');
    expect(memory!.tags).not.toContain('nrem');
  });

  it('uses full phase in tags for full cycle', async () => {
    const { memory } = await writeDreamJournal(store, makeInput({ phase: 'full' }), null);
    expect(memory).not.toBeNull();
    expect(memory!.tags).toContain('full');
  });
});

describe('writeDreamJournal — graph health stats', () => {
  let store: MemoryStore;

  beforeEach(() => {
    store = new MemoryStore({ dbPath: ':memory:' });
  });

  afterEach(() => {
    store.close();
  });

  it('journal includes graph health stats', async () => {
    const m1 = store.create({ content: 'memory alpha' });
    const m2 = store.create({ content: 'memory beta' });
    const m3 = store.create({ content: 'memory gamma' });
    store.createEdge({ sourceId: m1.id, targetId: m2.id, relationType: 'similar', weight: 1.0 });
    store.createEdge({ sourceId: m2.id, targetId: m3.id, relationType: 'related', weight: 0.8 });

    const { memory } = await writeDreamJournal(store, makeInput(), null);
    expect(memory).not.toBeNull();

    const content = memory!.content;
    // Should mention 3 total memories
    expect(content).toContain('3');
    // Should mention 2 total edges
    expect(content).toContain('2');
  });

  it('orphan count is included when orphans exist', async () => {
    // Create a memory with no edges — it's an orphan
    store.create({ content: 'isolated memory' });

    const { memory } = await writeDreamJournal(store, makeInput(), null);
    expect(memory).not.toBeNull();
    expect(memory!.content).toContain('Orphan');
  });
});

describe('writeDreamJournal — template fallback', () => {
  let store: MemoryStore;

  beforeEach(() => {
    store = new MemoryStore({ dbPath: ':memory:' });
  });

  afterEach(() => {
    store.close();
  });

  it('works without LLM generator, with explicit fallback telemetry', async () => {
    const { memory, narrative } = await writeDreamJournal(store, makeInput(), null);
    expect(memory).not.toBeNull();
    expect(memory!.content.length).toBeGreaterThan(0);
    expect(memory!.content).toContain('dream-journal');
    expect(narrative).toEqual({ mode: 'fallback', reason: 'no generator' });
  });

  it('template includes frontmatter fields', async () => {
    const input = makeInput({ phase: 'nrem', duration: 12345, sleepPressureBefore: 55, sleepPressureAfter: 10 });
    const { memory } = await writeDreamJournal(store, input, null);
    expect(memory).not.toBeNull();
    const content = memory!.content;
    expect(content).toContain('phase: nrem');
    expect(content).toContain('duration_ms: 12345');
    expect(content).toContain('sleep_pressure_before: 55');
    expect(content).toContain('sleep_pressure_after: 10');
  });

  it('template mentions pruned edges when > 0', async () => {
    const input = makeInput({ edgesPruned: 5 });
    const { memory } = await writeDreamJournal(store, input, null);
    expect(memory!.content).toContain('5');
    expect(memory!.content).toContain('Pruned');
  });

  it('template notes no changes when all zeros', async () => {
    const input = makeInput({
      edgesPruned: 0,
      decayApplied: false,
      clustersFound: 0,
      valenceBackfilled: 0,
    });
    const { memory } = await writeDreamJournal(store, input, null);
    expect(memory!.content).toContain('No structural changes');
  });

  it('generator returning null still writes the template, telemetry says why', async () => {
    const { memory, narrative } = await writeDreamJournal(store, makeInput(), new NullGenerator());
    expect(memory).not.toBeNull();
    // Template still contains frontmatter marker and stats sections
    expect(memory!.content).toContain('dream-journal');
    expect(memory!.content).toContain('## What changed');
    expect(memory!.content).toContain('## Graph health');
    // No narrative section — and the fallback is loud, not silent
    expect(memory!.content).not.toContain('## Dream narrative');
    expect(narrative).toEqual({ mode: 'fallback', reason: 'generator returned null' });
  });

  it('generator throwing still writes the template, telemetry carries the error', async () => {
    const { memory, narrative } = await writeDreamJournal(store, makeInput(), new ThrowingGenerator());
    expect(memory).not.toBeNull();
    expect(memory!.content).toContain('## Graph health');
    expect(memory!.content).not.toContain('## Dream narrative');
    expect(narrative.mode).toBe('fallback');
    expect(narrative.mode === 'fallback' && narrative.reason).toContain('generator threw: ollama exploded');
  });
});

describe('writeDreamJournal — LLM narrative path', () => {
  let store: MemoryStore;

  beforeEach(() => {
    store = new MemoryStore({ dbPath: ':memory:' });
  });

  afterEach(() => {
    store.close();
  });

  it('appends a model-written narrative section when generator returns text', async () => {
    const { memory, narrative } = await writeDreamJournal(store, makeInput(), new MockGenerator());
    expect(memory).not.toBeNull();
    expect(memory!.content).toContain('## Dream narrative');
    expect(memory!.content).toContain(NARRATIVE_TEXT);
    expect(narrative).toEqual({ mode: 'model-written', chars: NARRATIVE_TEXT.length });
  });

  it('keeps the stats template sections alongside the narrative', async () => {
    const { memory } = await writeDreamJournal(store, makeInput(), new MockGenerator());
    const content = memory!.content;
    // Load-bearing telemetry survives — the narrative is additive, not a replacement
    expect(content).toContain('type: dream-journal');
    expect(content).toContain('## What changed');
    expect(content).toContain("## What I'm proposing");
    expect(content).toContain('## Graph health');
    // Narrative comes after the template
    expect(content.indexOf('## Dream narrative')).toBeGreaterThan(content.indexOf('## Graph health'));
  });

  it('saves with correct tags even when using LLM', async () => {
    const { memory } = await writeDreamJournal(store, makeInput({ phase: 'rem' }), new MockGenerator());
    expect(memory).not.toBeNull();
    expect(memory!.tags).toContain('dream-journal');
    expect(memory!.tags).toContain('rem');
  });

  it('narrative prompt is built from journal-input metadata only — no raw memory content', async () => {
    // Store contains distinctive memory contents that must NOT reach the model
    store.create({ content: 'SECRET-ALPHA the founder confided something personal' });
    store.create({ content: 'SECRET-BRAVO a private medical detail' });

    const gen = new MockGenerator();
    const input = makeInput({
      phase: 'rem',
      seedSummaries: ['2-memory pair from clusters [0, 3] (charged)'],
      tensionSummaries: ['tension score 0.82 (tag overlap 2)'],
    });
    await writeDreamJournal(store, input, gen);

    expect(gen.prompts).toHaveLength(1);
    const prompt = gen.prompts[0];
    // No raw memory content leaks into the prompt
    expect(prompt).not.toContain('SECRET-ALPHA');
    expect(prompt).not.toContain('SECRET-BRAVO');
    // The prompt carries the metadata we passed, and only that
    expect(prompt).toContain('Phase: rem');
    expect(prompt).toContain('2-memory pair from clusters [0, 3] (charged)');
    expect(prompt).toContain('tension score 0.82 (tag overlap 2)');
  });

  it('buildNarrativePrompt omits seed/tension lines when summaries are absent', () => {
    const prompt = buildNarrativePrompt(makeInput(), {
      totalMemories: 1,
      totalEdges: 0,
      avgEdgeWeight: 0,
      orphanCount: 1,
    });
    expect(prompt).not.toContain('Dream seeds:');
    expect(prompt).not.toContain('Tensions:');
    expect(prompt).toContain('Sleep pressure: 60 -> 20');
  });
});

describe('writeDreamJournal — errors in result', () => {
  let store: MemoryStore;

  beforeEach(() => {
    store = new MemoryStore({ dbPath: ':memory:' });
  });

  afterEach(() => {
    store.close();
  });

  it('includes errors section when errors present', async () => {
    const input = makeInput({ errors: ['hebbian: something broke', 'decay: timeout'] });
    const { memory } = await writeDreamJournal(store, input, null);
    expect(memory).not.toBeNull();
    expect(memory!.content).toContain('Errors');
    expect(memory!.content).toContain('hebbian: something broke');
  });

  it('omits errors section when no errors', async () => {
    const input = makeInput({ errors: [] });
    const { memory } = await writeDreamJournal(store, input, null);
    expect(memory!.content).not.toContain('## Errors');
  });
});
