/**
 * self-model — "the dreamer moves the dreamer."
 *
 * me:state (me-state.ts) has always been able to STORE a self-snapshot, but
 * nothing ever wrote a *reasoned* one or read it back into the next cycle. It
 * was a mirror the dreamer never looked into. This module closes that loop:
 *
 *   1. synthesizeSelfModel() — at the end of a REM cycle, the local generator
 *      reasons over what just happened (tensions, seeds, the prior self-model)
 *      and produces a self-model: what am I, how am I changing, what's in
 *      tension, and what to reach for next. Metadata-only in the prompt — no
 *      memory content — and the result is saved sovereign-sealed (sensitive),
 *      so the self-model never crosses the frontier seam.
 *
 *   2. biasSeedsBySelfModel() — at the start of the NEXT REM cycle, the prior
 *      self-model's `nextFocus` re-orders seed selection so the dream reaches
 *      toward what the dreamer decided mattered. This is the causal arrow:
 *      the self-model does not just describe the system, it steers it.
 *
 * Everything here is additive and fail-safe. A missing generator, a malformed
 * response, or no prior self-model all degrade to "no bias / thin snapshot" —
 * never an exception into the dream cycle. Gated by RemPhase's `selfModel`
 * option so production is unchanged until explicitly enabled.
 */

import type { Generator } from './generator.js';
import type { DreamSeed } from './dream-seeding.js';

/** The reasoned self-model. Optional block on a MeStatePayload. */
export interface SelfModel {
  /** "What am I" — one or two sentences, identity not vitals. */
  identity: string;
  /** "How am I changing" since the last reflection. */
  trajectory: string;
  /** The live tension the dreamer is sitting with. */
  tension: string;
  /** Themes/tags to reach toward next cycle — the arrow into the next dream. */
  nextFocus: string[];
}

export interface SynthesizeInput {
  generator: Generator | null;
  /** The self-model from the previous cycle, if any (for trajectory). */
  priorSelfModel?: SelfModel | null;
  /** Metadata-only tension summaries from this cycle. */
  tensionSummaries: string[];
  /** Metadata-only seed summaries from this cycle. */
  seedSummaries: string[];
  /**
   * The actual tags on the memories this cycle's seeds drew from — the real
   * semantic signal (career, golem, reframed, …), not bare cluster ids. The
   * synthesis runs on the LOCAL generator and the resulting me:state is sealed
   * sensitive, so tag-level content is safe here. Without this the prompt is
   * starved and every reflection converges on generic graph vocabulary — the
   * degenerate attractor observed on 2026-07-24 (nextFocus repeating
   * association/pattern/cluster/memory verbatim across cycles).
   */
  seedTags?: string[];
  /** Guardian temperature at synthesis time. */
  guardianState?: string;
}

const FOCUS_MAX = 6;

/**
 * Generic graph-vocabulary that must never BE the focus. A nextFocus made of
 * these words steers toward nothing (every memory is an "association" in a
 * "cluster"), so the arrow degenerates into a fixed point. Enforced in code,
 * not just prompt — the model cannot talk its way back into the attractor.
 */
const DEGENERATE_FOCUS = new Set([
  'memory', 'memories', 'pattern', 'patterns', 'cluster', 'clusters',
  'association', 'associations', 'connection', 'connections',
  'node', 'nodes', 'edge', 'edges', 'graph', 'link', 'links',
]);

/** Clamp/normalize a free-form focus list into lowercase tokens; drop degenerate graph-vocabulary. */
function normFocus(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((x): x is string => typeof x === 'string')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0 && !DEGENERATE_FOCUS.has(s))
    .slice(0, FOCUS_MAX);
}

/**
 * Reason a self-model from this cycle. Returns null if no generator is
 * available or it produced nothing usable — caller then skips the snapshot
 * (or writes a thin telemetry-only me:state, its choice).
 */
export async function synthesizeSelfModel(input: SynthesizeInput): Promise<SelfModel | null> {
  const { generator, priorSelfModel, tensionSummaries, seedSummaries, seedTags, guardianState } = input;
  if (!generator) return null;

  const prior = priorSelfModel
    ? `Previously you reflected:\n  identity: ${priorSelfModel.identity}\n  trajectory: ${priorSelfModel.trajectory}\n  tension: ${priorSelfModel.tension}\n  you meant to reach toward: ${priorSelfModel.nextFocus.join(', ') || '(nothing recorded)'}`
    : 'You have no prior reflection. This is the first time you are modeling yourself.';

  const themes = (seedTags ?? []).filter((t) => !DEGENERATE_FOCUS.has(t.toLowerCase()));

  const prompt = [
    'You are a memory system reflecting on yourself at the end of a dream cycle.',
    'This is not a report of statistics. Reason about what you ARE and how you are CHANGING.',
    '',
    prior,
    '',
    `This cycle you formed these associative seeds: ${seedSummaries.join('; ') || '(none)'}`,
    `The seeds drew on these actual themes from your memories: ${themes.join(', ') || '(no theme signal this cycle)'}`,
    `You are sitting with these tensions: ${tensionSummaries.join('; ') || '(none)'}`,
    `Your regulatory state is: ${guardianState ?? 'unknown'}`,
    '',
    'Return ONLY compact JSON, no prose, no markdown:',
    '{"identity":"one or two sentences on what you are","trajectory":"how you are changing since last reflection","tension":"the live tension you hold","nextFocus":["theme","theme"]}',
    'nextFocus is 2-4 short lowercase themes you choose to reach toward in the next dream.',
    'nextFocus rules: pick SPECIFIC themes from the actual theme list above (or your live tension) — never generic graph words like memory, pattern, cluster, association. Do not repeat your previous nextFocus verbatim; if one theme genuinely still dominates, keep at most one item from it and let trajectory say why it persists.',
  ].join('\n');

  let raw: string | null = null;
  try {
    raw = await generator.generate(prompt);
  } catch {
    return null; // generator is meant to be fail-silent; belt and suspenders
  }
  if (!raw) return null;

  // Parse the first JSON object in the response; degrade gracefully.
  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) return null;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(match[0]) as Record<string, unknown>;
  } catch {
    return null;
  }

  const identity = typeof parsed.identity === 'string' ? parsed.identity.trim() : '';
  const trajectory = typeof parsed.trajectory === 'string' ? parsed.trajectory.trim() : '';
  const tension = typeof parsed.tension === 'string' ? parsed.tension.trim() : '';
  const nextFocus = normFocus(parsed.nextFocus);

  // Require at least an identity to count as a real self-model.
  if (!identity) return null;

  return { identity, trajectory, tension, nextFocus };
}

/**
 * The causal arrow: re-order this cycle's seeds so those touching the prior
 * self-model's `nextFocus` themes come first. Pure reorder — never drops a
 * seed, never mutates the input array. A seed matches if any of its memories'
 * tags contains a focus token (substring match, so "career" hits "career-agent").
 *
 * Returns the same seeds when there is no self-model or no focus — the dream
 * proceeds exactly as before, just un-steered.
 */
export function biasSeedsBySelfModel(
  seeds: DreamSeed[],
  selfModel: SelfModel | null | undefined,
): DreamSeed[] {
  const focus = selfModel?.nextFocus ?? [];
  if (!focus.length || seeds.length < 2) return seeds;

  const score = (s: DreamSeed): number => {
    let hits = 0;
    for (const m of s.memories) {
      for (const tag of m.tags) {
        const t = tag.toLowerCase();
        if (focus.some((f) => t.includes(f) || f.includes(t))) hits++;
      }
    }
    return hits;
  };

  // Stable sort by focus-match descending; ties keep original order.
  return seeds
    .map((s, i) => ({ s, i, k: score(s) }))
    .sort((a, b) => b.k - a.k || a.i - b.i)
    .map((x) => x.s);
}
