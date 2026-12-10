/**
 * @forgeframe/memory — REM Dream Phase
 *
 * Orchestrates the expensive creative dreaming phase:
 * seeding + hindsight + tension detection + journal.
 *
 * REM runs only when sleep pressure >= 50. Each sub-phase is
 * wrapped in try/catch so one failure cannot abort the cycle.
 * Journal is always the last step — written even if earlier phases fail.
 */

import type { MemoryStore } from './store.js';
import type { Generator } from './generator.js';
import { selectSeeds, type DreamSeed } from './dream-seeding.js';
import { findHindsightCandidates, type HindsightCandidate } from './hindsight.js';
import { findTensionCandidates, type TensionCandidate } from './tensions.js';
import {
  writeDreamJournal,
  type DreamJournalInput,
  type JournalNarrative,
} from './dream-journal.js';
import { loadLatestMeState, saveMeState } from './me-state.js';
import {
  synthesizeSelfModel,
  biasSeedsBySelfModel,
  type SelfModel,
} from './self-model.js';
import { emitCurriculum } from './dream-curriculum.js';

export interface RemResult {
  duration: number;
  seeds: DreamSeed[];
  hindsightCandidates: HindsightCandidate[];
  tensions: TensionCandidate[];
  journalMemoryId: string | null;
  /**
   * Narrative telemetry from the journal step: model-written (with char
   * count) or fallback (with reason). Absent only if the journal step threw
   * before writeDreamJournal returned. dream-schedule logs this — silent
   * template degradation is a bug.
   */
  journalNarrative?: JournalNarrative;
  /**
   * Id of the me:state snapshot written by the self-model pass this cycle,
   * or null if the pass is disabled or produced nothing. See self-model.ts.
   */
  selfModelMemoryId?: string | null;
  errors: string[];
}

export interface RemPhaseOptions {
  /**
   * Enable the self-model pass — "the dreamer moves the dreamer." When on,
   * REM loads the prior reasoned me:state to bias seeding toward what the
   * dreamer chose to reach for, and writes a fresh reasoned me:state at the
   * end. Off by default: production is unchanged until explicitly enabled.
   */
  selfModel?: boolean;
  /**
   * Memory ids seeded in recent cycles — passed through to selectSeeds as the
   * no-repeat window. The daemon owns the rolling window; this phase just
   * forwards it.
   */
  recentSeedIds?: Set<string>;
}

export class RemPhase {
  constructor(
    private store: MemoryStore,
    private generator: Generator | null = null,
    private opts: RemPhaseOptions = {},
  ) {}

  async run(sleepPressureBefore: number): Promise<RemResult> {
    const start = Date.now();
    const result: RemResult = {
      duration: 0,
      seeds: [],
      hindsightCandidates: [],
      tensions: [],
      journalMemoryId: null,
      errors: [],
    };

    // Self-model feedback: load the prior reasoned self-model so this dream can
    // reach toward what the dreamer last decided mattered. Fail-safe: any error
    // leaves priorSelfModel null and the dream proceeds un-steered.
    let priorSelfModel: SelfModel | null = null;
    if (this.opts.selfModel) {
      try {
        const row = await loadLatestMeState({ store: this.store, limit: 1 });
        priorSelfModel = row?.payload.selfModel ?? null;
      } catch (e) {
        result.errors.push(`self-model load: ${(e as Error).message}`);
      }
    }

    // Step 1: Dream seeding — find candidate pairs from disconnected regions.
    // When a prior self-model exists, its nextFocus re-orders the seeds (the arrow).
    try {
      result.seeds = selectSeeds(this.store, 5, this.opts.recentSeedIds);
      if (this.opts.selfModel) {
        result.seeds = biasSeedsBySelfModel(result.seeds, priorSelfModel);
      }
    } catch (e) {
      result.errors.push(`seeding: ${(e as Error).message}`);
    }

    // Step 2: Hindsight review — surface entrenched memories
    try {
      result.hindsightCandidates = findHindsightCandidates(this.store, 1);
    } catch (e) {
      result.errors.push(`hindsight: ${(e as Error).message}`);
    }

    // Step 3: Tension detection — find productive friction
    try {
      result.tensions = findTensionCandidates(this.store, 3);
    } catch (e) {
      result.errors.push(`tensions: ${(e as Error).message}`);
    }

    // Step 4: Dream journal — always the last step, always written
    try {
      const duration = Date.now() - start;
      const journalInput: DreamJournalInput = {
        phase: 'rem',
        duration,
        sleepPressureBefore,
        sleepPressureAfter: sleepPressureBefore * 0.3, // REM drops pressure significantly
        edgesPruned: 0,
        decayApplied: false,
        clustersFound: 0,
        dedupProposals: 0,
        valenceBackfilled: 0,
        // Bounded excerpts of the ACTUAL seed memories. A dream needs material:
        // the metadata-only prompt produced identical telemetry reports every
        // cycle ("dreams lately seem the same", 2026-07-30). Bounded and
        // filtered — never the graph, never other dreams, never me:state —
        // and generation is loopback-only, so nothing crosses the seam.
        seedExcerpts: result.seeds
          .flatMap((s) => s.memories)
          .filter((m) => !m.tags.some((t) => t === 'dream-journal' || t === 'me:state'))
          .slice(0, 4)
          .map((m) => m.content.replace(/\s+/g, ' ').trim().slice(0, 240)),
        seedSummaries: result.seeds.slice(0, 3).map(
          (s) =>
            `${s.memories.length}-memory pair from clusters [${s.clusterIds.join(', ')}]${s.hasCharged ? ' (charged)' : ''}`,
        ),
        tensionSummaries: result.tensions.slice(0, 3).map(
          (t) => `tension score ${t.tensionScore.toFixed(2)} (tag overlap ${t.tagOverlap})`,
        ),
        errors: result.errors,
      };

      // Reflection (Generative-Agents move, 2026-08-05): ONE insight per cycle,
      // synthesized from this dream's seed memories, saved as a cited memory.
      // FORGEFRAME_DREAM_REFLECTION=0 disables. Fail-silent.
      if (process.env.FORGEFRAME_DREAM_REFLECTION !== '0' && this.generator && result.seeds.length >= 2 && sleepPressureBefore >= 90) {
        try {
          const src = result.seeds.slice(0, 2).flatMap((s2) => s2.memories).slice(0, 4);
          const raw = await this.generator.generate(
            'From these memories, write ONE insight (2-3 sentences) that genuinely connects them — ' +
            'a pattern, tension, or implication. Plain voice, no preamble, no invention beyond the texts.\n\n' +
            src.map((m, i2) => `[${i2 + 1}] ` + (m.content || '').slice(0, 500)).join('\n\n'),
          );
          const text = (raw ?? '').trim();
          if (text.length > 40) {
            const ins = this.store.create({
              content: '[insight] ' + text.slice(0, 700),
              tags: ['insight', 'source:dream'],
              metadata: { citedIds: src.map((m) => m.id) },
              sensitivity: 'sensitive',
            });
            for (const m of src) {
              try { this.store.createEdge({ sourceId: ins.id, targetId: m.id, relationType: 'derived-from', weight: 1.5 }); } catch { /* dup */ }
            }
          }
        } catch { /* reflection must never kill the dream */ }
      }
      const journal = await writeDreamJournal(this.store, journalInput, this.generator);
      result.journalMemoryId = journal.memory?.id ?? null;
      result.journalNarrative = journal.narrative;
    } catch (e) {
      result.errors.push(`journal: ${(e as Error).message}`);
    }

    // Step 5: Self-model — the dreamer reflects on what it is and how it is
    // changing, and records what to reach for next. Sovereign-sealed. Gated,
    // fail-safe: any failure is recorded and the cycle still returns clean.
    if (this.opts.selfModel) {
      try {
        // The seeds' actual memory tags are the semantic signal the reflection
        // reasons over (local generation, sealed-sensitive output — safe).
        // Deduped, frequency-ordered, capped; session/system bookkeeping tags dropped.
        const tagCounts = new Map<string, number>();
        for (const s of result.seeds) {
          for (const m of s.memories) {
            for (const tag of m.tags) {
              const t = tag.toLowerCase();
              if (t.startsWith('session:') || t.startsWith('source:') || t === 'me:state' || t === 'dream-journal') continue;
              tagCounts.set(t, (tagCounts.get(t) ?? 0) + 1);
            }
          }
        }
        const seedTags = [...tagCounts.entries()]
          .sort((a, b) => b[1] - a[1])
          .slice(0, 12)
          .map(([t]) => t);

        const selfModel = await synthesizeSelfModel({
          generator: this.generator,
          priorSelfModel,
          seedTags,
          seedSummaries: result.seeds.slice(0, 3).map(
            (s) => `${s.memories.length}-memory pair from clusters [${s.clusterIds.join(', ')}]${s.hasCharged ? ' (charged)' : ''}`,
          ),
          tensionSummaries: result.tensions.slice(0, 3).map(
            (t) => `tension score ${t.tensionScore.toFixed(2)} (tag overlap ${t.tagOverlap})`,
          ),
        });
        if (selfModel) {
          result.selfModelMemoryId = await saveMeState({
            store: this.store,
            // sensitivity defaults to 'sensitive' — the self-model never crosses the seam
            payload: {
              ts: new Date().toISOString(),
              recentActivity: { lastDream: { phase: 'rem', ts: new Date().toISOString() } },
              selfModel,
              notes: selfModel.identity,
            },
          });
        }
      } catch (e) {
        result.errors.push(`self-model: ${(e as Error).message}`);
      }
    }

    // Curriculum (sleep-time compute): opt-in training pairs from the day's episodes.
    if (process.env.FORGEFRAME_DREAM_CURRICULUM === '1') {
      try { await emitCurriculum(this.store, { generator: this.generator }); } catch { /* fail-silent */ }
    }

    result.duration = Date.now() - start;
    return result;
  }
}
