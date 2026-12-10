/**
 * Tests for dream-schedule.ts
 *
 * The module is intentionally DI-heavy so these tests do not need a real
 * SQLite database. We pass a sentinel MemoryStore stand-in (only identity-
 * compared), a stub computePressure, and stub factories.
 */
import { describe, it, expect, vi } from 'vitest';
import type { MemoryStore } from './store.js';
import type { SleepPressure } from './types.js';
import type { NremResult } from './dream-nrem.js';
import type { RemResult } from './dream-rem.js';
import { maybeDream, summarizeDreamResult, type DreamResult } from './dream-schedule.js';

// --- Fixtures ---

// Edge snapshots append to ~/.forgeframe/edge-snapshots.jsonl on every wake.
// Tests must never write to the real home dir, and a bare fakeStore made the
// snapshot throw — which emitted an extra non-fatal log line and broke the
// log-count assertions. Disable the feature for this suite and stub the reader.
process.env.FORGEFRAME_EDGE_SNAPSHOTS = '0';

function fakeStore(): MemoryStore {
  // A bare object is fine — none of the default factories run when we
  // inject our own, and computePressure is stubbed. listEdgeSnapshots is
  // stubbed because the wake path reads it before the phase runs.
  return { listEdgeSnapshots: () => [] } as unknown as MemoryStore;
}

function pressure(
  score: number,
  recommendation: SleepPressure['recommendation'] = 'sleep',
  hoursSinceLastDream = 0,
): SleepPressure {
  return {
    score,
    components: {
      unconsolidated: 0,
      hoursSinceLastDream,
      unscannedContradictions: 0,
      pendingDecay: 0,
    },
    recommendation,
  };
}

function fakeNremResult(overrides: Partial<NremResult> = {}): NremResult {
  return {
    duration: 12,
    edgesPruned: 3,
    nodesRescaled: 0,
    decayApplied: true,
    clustersFound: 2,
    dedupProposals: 1,
    valenceBackfilled: 0,
    sourceCalibration: [],
    silence: [],
    drift: [],
    errors: [],
    ...overrides,
  };
}

function fakeRemResult(overrides: Partial<RemResult> = {}): RemResult {
  return {
    duration: 44,
    seeds: [],
    hindsightCandidates: [],
    tensions: [],
    journalMemoryId: null,
    errors: [],
    ...overrides,
  };
}

// --- Tests ---

describe('maybeDream', () => {
  it('returns phase=awake when pressure is below both thresholds, without invoking either phase', async () => {
    const nremRun = vi.fn();
    const remRun = vi.fn();
    const log = vi.fn();

    const result = await maybeDream({
      store: fakeStore(),
      computePressure: () => pressure(5),
      nremFactory: () => ({ run: nremRun }),
      remFactory: () => ({ run: remRun }),
      log,
    });

    expect(result.phase).toBe('awake');
    expect(result.nremResult).toBeUndefined();
    expect(result.remResult).toBeUndefined();
    expect(result.error).toBeUndefined();
    expect(result.pressure.score).toBe(5);
    expect(nremRun).not.toHaveBeenCalled();
    expect(remRun).not.toHaveBeenCalled();
    // Awake is the common case — no log noise on it.
    expect(log).not.toHaveBeenCalled();
  });

  it('runs NREM when score crosses nremThreshold only', async () => {
    const nremRun = vi.fn(async () => fakeNremResult({ edgesPruned: 7 }));
    const remRun = vi.fn();
    const log = vi.fn();

    const result = await maybeDream({
      store: fakeStore(),
      computePressure: () => pressure(25, 'nrem'),
      nremFactory: () => ({ run: nremRun }),
      remFactory: () => ({ run: remRun }),
      log,
    });

    expect(result.phase).toBe('nrem');
    expect(result.nremResult).toEqual(fakeNremResult({ edgesPruned: 7 }));
    expect(result.remResult).toBeUndefined();
    expect(result.error).toBeUndefined();
    expect(nremRun).toHaveBeenCalledTimes(1);
    expect(remRun).not.toHaveBeenCalled();
    // Two log lines: the wake announcement + the complete summary.
    expect(log).toHaveBeenCalledTimes(2);
    expect(log.mock.calls[0][0]).toContain('[dream] wake phase=nrem');
    expect(log.mock.calls[1][0]).toContain('[dream] nrem complete');
  });

  it('escalates NREM-band to a full cycle when the last journal is past the starvation ceiling', async () => {
    const nremRun = vi.fn(async () => fakeNremResult());
    const remRun = vi.fn(async () => fakeRemResult({ journalMemoryId: 'j1' }));
    const log = vi.fn();

    const result = await maybeDream({
      store: fakeStore(),
      // Score 30 sits in the NREM band (20 < 30 < 50); journal is 8h stale.
      computePressure: () => pressure(30, 'nrem', 8),
      maxNremStarvationHours: 6,
      nremFactory: () => ({ run: nremRun }),
      remFactory: () => ({ run: remRun }),
      log,
    });

    expect(result.phase).toBe('full');
    expect(nremRun).toHaveBeenCalledTimes(1);
    expect(remRun).toHaveBeenCalledTimes(1);
    expect(result.remResult?.journalMemoryId).toBe('j1');
    expect(log.mock.calls.some((c) => c[0].includes('starvation escalation'))).toBe(true);
  });

  it('escalates to a full cycle when pressure is BELOW nremThreshold but the journal is past the starvation ceiling', async () => {
    // Regression for the 2026-07-07→08 35h starvation: after a dream discharges
    // pressure below the NREM threshold (score < 20), the only live pressure
    // term is hoursSinceLastDream at ~0.3/hr, so the score sits under 20 for
    // days. The old escalation was nested past the low-pressure early return and
    // gated on phase==='nrem', so it was unreachable from the sub-threshold
    // regime — the brain simply never dreamed again. The valve must fire from
    // below the threshold, not only from the 20-50 dead band.
    const nremRun = vi.fn(async () => fakeNremResult());
    const remRun = vi.fn(async () => fakeRemResult({ journalMemoryId: 'j-starve' }));
    const log = vi.fn();

    const result = await maybeDream({
      store: fakeStore(),
      // Score 15 is BELOW nremThreshold(20); journal is 40h stale.
      computePressure: () => pressure(15, 'sleep', 40),
      maxNremStarvationHours: 6,
      nremFactory: () => ({ run: nremRun }),
      remFactory: () => ({ run: remRun }),
      log,
    });

    expect(result.phase).toBe('full');
    expect(nremRun).toHaveBeenCalledTimes(1);
    expect(remRun).toHaveBeenCalledTimes(1);
    expect(result.remResult?.journalMemoryId).toBe('j-starve');
    expect(log.mock.calls.some((c) => c[0].includes('starvation escalation'))).toBe(true);
  });

  it('does NOT escalate a sub-threshold pressure when the ceiling is disabled (default 0)', async () => {
    const nremRun = vi.fn();
    const remRun = vi.fn();
    const log = vi.fn();

    const result = await maybeDream({
      store: fakeStore(),
      computePressure: () => pressure(15, 'sleep', 100), // very stale, but ceiling off
      nremFactory: () => ({ run: nremRun }),
      remFactory: () => ({ run: remRun }),
      log,
    });

    expect(result.phase).toBe('awake');
    expect(nremRun).not.toHaveBeenCalled();
    expect(remRun).not.toHaveBeenCalled();
  });

  it('does NOT escalate when the journal is fresher than the starvation ceiling', async () => {
    const nremRun = vi.fn(async () => fakeNremResult());
    const remRun = vi.fn();

    const result = await maybeDream({
      store: fakeStore(),
      computePressure: () => pressure(30, 'nrem', 2), // only 2h stale
      maxNremStarvationHours: 6,
      nremFactory: () => ({ run: nremRun }),
      remFactory: () => ({ run: remRun }),
      log: () => {},
    });

    expect(result.phase).toBe('nrem');
    expect(remRun).not.toHaveBeenCalled();
  });

  it('does NOT escalate when starvation ceiling is disabled (default 0), even with a stale journal', async () => {
    const nremRun = vi.fn(async () => fakeNremResult());
    const remRun = vi.fn();

    const result = await maybeDream({
      store: fakeStore(),
      computePressure: () => pressure(30, 'nrem', 100), // very stale, but ceiling off
      nremFactory: () => ({ run: nremRun }),
      remFactory: () => ({ run: remRun }),
      log: () => {},
    });

    expect(result.phase).toBe('nrem');
    expect(remRun).not.toHaveBeenCalled();
  });

  it('runs REM when score crosses remThreshold but nremThreshold is lifted above it', async () => {
    // Without re-ordering thresholds there's no way to force REM — NREM
    // wins ties by design. We raise nremThreshold so only REM crosses.
    const nremRun = vi.fn();
    const remRun = vi.fn(async () => fakeRemResult({ duration: 99 }));

    const result = await maybeDream({
      store: fakeStore(),
      computePressure: () => pressure(60, 'full'),
      nremThreshold: 100, // unreachable
      remThreshold: 50,
      nremFactory: () => ({ run: nremRun }),
      remFactory: () => ({ run: remRun }),
      log: () => {},
    });

    expect(result.phase).toBe('rem');
    expect(result.remResult?.duration).toBe(99);
    expect(result.nremResult).toBeUndefined();
    expect(nremRun).not.toHaveBeenCalled();
    expect(remRun).toHaveBeenCalledTimes(1);
  });

  it('when NremPhase.run throws, returns phase=nrem with error and does not re-throw', async () => {
    const nremRun = vi.fn(async () => {
      throw new Error('nrem blew up');
    });
    const log = vi.fn();

    const result = await maybeDream({
      store: fakeStore(),
      computePressure: () => pressure(30, 'nrem'),
      nremFactory: () => ({ run: nremRun }),
      log,
    });

    expect(result.phase).toBe('nrem');
    expect(result.error).toBe('nrem blew up');
    expect(result.nremResult).toBeUndefined();
    expect(nremRun).toHaveBeenCalledTimes(1);
    // Structured log line for the failure path.
    expect(log.mock.calls.some((c) => c[0].includes('[dream] nrem run threw'))).toBe(true);
  });

  it('logs journal narrative telemetry on the rem path — model-written', async () => {
    const remRun = vi.fn(async () =>
      fakeRemResult({ journalNarrative: { mode: 'model-written', chars: 342 } }),
    );
    const log = vi.fn();

    await maybeDream({
      store: fakeStore(),
      computePressure: () => pressure(60, 'full'),
      nremThreshold: 100, // unreachable — force pure REM
      remThreshold: 50,
      nremFactory: () => ({ run: vi.fn() }),
      remFactory: () => ({ run: remRun }),
      log,
    });

    expect(
      log.mock.calls.some((c) => c[0] === '[dream] journal narrative: model-written (342 chars)'),
    ).toBe(true);
  });

  it('logs journal narrative telemetry on the rem path — fallback with reason', async () => {
    const remRun = vi.fn(async () =>
      fakeRemResult({ journalNarrative: { mode: 'fallback', reason: 'generator returned null' } }),
    );
    const log = vi.fn();

    await maybeDream({
      store: fakeStore(),
      computePressure: () => pressure(60, 'full'),
      nremThreshold: 100,
      remThreshold: 50,
      nremFactory: () => ({ run: vi.fn() }),
      remFactory: () => ({ run: remRun }),
      log,
    });

    expect(
      log.mock.calls.some(
        (c) => c[0] === '[dream] journal narrative: fallback (generator returned null)',
      ),
    ).toBe(true);
  });

  it('logs journal narrative telemetry on the full-cycle path', async () => {
    const nremRun = vi.fn(async () => fakeNremResult());
    const remRun = vi.fn(async () =>
      fakeRemResult({ journalNarrative: { mode: 'fallback', reason: 'no generator' } }),
    );
    const log = vi.fn();

    const result = await maybeDream({
      store: fakeStore(),
      computePressure: () => pressure(70, 'full'),
      nremThreshold: 20,
      remThreshold: 50,
      nremFactory: () => ({ run: nremRun }),
      remFactory: () => ({ run: remRun }),
      log,
    });

    expect(result.phase).toBe('full');
    expect(
      log.mock.calls.some((c) => c[0] === '[dream] journal narrative: fallback (no generator)'),
    ).toBe(true);
  });

  it('when both thresholds are crossed, runs a full NREM->REM cycle', async () => {
    // Regression: this previously asserted NREM-only ('NREM wins') — which WAS
    // the deadlock. At production thresholds (nrem 20 < rem 50) REM never ran,
    // so the dream-journal that discharges sleep pressure was never written and
    // the daemon hot-looped NREM forever. Both phases must now run: NREM cleans,
    // REM integrates and journals. See dream-integration.test.ts for the
    // end-to-end convergence proof.
    const nremRun = vi.fn(async () => fakeNremResult());
    const remRun = vi.fn(async () => ({
      duration: 1,
      seeds: [],
      hindsightCandidates: [],
      tensions: [],
      journalMemoryId: 'journal-1',
      errors: [],
    }));

    const result = await maybeDream({
      store: fakeStore(),
      computePressure: () => pressure(70, 'full'),
      nremThreshold: 20,
      remThreshold: 50,
      nremFactory: () => ({ run: nremRun }),
      remFactory: () => ({ run: remRun }),
      log: () => {},
    });

    expect(result.phase).toBe('full');
    expect(nremRun).toHaveBeenCalledTimes(1);
    expect(remRun).toHaveBeenCalledTimes(1);
    expect(result.nremResult).toBeDefined();
    expect(result.remResult?.journalMemoryId).toBe('journal-1');
  });

  it('when computePressure throws, returns phase=awake with error and stable pressure shape', async () => {
    const log = vi.fn();
    const result = await maybeDream({
      store: fakeStore(),
      computePressure: () => {
        throw new Error('db locked');
      },
      log,
    });

    expect(result.phase).toBe('awake');
    expect(result.error).toBe('pressure: db locked');
    // Shape is still a valid SleepPressure so callers can log it.
    expect(result.pressure.score).toBe(0);
    expect(result.pressure.recommendation).toBe('sleep');
    expect(log.mock.calls.some((c) => c[0].includes('[dream] pressure compute failed'))).toBe(true);
  });

  it('when an NREM factory throws, returns phase=nrem with error and does not invoke run', async () => {
    const nremRun = vi.fn();
    const result = await maybeDream({
      store: fakeStore(),
      computePressure: () => pressure(25, 'nrem'),
      nremFactory: () => {
        throw new Error('factory bad');
      },
      log: () => {},
    });

    expect(result.phase).toBe('nrem');
    expect(result.error).toBe('factory: factory bad');
    expect(nremRun).not.toHaveBeenCalled();
  });

  it('when a REM factory throws, returns phase=rem with error', async () => {
    const result = await maybeDream({
      store: fakeStore(),
      computePressure: () => pressure(60, 'full'),
      nremThreshold: 100,
      remThreshold: 50,
      remFactory: () => {
        throw new Error('rem factory bad');
      },
      log: () => {},
    });

    expect(result.phase).toBe('rem');
    expect(result.error).toBe('factory: rem factory bad');
  });

  it('uses custom thresholds when provided', async () => {
    const nremRun = vi.fn(async () => fakeNremResult());
    const result = await maybeDream({
      store: fakeStore(),
      computePressure: () => pressure(3),
      nremThreshold: 2,
      remThreshold: 10,
      nremFactory: () => ({ run: nremRun }),
      log: () => {},
    });
    expect(result.phase).toBe('nrem');
    expect(nremRun).toHaveBeenCalledTimes(1);
  });

  // --- Refractory guard (min-inter-dream-interval) ---

  it('holds awake within the refractory window even at high pressure, invoking neither factory', async () => {
    const nremRun = vi.fn();
    const remRun = vi.fn();
    const log = vi.fn();
    const now = 1_000_000;

    const result = await maybeDream({
      store: fakeStore(),
      computePressure: () => pressure(70, 'full'),
      nremFactory: () => ({ run: nremRun }),
      remFactory: () => ({ run: remRun }),
      minDreamIntervalMs: 600_000,
      lastDreamAt: now - 1000, // last dream 1s ago, well inside the window
      now,
      log,
    });

    expect(result.phase).toBe('awake');
    expect(result.pressure.score).toBe(70);
    expect(result.error).toBeUndefined();
    expect(nremRun).not.toHaveBeenCalled();
    expect(remRun).not.toHaveBeenCalled();
    // No wake line — only the refractory-hold debug line.
    expect(log.mock.calls.some((c) => c[0].includes('[dream] refractory hold'))).toBe(true);
    expect(log.mock.calls.some((c) => c[0].includes('[dream] wake'))).toBe(false);
  });

  it('runs a full cycle when the last dream is older than the refractory interval', async () => {
    const nremRun = vi.fn(async () => fakeNremResult());
    const remRun = vi.fn(async () => fakeRemResult({ journalMemoryId: 'j-2' }));
    const now = 1_000_000;

    const result = await maybeDream({
      store: fakeStore(),
      computePressure: () => pressure(70, 'full'),
      nremThreshold: 20,
      remThreshold: 50,
      nremFactory: () => ({ run: nremRun }),
      remFactory: () => ({ run: remRun }),
      minDreamIntervalMs: 600_000,
      lastDreamAt: now - 700_000, // older than the interval — guard is clear
      now,
      log: () => {},
    });

    expect(result.phase).toBe('full');
    expect(nremRun).toHaveBeenCalledTimes(1);
    expect(remRun).toHaveBeenCalledTimes(1);
    expect(result.remResult?.journalMemoryId).toBe('j-2');
  });

  it('with minDreamIntervalMs=0 (default) applies no refractory even with a recent lastDreamAt', async () => {
    const nremRun = vi.fn(async () => fakeNremResult());
    const now = 1_000_000;

    const result = await maybeDream({
      store: fakeStore(),
      computePressure: () => pressure(25, 'nrem'),
      nremFactory: () => ({ run: nremRun }),
      minDreamIntervalMs: 0,
      lastDreamAt: now - 1, // recent, but guard is disabled
      now,
      log: () => {},
    });

    expect(result.phase).toBe('nrem');
    expect(nremRun).toHaveBeenCalledTimes(1);
  });

  it('gates NREM-band chatter: mid-band pressure within the window stays awake', async () => {
    // Pressure between nremThreshold(20) and remThreshold(50) selects NREM,
    // which never journals and so never discharges pressure. Without the
    // refractory it would re-fire every tick. The guard holds it awake.
    const nremRun = vi.fn();
    const now = 1_000_000;

    const result = await maybeDream({
      store: fakeStore(),
      computePressure: () => pressure(25, 'nrem'),
      nremFactory: () => ({ run: nremRun }),
      minDreamIntervalMs: 600_000,
      lastDreamAt: now - 30_000, // one tick ago
      now,
      log: () => {},
    });

    expect(result.phase).toBe('awake');
    expect(nremRun).not.toHaveBeenCalled();
  });
});

describe('summarizeDreamResult', () => {
  it('summarizes an awake result with pressure and recommendation', () => {
    const r: DreamResult = { phase: 'awake', pressure: pressure(3.14) };
    expect(summarizeDreamResult(r)).toBe('awake (pressure 3.1 / sleep)');
  });

  it('summarizes a successful NREM result', () => {
    const r: DreamResult = {
      phase: 'nrem',
      pressure: pressure(25, 'nrem'),
      nremResult: fakeNremResult({ edgesPruned: 4, nodesRescaled: 3, clustersFound: 2, duration: 120 }),
    };
    expect(summarizeDreamResult(r)).toBe('nrem: 4 edges pruned, 3 nodes rescaled, 2 clusters, 120ms');
  });

  it('summarizes a successful REM result', () => {
    const r: DreamResult = {
      phase: 'rem',
      pressure: pressure(60, 'full'),
      remResult: fakeRemResult({ duration: 500 }),
    };
    expect(summarizeDreamResult(r)).toBe('rem: 0 seeds, 0 tensions, 500ms');
  });

  it('summarizes an error result regardless of phase', () => {
    const r: DreamResult = {
      phase: 'nrem',
      pressure: pressure(30, 'nrem'),
      error: 'boom',
    };
    expect(summarizeDreamResult(r)).toBe('dream nrem failed: boom (pressure 30.0)');
  });

  it('falls back to phase-only string when nothing else to say', () => {
    const r: DreamResult = { phase: 'nrem', pressure: pressure(30) };
    expect(summarizeDreamResult(r)).toBe('dream nrem');
  });
});
