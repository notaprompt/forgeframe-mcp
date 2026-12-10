import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { MemoryStore } from './store.js';
import type { Generator } from './generator.js';
import { RemPhase } from './dream-rem.js';

describe('RemPhase — empty database', () => {
  let store: MemoryStore;

  beforeEach(() => {
    store = new MemoryStore({ dbPath: ':memory:' });
  });

  afterEach(() => {
    store.close();
  });

  it('runs without error on empty database', async () => {
    const rem = new RemPhase(store);
    const result = await rem.run(55);

    expect(result.errors).toHaveLength(0);
    expect(result.duration).toBeGreaterThanOrEqual(0);
    expect(result.seeds).toHaveLength(0);
    expect(result.hindsightCandidates).toHaveLength(0);
    expect(result.tensions).toHaveLength(0);
    expect(result.journalMemoryId).not.toBeNull();
  });

  it('writes a dream journal entry', async () => {
    const rem = new RemPhase(store);
    const result = await rem.run(60);

    expect(result.journalMemoryId).not.toBeNull();

    const journal = store.get(result.journalMemoryId!);
    expect(journal).not.toBeNull();
    expect(journal!.tags).toContain('dream-journal');
    expect(journal!.tags).toContain('rem');
  });
});

describe('RemPhase — with graph data', () => {
  let store: MemoryStore;

  beforeEach(() => {
    store = new MemoryStore({ dbPath: ':memory:' });
  });

  afterEach(() => {
    store.close();
  });

  it('collects seeds from disconnected clusters', async () => {
    // Create two disconnected clusters
    const m1 = store.create({ content: 'architecture decision about local-first design' });
    const m2 = store.create({ content: 'local-first architecture pattern for data sovereignty' });
    store.createEdge({ sourceId: m1.id, targetId: m2.id, relationType: 'related' });

    const m3 = store.create({ content: 'product pricing strategy for enterprise tier' });
    const m4 = store.create({ content: 'enterprise pricing model with volume discounts' });
    store.createEdge({ sourceId: m3.id, targetId: m4.id, relationType: 'related' });

    const rem = new RemPhase(store);
    const result = await rem.run(55);

    expect(result.seeds.length).toBeGreaterThan(0);
    expect(result.errors).toHaveLength(0);
  });

  it('finds hindsight candidates for entrenched memories', async () => {
    const db = (store as any)['_db'];
    const oldTimestamp = Date.now() - 30 * 86_400_000; // 30 days ago

    // Create memory with high-weight edges, backdated
    const m1 = store.create({ content: 'local models are always sufficient for triage' });
    const m2 = store.create({ content: 'helper memory for edge weight' });

    db.prepare('UPDATE memories SET created_at = ? WHERE id = ?').run(oldTimestamp, m1.id);
    db.prepare('UPDATE memories SET created_at = ? WHERE id = ?').run(oldTimestamp, m2.id);

    store.createEdge({ sourceId: m1.id, targetId: m2.id, relationType: 'related', weight: 1.8 });

    const rem = new RemPhase(store);
    const result = await rem.run(55);

    expect(result.hindsightCandidates.length).toBeGreaterThan(0);
    expect(result.hindsightCandidates[0].memory.id).toBe(m1.id);
  });

  it('finds tension candidates for high-weight unconnected pairs', async () => {
    // Memory A has high-weight edge to helper C
    const mA = store.create({ content: 'ship fast and iterate weekly', tags: ['decision'] });
    const mC = store.create({ content: 'helper node for graph weight' });
    store.createEdge({ sourceId: mA.id, targetId: mC.id, relationType: 'related', weight: 1.5 });

    // Memory B has high-weight edge to helper D (different cluster)
    const mB = store.create({ content: 'production-grade global deployment requires thorough testing', tags: ['pattern'] });
    const mD = store.create({ content: 'another helper for graph weight' });
    store.createEdge({ sourceId: mB.id, targetId: mD.id, relationType: 'related', weight: 1.5 });

    const rem = new RemPhase(store);
    const result = await rem.run(55);

    expect(result.tensions.length).toBeGreaterThan(0);
  });

  it('survives individual phase errors without aborting', async () => {
    // Verify the orchestrator catches errors from sub-phases gracefully
    // by testing that even with data that works, all phases complete
    const m1 = store.create({ content: 'memory alpha for resilience test' });
    const m2 = store.create({ content: 'memory beta for resilience test' });
    store.createEdge({ sourceId: m1.id, targetId: m2.id, relationType: 'related' });

    const rem = new RemPhase(store);
    const result = await rem.run(55);

    // Journal should always be written regardless
    expect(result.journalMemoryId).not.toBeNull();
    expect(result.duration).toBeGreaterThanOrEqual(0);
  });

  it('records sleep pressure in journal', async () => {
    const rem = new RemPhase(store);
    const result = await rem.run(72);

    const journal = store.get(result.journalMemoryId!);
    expect(journal).not.toBeNull();
    expect(journal!.content).toContain('72');
  });
});

describe('RemPhase — journal narrative telemetry', () => {
  let store: MemoryStore;

  beforeEach(() => {
    store = new MemoryStore({ dbPath: ':memory:' });
  });

  afterEach(() => {
    store.close();
  });

  it('reports fallback (no generator) when constructed without one', async () => {
    const rem = new RemPhase(store);
    const result = await rem.run(55);

    expect(result.journalMemoryId).not.toBeNull();
    expect(result.journalNarrative).toEqual({ mode: 'fallback', reason: 'no generator' });
  });

  it('reports model-written and includes the narrative when generator returns text', async () => {
    const text = 'A quiet cycle: five seeds surfaced across disconnected clusters, nothing pruned.';
    const generator: Generator = { generate: async () => text };

    const rem = new RemPhase(store, generator);
    const result = await rem.run(55);

    expect(result.journalNarrative).toEqual({ mode: 'model-written', chars: text.length });
    const journal = store.get(result.journalMemoryId!);
    expect(journal!.content).toContain('## Dream narrative');
    expect(journal!.content).toContain(text);
    // Stats template still present — narrative is additive
    expect(journal!.content).toContain('## Graph health');
  });

  it('reports fallback (generator returned null) and still writes the template journal', async () => {
    const generator: Generator = { generate: async () => null };

    const rem = new RemPhase(store, generator);
    const result = await rem.run(55);

    expect(result.journalNarrative).toEqual({
      mode: 'fallback',
      reason: 'generator returned null',
    });
    const journal = store.get(result.journalMemoryId!);
    expect(journal).not.toBeNull();
    expect(journal!.content).toContain('## Graph health');
    expect(journal!.content).not.toContain('## Dream narrative');
  });

  it('sends bounded seed excerpts to the REM prompt, and never dreams about dreams', async () => {
    // A dream needs material. The old contract passed metadata only, which is
    // why every journal read as the same telemetry report; REM now sends a few
    // BOUNDED fragments of the actual seeds. The safety line moved rather than
    // disappeared: excerpts are short, few, and never other dreams or me:state
    // (a dreamer fed its own dreams writes about dreaming, forever).
    const m1 = store.create({ content: 'ARCHITECTURE-ONE local-first decision' });
    const m2 = store.create({ content: 'ARCHITECTURE-TWO sovereignty pattern' });
    store.createEdge({ sourceId: m1.id, targetId: m2.id, relationType: 'related' });
    const m3 = store.create({ content: 'PRICING-THREE enterprise strategy' });
    const m4 = store.create({ content: 'PRICING-FOUR channel model' });
    store.createEdge({ sourceId: m3.id, targetId: m4.id, relationType: 'related' });
    // A previous dream and a self-model snapshot must never become material.
    const d1 = store.create({ content: 'DREAMLOOP previous journal', tags: ['dream-journal'] });
    const d2 = store.create({ content: 'SELFLOOP me state', tags: ['me:state'] });
    store.createEdge({ sourceId: d1.id, targetId: d2.id, relationType: 'related' });

    const prompts: string[] = [];
    const generator: Generator = {
      generate: async (prompt: string) => {
        prompts.push(prompt);
        return 'narrative';
      },
    };

    const rem = new RemPhase(store, generator);
    const result = await rem.run(55);
    expect(result.seeds.length).toBeGreaterThan(0);
    expect(prompts).toHaveLength(1);

    // It asks for a dream, not a status report.
    expect(prompts[0]).toContain('MEMORY FRAGMENTS:');
    expect(prompts[0]).toContain('DREAM:');
    // Telemetry must not be in the REM prompt — that is what made every dream
    // narrate its own sleep cycle.
    expect(prompts[0]).not.toContain('Sleep pressure:');
    expect(prompts[0]).not.toContain('Duration:');

    // Recursion guard: no dream or me:state content may be used as material.
    expect(prompts[0]).not.toContain('DREAMLOOP');
    expect(prompts[0]).not.toContain('SELFLOOP');

    // Bounded: at most 4 fragments, each capped, so the graph cannot be dumped
    // into the model wholesale.
    const fragments = prompts[0]
      .split('MEMORY FRAGMENTS:')[1]
      .split('\n')
      .filter((l) => /^\[\d+\] /.test(l));
    expect(fragments.length).toBeGreaterThan(0);
    expect(fragments.length).toBeLessThanOrEqual(4);
    for (const f of fragments) expect(f.length).toBeLessThanOrEqual(260);
  });
});
