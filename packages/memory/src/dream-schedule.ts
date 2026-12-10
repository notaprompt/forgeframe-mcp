/**
 * @forgeframe/memory — Dream Schedule
 *
 * Vision Phase 2 Task 2.2. Given a MemoryStore, decide whether the
 * orchestrator tick should wake an NREM phase, a REM phase, or remain
 * awake. The decision is driven by sleep pressure computed from the
 * store itself (unconsolidated memories, time since last dream journal,
 * unscanned contradictions, pending decay).
 *
 * Design goals:
 *   - Pure-ish: all inputs (store, generator, thresholds, factories) passed as
 *     parameters. No module-level state. No imports from ../server.
 *   - Graceful failure: a throw inside computeSleepPressure, or inside a
 *     phase's .run(), becomes a returned `error` field rather than a
 *     propagated exception. The orchestrator loop must never be torn down
 *     by a bad dream cycle.
 *   - Testable: phase construction is delegated to optional factory
 *     callbacks so unit tests can inject fakes without needing a real
 *     SQLite store or Hebbian/Consolidation engines.
 *   - Full cycle when both thresholds cross: NREM runs first (consolidate
 *     before integrate), then REM integrates and writes the dream-journal
 *     whose timestamp discharges the `unconsolidated` pressure term. NREM
 *     never journals, so running it alone would leave pressure pinned above
 *     threshold and hot-loop the daemon forever — REM MUST be dispatched in
 *     the same wake. See the deadlock regression in dream-integration.test.ts.
 *
 * Structured log lines use the `[dream]` prefix so tail-of-server.log
 * remains greppable.
 */

import type { MemoryStore } from './store.js';
import type { Generator } from './generator.js';
import type { SleepPressure } from './types.js';
import { computeSleepPressure as defaultComputeSleepPressure } from './sleep-pressure.js';
import { HebbianEngine } from './hebbian.js';
import { ConsolidationEngine } from './consolidation.js';
import { NremPhase, type NremResult } from './dream-nrem.js';
import { RemPhase, type RemResult } from './dream-rem.js';

export type DreamPhase = 'nrem' | 'rem' | 'full' | 'awake';

/**
 * Minimal shape the schedule needs from an NREM-like phase. Keeping this
 * narrow (instead of importing the full NremPhase type) lets tests pass
 * fakes without fabricating hebbian/consolidation engines.
 */
export interface NremRunner {
  run(): Promise<NremResult>;
}

/**
 * Same idea for REM. RemPhase.run takes the pre-dream pressure score; the
 * schedule supplies it when constructing the runner.
 */
export interface RemRunner {
  run(): Promise<RemResult>;
}

export interface DreamResult {
  /** Which phase actually ran (or 'awake' if none). */
  phase: DreamPhase;
  /** Pressure reading at decision time. Useful for log lines + events. */
  pressure: SleepPressure;
  /** Populated iff phase === 'nrem' and .run() succeeded. */
  nremResult?: NremResult;
  /** Populated iff phase === 'rem' and .run() succeeded. */
  remResult?: RemResult;
  /** Populated iff the selected phase threw. phase is still set to the attempt. */
  error?: string;
}

export interface MaybeDreamOptions {
  store: MemoryStore;
  /** Optional LLM. REM and valence backfill use it; NREM runs without. */
  generator?: Generator | null;
  /**
   * Score at which NREM fires. Defaults to 20, matching
   * sleep-pressure.ts's own NREM_THRESHOLD. Scores are absolute
   * (unconsolidated × 0.4 + hoursSinceLastDream × 0.3 + …), not 0–1.
   */
  nremThreshold?: number;
  /**
   * Score at which REM fires. Defaults to 50, matching
   * sleep-pressure.ts's FULL_THRESHOLD. REM implies NREM coverage in
   * the biology; in this system we run NREM first when both cross.
   */
  remThreshold?: number;
  /**
   * Override for computeSleepPressure. Tests inject a stub; production
   * leaves it undefined and the real DB-backed version runs.
   */
  computePressure?: (store: MemoryStore) => SleepPressure;
  /**
   * Factory for the NREM runner. Defaults to constructing a real
   * NremPhase with Hebbian + Consolidation engines.
   */
  nremFactory?: (store: MemoryStore, generator: Generator | null) => NremRunner;
  /**
   * Factory for the REM runner. Defaults to constructing a real
   * RemPhase that closes over the current pressure score.
   */
  remFactory?: (
    store: MemoryStore,
    generator: Generator | null,
    pressureScore: number,
    recentSeedIds?: Set<string>,
  ) => RemRunner;
  /**
   * No-repeat window: memory ids seeded in the last few cycles. Forwarded to
   * the REM phase so consecutive dreams draw from fresh graph regions. The
   * daemon owns and rolls this set; undefined keeps prior behavior.
   */
  recentSeedIds?: Set<string>;
  /**
   * Optional logger. Defaults to process.stderr.write. Tests can
   * inject vi.fn() to assert on log lines without capturing stderr.
   */
  log?: (line: string) => void;
  /**
   * Refractory guard. Minimum wall-clock gap between dreams that actually
   * run. Default 0 = disabled (preserves all pre-existing behavior). When
   * > 0, if a phase WOULD fire but `(now - lastDreamAt) < minDreamIntervalMs`
   * we short-circuit to `awake`. This is what stops NREM-band chatter: NREM
   * sits between the two thresholds and never journals, so it never
   * discharges pressure and would otherwise re-fire on every ~30s tick.
   */
  minDreamIntervalMs?: number;
  /**
   * Wall-clock ms of the last dream that actually ran. The daemon holds this
   * in-process across ticks. 0/undefined means "no dream yet" — the guard is
   * inert until the first real dream sets it.
   */
  lastDreamAt?: number;
  /**
   * Injectable clock for the refractory check. Defaults to Date.now().
   * Tests pass a fixed epoch so no real timers are involved.
   */
  now?: number;
  /**
   * Starvation ceiling, in hours. Default 0 = disabled (preserves behavior).
   * When > 0, if the last dream journal is older than this many hours we force a
   * full cycle so REM writes a journal and pressure discharges — REGARDLESS of
   * the current score. This covers two starvation regimes: pressure stuck in the
   * 20-50 NREM dead band (2026-07-02→04, 64h of 0-work NREM), AND pressure
   * sitting BELOW nremThreshold entirely (2026-07-07→08, 35h — after a dream
   * discharges the score, only hoursSinceLastDream at ~0.3/hr feeds it, so it can
   * stay under threshold for days). The check is evaluated before the low-
   * pressure early return; REM is the only phase that discharges, so this is what
   * guarantees the brain cannot go dark. (Name kept for the env-var contract;
   * scope is no longer NREM-band-only.)
   */
  maxNremStarvationHours?: number;
}

const DEFAULT_NREM_THRESHOLD = 20;
const DEFAULT_REM_THRESHOLD = 50;

function defaultLog(line: string): void {
  // Mirror the existing [orchestrator]/[triggers] convention so tail -f
  // on server.log stays readable.
  process.stderr.write(line.endsWith('\n') ? line : `${line}\n`);
}

function defaultNremFactory(store: MemoryStore, generator: Generator | null): NremRunner {
  return new NremPhase(
    store,
    new HebbianEngine(store),
    new ConsolidationEngine(store, generator as Generator),
    generator,
  );
}

/**
 * Log the journal-narrative telemetry from a RemResult. One line, always —
 * `model-written (N chars)` on the happy path, `fallback (reason)` otherwise.
 * The fallback line is the loud degradation signal: a dream cycle producing
 * a stats-template journal with a live generator must be visible in server.log.
 */
function logJournalNarrative(remResult: RemResult, log: (line: string) => void): void {
  const n = remResult.journalNarrative;
  if (!n) return;
  log(
    n.mode === 'model-written'
      ? `[dream] journal narrative: model-written (${n.chars} chars)`
      : `[dream] journal narrative: fallback (${n.reason})`,
  );
}

function defaultRemFactory(
  store: MemoryStore,
  generator: Generator | null,
  pressureScore: number,
  recentSeedIds?: Set<string>,
): RemRunner {
  // Self-model pass ("the dreamer moves the dreamer") is opt-in via env so
  // production stays unchanged until explicitly enabled: FORGEFRAME_SELF_MODEL=1.
  const selfModel = process.env.FORGEFRAME_SELF_MODEL === '1';
  const phase = new RemPhase(store, generator, { selfModel, recentSeedIds });
  // Wrap .run() so the schedule doesn't need to know about the pressure-
  // score argument RemPhase requires. Callers see a uniform `run()` shape.
  return { run: () => phase.run(pressureScore) };
}

/**
 * Decide whether to dream, and if so run the selected phase.
 *
 * Never throws. On any internal failure returns a DreamResult with
 * `error` populated. This is load-bearing: the orchestrator tick loop
 * fire-and-forgets this call, and we do not want an unhandled rejection
 * taking down the daemon.
 */
export async function maybeDream(opts: MaybeDreamOptions): Promise<DreamResult> {
  const {
    store,
    generator = null,
    nremThreshold = DEFAULT_NREM_THRESHOLD,
    remThreshold = DEFAULT_REM_THRESHOLD,
    computePressure = defaultComputeSleepPressure,
    nremFactory = defaultNremFactory,
    remFactory = defaultRemFactory,
    log = defaultLog,
    minDreamIntervalMs = 0,
    lastDreamAt = 0,
    now = Date.now(),
    maxNremStarvationHours = 0,
    recentSeedIds,
  } = opts;

  // Step 1: read pressure. If this throws, we cannot make a decision;
  // return awake with an error so the caller can still emit something.
  let pressure: SleepPressure;
  try {
    pressure = computePressure(store);
  } catch (e) {
    const message = (e as Error).message ?? String(e);
    log(`[dream] pressure compute failed: ${message}`);
    // Synthesize a zeroed pressure so the shape is stable for callers.
    return {
      phase: 'awake',
      pressure: {
        score: 0,
        components: {
          unconsolidated: 0,
          hoursSinceLastDream: 0,
          unscannedContradictions: 0,
          pendingDecay: 0,
        },
        recommendation: 'sleep',
      },
      error: `pressure: ${message}`,
    };
  }

  const nremCrossed = pressure.score >= nremThreshold;
  const remCrossed = pressure.score >= remThreshold;

  // Starvation override. REM is the ONLY phase that writes a dream-journal and
  // discharges pressure. After a dream drops the score below nremThreshold the
  // only live pressure term is hoursSinceLastDream (~0.3/hr), so the score can
  // sit under threshold for days — the brain dreams once, discharges, and then
  // never crosses threshold again on its own. If the last journal is older than
  // the ceiling we force a full cycle regardless of score. This MUST be computed
  // before the low-pressure early return below: the 2026-07-07→08 35h starvation
  // was this exact check nested *past* that return and gated on phase==='nrem',
  // so it was reachable only from the 20-50 dead band the score never entered.
  // Default maxNremStarvationHours=0 keeps it inert (preserves prior behavior).
  const starving =
    maxNremStarvationHours > 0 &&
    pressure.components.hoursSinceLastDream >= maxNremStarvationHours;

  // Step 2: low pressure and not starving — nothing to do.
  if (!nremCrossed && !remCrossed && !starving) {
    // Deliberately no log line on the common case; avoids Feed Tab noise.
    return { phase: 'awake', pressure };
  }

  // Step 2.5: refractory guard. A phase WOULD fire (some threshold crossed),
  // but if the last real dream was too recent we stay awake. Applies to ALL
  // phases — critically to NREM, which never journals and so never discharges
  // pressure; without this floor an NREM-band pressure re-fires every tick.
  // Only a min-interval refractory is implemented (no hysteresis/rearm-floor):
  // hysteresis would require persistent cross-call "armed" state, and the
  // min-interval alone fully prevents chatter, so per the two-way-door rule we
  // do not add it. Default minDreamIntervalMs=0 keeps the guard inert.
  // A starving brain is never held by the chatter guard: starvation implies the
  // last journal is >maxNremStarvationHours old, far beyond any refractory
  // window, so this only closes a theoretical hole (an NREM-only dream having
  // stamped lastDreamAt without journaling) — the brain must not go dark.
  if (
    minDreamIntervalMs > 0 &&
    lastDreamAt &&
    !starving &&
    now - lastDreamAt < minDreamIntervalMs
  ) {
    log(
      `[dream] refractory hold score=${pressure.score.toFixed(2)} ` +
        `sinceLast=${now - lastDreamAt}ms < min=${minDreamIntervalMs}ms`,
    );
    return { phase: 'awake', pressure };
  }

  // Step 3: choose phase.
  //   full = both thresholds crossed → NREM (clean) then REM (integrate +
  //          journal that discharges pressure). This is the convergence fix:
  //          NREM alone never journals, so pressure would stay pinned.
  //   nrem = only the NREM threshold crossed → cheap maintenance, no integrate.
  //   rem  = only REM crossed (nremThreshold configured above remThreshold).
  // The log line is the audit trail.
  let phase: DreamPhase =
    nremCrossed && remCrossed ? 'full' : nremCrossed ? 'nrem' : 'rem';

  // Starvation escalation: force a full cycle so REM writes a journal and
  // pressure discharges. `starving` (computed above the early return) is true
  // whenever the last journal is older than the ceiling — whether we reached
  // here from the 20-50 NREM dead band OR from below the NREM threshold
  // entirely. The mechanical safety valve for the 2026-07-02→04 (dead-band) and
  // 2026-07-07→08 (sub-threshold) dream-starvation wounds. No-op if already full.
  if (starving && phase !== 'full') {
    log(
      `[dream] starvation escalation: ` +
        `hoursSinceLastDream=${pressure.components.hoursSinceLastDream.toFixed(1)}h >= ` +
        `${maxNremStarvationHours}h — forcing full cycle`,
    );
    phase = 'full';
  }

  log(
    `[dream] wake phase=${phase} score=${pressure.score.toFixed(2)} rec=${pressure.recommendation}`,
  );

  // Edge-snapshot logging for the physicist organ (symbolic regression on
  // dW/dt needs history, not one state). One compact JSONL line per dream
  // wake, pre-phase so the sample point is consistent across cycles.
  // Fail-safe: any error is logged and the dream proceeds untouched.
  // Disable with FORGEFRAME_EDGE_SNAPSHOTS=0. ~90KB/line, ~20MB/month.
  if (process.env.FORGEFRAME_EDGE_SNAPSHOTS !== '0') {
    try {
      const { appendFileSync, mkdirSync } = await import('fs');
      const { join } = await import('path');
      const { homedir } = await import('os');
      const dir = join(homedir(), '.forgeframe');
      mkdirSync(dir, { recursive: true });
      const edges = store.listEdgeSnapshots();
      const line = JSON.stringify({
        t: Date.now(),
        phase,
        pressure: pressure.score,
        edges: edges.map((e) => [e.id, e.w, e.lh]),
      });
      appendFileSync(join(dir, 'edge-snapshots.jsonl'), line + '\n');
    } catch (e) {
      log(`[dream] edge-snapshot failed (non-fatal): ${(e as Error).message}`);
    }
  }

  // Step 4: run the chosen phase with graceful failure.
  if (phase === 'nrem') {
    let runner: NremRunner;
    try {
      runner = nremFactory(store, generator);
    } catch (e) {
      const message = (e as Error).message ?? String(e);
      log(`[dream] nrem factory threw: ${message}`);
      return { phase: 'nrem', pressure, error: `factory: ${message}` };
    }

    try {
      const nremResult = await runner.run();
      log(
        `[dream] nrem complete duration=${nremResult.duration}ms ` +
          `edgesPruned=${nremResult.edgesPruned} nodesRescaled=${nremResult.nodesRescaled} clusters=${nremResult.clustersFound} ` +
          `errors=${nremResult.errors.length}`,
      );
      return { phase: 'nrem', pressure, nremResult };
    } catch (e) {
      const message = (e as Error).message ?? String(e);
      log(`[dream] nrem run threw: ${message}`);
      return { phase: 'nrem', pressure, error: message };
    }
  }

  // phase === 'full': run a complete NREM -> REM cycle. NREM cleans the graph
  // first (consolidate before integrate); REM then integrates AND writes the
  // dream-journal whose timestamp discharges the `unconsolidated` pressure
  // term. Dispatching REM here is what breaks the NREM-lock deadlock. An NREM
  // failure is recorded but must NOT stop REM — REM is what discharges pressure.
  if (phase === 'full') {
    let nremResult: NremResult | undefined;
    let nremError: string | undefined;
    try {
      const nremRunner = nremFactory(store, generator);
      nremResult = await nremRunner.run();
      log(
        `[dream] nrem complete duration=${nremResult.duration}ms ` +
          `edgesPruned=${nremResult.edgesPruned} nodesRescaled=${nremResult.nodesRescaled} clusters=${nremResult.clustersFound} ` +
          `errors=${nremResult.errors.length}`,
      );
    } catch (e) {
      nremError = (e as Error).message ?? String(e);
      log(`[dream] nrem run threw: ${nremError}`);
    }

    let remResult: RemResult | undefined;
    let remError: string | undefined;
    try {
      const remRunner = remFactory(store, generator, pressure.score, recentSeedIds);
      remResult = await remRunner.run();
      log(
        `[dream] rem complete duration=${remResult.duration}ms ` +
          `seeds=${remResult.seeds.length} tensions=${remResult.tensions.length} ` +
          `errors=${remResult.errors.length}`,
      );
      logJournalNarrative(remResult, log);
    } catch (e) {
      remError = (e as Error).message ?? String(e);
      log(`[dream] rem run threw: ${remError}`);
    }

    const combinedError = [nremError, remError].filter(Boolean).join('; ') || undefined;
    return { phase: 'full', pressure, nremResult, remResult, error: combinedError };
  }

  // phase === 'rem'
  let runner: RemRunner;
  try {
    runner = remFactory(store, generator, pressure.score, recentSeedIds);
  } catch (e) {
    const message = (e as Error).message ?? String(e);
    log(`[dream] rem factory threw: ${message}`);
    return { phase: 'rem', pressure, error: `factory: ${message}` };
  }

  try {
    const remResult = await runner.run();
    log(
      `[dream] rem complete duration=${remResult.duration}ms ` +
        `seeds=${remResult.seeds.length} tensions=${remResult.tensions.length} ` +
        `errors=${remResult.errors.length}`,
    );
    logJournalNarrative(remResult, log);
    return { phase: 'rem', pressure, remResult };
  } catch (e) {
    const message = (e as Error).message ?? String(e);
    log(`[dream] rem run threw: ${message}`);
    return { phase: 'rem', pressure, error: message };
  }
}

/**
 * Build a short human-readable summary line for the DreamResult. Used
 * by the daemon's onDreamTick emitter and by Feed Tab renderers. Kept
 * next to maybeDream so both ends of the pipeline stay in sync.
 */
export function summarizeDreamResult(result: DreamResult): string {
  if (result.error) {
    return `dream ${result.phase} failed: ${result.error} (pressure ${result.pressure.score.toFixed(1)})`;
  }
  if (result.phase === 'awake') {
    return `awake (pressure ${result.pressure.score.toFixed(1)} / ${result.pressure.recommendation})`;
  }
  if (result.phase === 'nrem' && result.nremResult) {
    const r = result.nremResult;
    return `nrem: ${r.edgesPruned} edges pruned, ${r.nodesRescaled} nodes rescaled, ${r.clustersFound} clusters, ${r.duration}ms`;
  }
  if (result.phase === 'rem' && result.remResult) {
    const r = result.remResult;
    return `rem: ${r.seeds.length} seeds, ${r.tensions.length} tensions, ${r.duration}ms`;
  }
  if (result.phase === 'full') {
    const n = result.nremResult;
    const r = result.remResult;
    const nremPart = n ? `${n.edgesPruned} edges pruned, ${n.clustersFound} clusters` : 'nrem skipped';
    const remPart = r ? `${r.seeds.length} seeds, ${r.tensions.length} tensions` : 'rem skipped';
    return `full: ${nremPart}; ${remPart}`;
  }
  return `dream ${result.phase}`;
}
