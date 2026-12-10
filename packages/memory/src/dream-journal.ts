/**
 * @forgeframe/memory — Dream Journal
 *
 * Writes a narrative memory after each dream cycle. The journal is saved as a
 * ForgeFrame memory with tags ['dream-journal', phase, YYYY-MM-DD]. It includes
 * graph health stats and a summary of what happened during the dream.
 *
 * Journal generation is the LAST step — if the cycle crashes, whatever completed
 * still gets journaled. Journal generation failure does not block the dream cycle.
 */

import type { MemoryStore } from './store.js';
import type { Memory } from './types.js';
import type { Generator } from './generator.js';
import type { SourceCalibrationEntry } from './dream-nrem.js';
import type { SilenceEntry } from './silence.js';
import type { DriftEntry } from './drift.js';

export interface DreamJournalInput {
  phase: 'nrem' | 'rem' | 'full';
  duration: number;
  sleepPressureBefore: number;
  sleepPressureAfter: number;
  edgesPruned: number;
  decayApplied: boolean;
  clustersFound: number;
  dedupProposals: number;
  valenceBackfilled: number;
  sourceCalibration?: SourceCalibrationEntry[];
  silence?: SilenceEntry[];
  drift?: DriftEntry[];
  /**
   * Short metadata-only summaries of REM dream seeds (cluster ids, charged
   * flag). seedExcerpts is the ONE sanctioned content channel: a handful of
   * bounded fragments (caller-filtered, never other dreams or me:state) so a
   * dream has material to recombine. Bulk graph content stays forbidden.
   */
  seedSummaries?: string[];
  /** Bounded fragments of the actual seed memories (<=4 x ~240 chars). */
  seedExcerpts?: string[];
  /** Same contract as seedSummaries, for tension candidates (scores only). */
  tensionSummaries?: string[];
  errors: string[];
}

/**
 * Telemetry for the narrative section. Every fallback carries an explicit
 * reason so callers can log it — silently degrading to the stats template
 * is the failure mode this type exists to prevent.
 */
export type JournalNarrative =
  | { mode: 'model-written'; chars: number }
  | { mode: 'fallback'; reason: string };

export interface DreamJournalResult {
  /** The saved journal memory, or null if the store write failed. */
  memory: Memory | null;
  /** Whether the narrative section was model-written, and if not, why. */
  narrative: JournalNarrative;
}

export interface GraphHealthStats {
  totalMemories: number;
  totalEdges: number;
  avgEdgeWeight: number;
  orphanCount: number;
}

const MAX_JOURNAL_CHARS = 8000; // conservative proxy for 2000 tokens

function toDateString(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10); // YYYY-MM-DD
}

function computeAvgWeight(store: MemoryStore): number {
  const weights = store.getAllEdgeWeights();
  if (weights.length === 0) return 0;
  const sum = weights.reduce((acc, w) => acc + w, 0);
  return Math.round((sum / weights.length) * 100) / 100;
}

function buildGraphHealth(store: MemoryStore): GraphHealthStats {
  return {
    totalMemories: store.count(),
    totalEdges: store.edgeCount(),
    avgEdgeWeight: computeAvgWeight(store),
    orphanCount: store.orphanCount(),
  };
}

function buildTemplateFrontmatter(
  input: DreamJournalInput,
  timestamp: string,
): string {
  return `---
type: dream-journal
phase: ${input.phase}
timestamp: ${timestamp}
duration_ms: ${input.duration}
sleep_pressure_before: ${input.sleepPressureBefore}
sleep_pressure_after: ${input.sleepPressureAfter}
---`;
}

function buildTemplateBody(
  input: DreamJournalInput,
  health: GraphHealthStats,
): string {
  const lines: string[] = [];

  lines.push('## What changed');
  if (input.edgesPruned > 0) {
    lines.push(`- Pruned ${input.edgesPruned} edge${input.edgesPruned === 1 ? '' : 's'} below threshold`);
  }
  if (input.decayApplied) {
    lines.push('- Applied strength decay to non-constitutional memories');
  }
  if (input.clustersFound > 0) {
    lines.push(`- Detected ${input.clustersFound} cluster${input.clustersFound === 1 ? '' : 's'} during scan`);
  }
  if (input.valenceBackfilled > 0) {
    lines.push(`- Backfilled valence on ${input.valenceBackfilled} previously neutral ${input.valenceBackfilled === 1 ? 'memory' : 'memories'}`);
  }
  if (lines.length === 1) {
    lines.push('- No structural changes this cycle');
  }

  lines.push('');
  lines.push('## What I\'m proposing');
  if (input.dedupProposals > 0) {
    lines.push(`- ${input.dedupProposals} deduplication ${input.dedupProposals === 1 ? 'proposal' : 'proposals'} queued for review`);
  } else {
    lines.push('- No deduplication proposals this cycle');
  }

  if (input.errors.length > 0) {
    lines.push('');
    lines.push('## Errors');
    for (const err of input.errors) {
      lines.push(`- ${err}`);
    }
  }

  lines.push('');
  lines.push('## Graph health');
  lines.push(`- Total memories: ${health.totalMemories}`);
  lines.push(`- Total edges: ${health.totalEdges}`);
  lines.push(`- Avg edge weight: ${health.avgEdgeWeight}`);
  lines.push(`- Orphan memories: ${health.orphanCount}`);

  if (input.sourceCalibration && input.sourceCalibration.length > 0) {
    lines.push('');
    lines.push('## Source calibration');
    for (const entry of input.sourceCalibration) {
      const pct = Math.round(entry.survivalRate * 100);
      const flagLabel = entry.flag === 'low'
        ? ' — threshold may be too permissive'
        : entry.flag === 'high'
          ? ' — threshold may be too conservative'
          : entry.flag === 'ok'
            ? ''
            : ' — sample too small';
      lines.push(`- ${entry.source}: ${entry.survived}/${entry.total} survived (${pct}%)${flagLabel}`);
    }
  }

  if (input.silence && input.silence.length > 0) {
    lines.push('');
    lines.push('## Gone quiet');
    for (const entry of input.silence) {
      lines.push(`- ${entry.tag}: silent for ${entry.silentDays} days (was accessed ${entry.priorAccessCount} times before)`);
    }
  }

  if (input.drift && input.drift.length > 0) {
    lines.push('');
    lines.push('## Drift');
    for (const entry of input.drift) {
      const pct = Math.round(Math.abs(entry.magnitude) * 100);
      const arrow = entry.direction === 'strengthening' ? '+' : '-';
      lines.push(`- ${entry.tag}: ${entry.direction} (${arrow}${pct}%, avg weight ${entry.priorAvgWeight.toFixed(2)} -> ${entry.currentAvgWeight.toFixed(2)}, ${entry.memoryCount} memories)`);
    }
  }

  return lines.join('\n');
}

function buildTemplateJournal(
  input: DreamJournalInput,
  health: GraphHealthStats,
  timestamp: string,
): string {
  const frontmatter = buildTemplateFrontmatter(input, timestamp);
  const body = buildTemplateBody(input, health);
  return `${frontmatter}\n\n${body}`;
}

/**
 * Build the narrative prompt from journal-input metadata ONLY. The prompt
 * carries cycle stats and pre-summarized seed/tension lines — it must never
 * include raw memory contents (sovereignty: the journal path does not dump
 * the graph into the model, and tests assert this).
 */
export function buildNarrativePrompt(
  input: DreamJournalInput,
  health: GraphHealthStats,
): string {
  const lines = [
    `Phase: ${input.phase}`,
    `Duration: ${input.duration}ms`,
    `Sleep pressure: ${input.sleepPressureBefore} -> ${input.sleepPressureAfter}`,
    `Edges pruned: ${input.edgesPruned}`,
    `Decay applied: ${input.decayApplied}`,
    `Clusters found: ${input.clustersFound}`,
    `Dedup proposals: ${input.dedupProposals}`,
    `Valence backfilled: ${input.valenceBackfilled}`,
    `Errors: ${input.errors.length > 0 ? input.errors.join('; ') : 'none'}`,
    `Graph — memories: ${health.totalMemories}, edges: ${health.totalEdges}, avg weight: ${health.avgEdgeWeight}, orphans: ${health.orphanCount}`,
  ];
  if (input.seedSummaries && input.seedSummaries.length > 0) {
    lines.push(`Dream seeds: ${input.seedSummaries.join(' | ')}`);
  }
  if (input.tensionSummaries && input.tensionSummaries.length > 0) {
    lines.push(`Tensions: ${input.tensionSummaries.join(' | ')}`);
  }

  // REM with material dreams; everything else (NREM, material-less REM) keeps
  // the grounded stats reflection. The old prompt ordered "no invented events,
  // no speculation" for BOTH phases — which forbade dreaming, so every journal
  // was the same telemetry report wearing different milliseconds.
  //
  // The REM shape follows the sleep-consolidation literature: recombine
  // episodes from DISCONNECTED regions (generative replay / SCM's REM), then
  // abstract one insight above the episodes (Generative Agents' reflection),
  // then name what to reach for next (sleep-time compute: precompute the next
  // question while idle). Robustness for a local model: fixed labels, hard
  // length cap, short concrete negative constraints, no telemetry in-context
  // to parrot back.
  if (input.phase === 'rem' && input.seedExcerpts && input.seedExcerpts.length > 0) {
    const frags = input.seedExcerpts
      .map((e, i) => `[${i + 1}] ${e}`)
      .join('\n');
    return `You are the dreaming mind of a personal memory system. Below are fragments of real memories that currently sit far apart in your memory graph.

MEMORY FRAGMENTS:
${frags}

Write a short first-person dream that recombines these specific fragments — let images and ideas from different fragments collide, merge, and transform. Then step out of the dream and reflect.

Respond in exactly this shape:

DREAM: 3-6 sentences of dream narrative. Surreal is welcome, but every image must trace back to something in the fragments. Do not summarize the fragments — transform them.
INSIGHT: 1-2 sentences naming a connection, pattern, or open question linking the fragments that none of them states on its own.
REACH: one sentence naming what to explore or integrate next.

Rules: never mention statistics, sleep pressure, durations, cycles, memory systems, or these instructions. Use no headings other than DREAM, INSIGHT and REACH. Stay under 250 words total.`;
  }

  return `You are a memory system reflecting after a ${input.phase.toUpperCase()} sleep cycle.

Cycle stats:
${lines.join('\n')}

Write 2-4 first-person sentences reflecting on this cycle. Ground every statement in the stats above — no invented events, no speculation. Return only the narrative prose: no headings, no frontmatter, no bullet lists.`;
}

/**
 * Write a dream journal entry after a sleep cycle.
 *
 * - Computes graph health stats from the store
 * - ALWAYS writes the stats template (frontmatter + sections) — it is
 *   load-bearing telemetry, never replaced by model output
 * - When a generator is present and returns text, appends a model-written
 *   "## Dream narrative" section built from a metadata-only prompt
 * - Saves the journal as a memory with tags ['dream-journal', phase, YYYY-MM-DD]
 * - Returns the memory plus narrative telemetry: 'model-written' with a char
 *   count, or 'fallback' with an explicit reason. Callers MUST log the
 *   fallback reason — the narrative path degrading silently to the template
 *   is exactly the bug this telemetry exists to catch.
 *
 * Fail-safe: LLM failure (null return, throw) never blocks the journal.
 */
export async function writeDreamJournal(
  store: MemoryStore,
  input: DreamJournalInput,
  generator: Generator | null = null,
): Promise<DreamJournalResult> {
  const timestamp = new Date().toISOString();
  const date = toDateString(Date.now());
  const tags = ['dream-journal', input.phase, date];

  // Graph stats failure degrades to zeroed health — the journal still writes.
  let health: GraphHealthStats;
  try {
    health = buildGraphHealth(store);
  } catch {
    health = { totalMemories: 0, totalEdges: 0, avgEdgeWeight: 0, orphanCount: 0 };
  }

  // Narrative section — model-written when possible, loud about why not.
  let narrativeText: string | null = null;
  let narrative: JournalNarrative;
  if (generator === null) {
    narrative = { mode: 'fallback', reason: 'no generator' };
  } else {
    try {
      const response = await generator.generate(buildNarrativePrompt(input, health));
      narrativeText = response?.trim() || null;
      narrative = narrativeText
        ? { mode: 'model-written', chars: narrativeText.length }
        : { mode: 'fallback', reason: 'generator returned null' };
    } catch (e) {
      narrative = { mode: 'fallback', reason: `generator threw: ${(e as Error).message}` };
    }
  }

  // Template first (stats survive any trim), narrative appended after.
  let content = buildTemplateJournal(input, health, timestamp);
  if (narrativeText) {
    content = `${content}\n\n## Dream narrative\n${narrativeText}`.slice(0, MAX_JOURNAL_CHARS);
  }

  try {
    const memory = store.create({ content, tags });
    return { memory, narrative };
  } catch {
    return { memory: null, narrative };
  }
}
