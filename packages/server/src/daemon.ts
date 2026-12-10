/**
 * @forgeframe/server — Daemon Lifecycle
 *
 * Manages a persistent HTTP server for the swarm viewer and REST API.
 * PID tracked at ~/.forgeframe/daemon.pid, port at ~/.forgeframe/daemon.port.
 */

import { readFileSync, writeFileSync, unlinkSync, existsSync } from 'fs';
import { resolve } from 'path';
import { homedir } from 'os';
import { MemoryStore, OllamaEmbedder, maybeDream, summarizeDreamResult } from '@forgeframe/memory';
import { loadConfig } from './config.js';
import { createDreamGeneratorFromEnv, OllamaDreamGenerator } from './dream-generator.js';
import { ServerEvents } from './events.js';
import { startHttpServer } from './http.js';
import { startOrchestrator } from './orchestrator.js';
import { createMcpDeps, createMcpSessionFactory } from './server.js';
import { loadMcpTokens } from './token.js';

const FORGEFRAME_DIR = resolve(homedir(), '.forgeframe');

export function pidPath(dir = FORGEFRAME_DIR) { return resolve(dir, 'daemon.pid'); }
export function portPath(dir = FORGEFRAME_DIR) { return resolve(dir, 'daemon.port'); }

const PID_PATH = pidPath();
const PORT_PATH = portPath();

export interface DaemonOptions {
  port: number;
  hostname: string;
}

export interface DaemonStatus {
  running: boolean;
  pid?: number;
  port?: number;
}

export function isDaemonRunning(dir?: string): DaemonStatus {
  const pid_file = dir ? pidPath(dir) : PID_PATH;
  const port_file = dir ? portPath(dir) : PORT_PATH;

  if (!existsSync(pid_file)) return { running: false };

  let pid: number;
  try {
    pid = parseInt(readFileSync(pid_file, 'utf-8').trim(), 10);
  } catch {
    return { running: false };
  }

  if (isNaN(pid)) return { running: false };

  try {
    process.kill(pid, 0);
  } catch {
    // Process not running — clean up stale files
    try { unlinkSync(pid_file); } catch {}
    try { unlinkSync(port_file); } catch {}
    return { running: false };
  }

  let port: number | undefined;
  try {
    port = parseInt(readFileSync(port_file, 'utf-8').trim(), 10);
    if (isNaN(port)) port = undefined;
  } catch {}

  return { running: true, pid, port };
}

export function stopDaemon(dir?: string): boolean {
  const status = isDaemonRunning(dir);
  if (!status.running || !status.pid) return false;

  try {
    process.kill(status.pid, 'SIGTERM');
  } catch {
    return false;
  }

  const pid_file = dir ? pidPath(dir) : PID_PATH;
  const port_file = dir ? portPath(dir) : PORT_PATH;
  try { unlinkSync(pid_file); } catch {}
  try { unlinkSync(port_file); } catch {}

  return true;
}

export async function serveDaemon(opts: DaemonOptions): Promise<void> {
  // Name the process so it's identifiable in `ps` / Activity Monitor as the
  // ForgeFrame brain daemon on its port — not an anonymous `node cli.js`.
  process.title = `forgeframe-daemon:${opts.port}`;
  const config = loadConfig();
  const store = new MemoryStore({ dbPath: config.dbPath, autoLinkOnCreate: true });
  const events = new ServerEvents();

  // Local Ollama dream generator. Constructed BEFORE the HTTP server so the
  // dream-control routes (POST /api/dream/trigger, consolidation endpoints)
  // have a mind available — otherwise a manual "dream now" runs template-only
  // and consolidation returns 503. The sovereignty guard inside
  // OllamaDreamGenerator throws if OLLAMA_BASE_URL points anywhere but
  // loopback. FORGEFRAME_DREAM_MODEL=off|none|empty yields null = template-only.
  // generate() is fail-safe: any Ollama failure returns null and the dream
  // falls back to templates, so the daemon never crashes on model unavailability.
  const dreamGenerator = createDreamGeneratorFromEnv();
  if (dreamGenerator instanceof OllamaDreamGenerator) {
    process.stderr.write(`[dream] generator: local Ollama model=${dreamGenerator.model}\n`);
  } else {
    process.stderr.write('[dream] generator: template-only (no LLM)\n');
  }

  // MCP over Streamable HTTP on this same daemon (:port/mcp) — one resident
  // brain for all bodies. Shares the daemon's store/events; every MCP session
  // gets the full tool surface via the same builder the stdio server uses.
  const mcpDeps = createMcpDeps({ config, store, events });

  const server = startHttpServer({
    store,
    events,
    port: opts.port,
    hostname: opts.hostname,
    generator: dreamGenerator ?? undefined,
    mcp: {
      buildServer: createMcpSessionFactory(mcpDeps),
      loadTokens: loadMcpTokens,
    },
  });

  // Wait for server to bind before writing PID/port
  await new Promise<void>((resolve, reject) => {
    server.on('listening', resolve);
    server.on('error', reject);
  });

  writeFileSync(PID_PATH, String(process.pid), 'utf-8');
  writeFileSync(PORT_PATH, String(opts.port), 'utf-8');

  // Phase 2 Task 2.1 — start orchestrator heartbeat. 5s tick per the
  // Vision master index decision (calmer than 1s, less Feed Tab chatter).
  // Overridable via FORGEFRAME_ORCHESTRATOR_INTERVAL_MS.
  const intervalMs = Number(process.env.FORGEFRAME_ORCHESTRATOR_INTERVAL_MS) || 5000;

  // Phase 2 Task 2.2 — dream-tick callback. Every `dreamTickEvery` heartbeats
  // the orchestrator invokes this, which reads sleep pressure and, if it
  // crosses the NREM or REM threshold, runs the corresponding phase. All
  // errors are swallowed into the DreamResult and surfaced as a structured
  // 'dream:schedule:result' event — the orchestrator's tick loop must not
  // be torn down by a bad dream cycle.
  //
  // Two-way door: remove the three onDreamTick / dreamTickEvery lines and
  // the daemon reverts to Task 2.1 behavior exactly.
  // (dreamGenerator is constructed above, before the HTTP server.)

  // Refractory guard against dream chatter. NREM sits between the NREM and REM
  // thresholds and never journals, so it never discharges pressure — without a
  // floor it re-fires every ~30s tick. We hold lastDreamAt in-process (this
  // closure is long-lived) and refuse to re-dream inside the interval.
  // Two-way door: FORGEFRAME_MIN_DREAM_INTERVAL_MS=0 disables the guard.
  const minDreamIntervalMs = process.env.FORGEFRAME_MIN_DREAM_INTERVAL_MS
    ? Number(process.env.FORGEFRAME_MIN_DREAM_INTERVAL_MS)
    : 600_000; // 10 min default
  process.stderr.write(
    `[dream] min-inter-dream-interval ${minDreamIntervalMs}ms${minDreamIntervalMs > 0 ? '' : ' (disabled)'}\n`,
  );

  // Starvation ceiling: force a full cycle if pressure has sat in the NREM-only
  // dead band with no journal for this many hours. Prevents the 2026-07-02→04
  // 64h dream-starvation. Two-way door: FORGEFRAME_MAX_NREM_STARVATION_HOURS=0
  // disables it. Default 6h.
  const maxNremStarvationHours = process.env.FORGEFRAME_MAX_NREM_STARVATION_HOURS
    ? Number(process.env.FORGEFRAME_MAX_NREM_STARVATION_HOURS)
    : 6;
  process.stderr.write(
    `[dream] max-nrem-starvation ${maxNremStarvationHours}h${maxNremStarvationHours > 0 ? '' : ' (disabled)'}\n`,
  );
  let lastDreamAt = 0;

  // --- The creature sleeps when the founder does -----------------------------
  // Dreams summon a multi-GB model; they must never compete with the human for
  // the machine. Gate: human idle >= N minutes AND on AC power. Probes are
  // best-effort — if BOTH probes fail we allow the dream (dreaming is the
  // feature; the gate is a courtesy) but log the blindness once.
  // Two-way doors: FORGEFRAME_DREAM_IDLE_MIN=0 disables the idle gate,
  // FORGEFRAME_DREAM_REQUIRE_AC=0 disables the power gate.
  const dreamIdleMin = process.env.FORGEFRAME_DREAM_IDLE_MIN
    ? Number(process.env.FORGEFRAME_DREAM_IDLE_MIN)
    : 30;
  const dreamRequireAC = process.env.FORGEFRAME_DREAM_REQUIRE_AC !== '0';
  process.stderr.write(
    `[dream] gate: idle>=${dreamIdleMin}m${dreamIdleMin > 0 ? '' : ' (disabled)'}, ` +
      `AC ${dreamRequireAC ? 'required' : 'not required'}\n`,
  );
  const { execSync } = await import('node:child_process');
  const humanIdleMinutes = (): number | null => {
    try {
      const out = execSync('ioreg -c IOHIDSystem | grep HIDIdleTime | head -1', {
        encoding: 'utf8', timeout: 5000,
      });
      const m = out.match(/HIDIdleTime"\s*=\s*(\d+)/);
      return m ? Number(m[1]) / 1e9 / 60 : null;
    } catch { return null; }
  };
  const onACPower = (): boolean | null => {
    try {
      return execSync('pmset -g batt', { encoding: 'utf8', timeout: 5000 })
        .includes("'AC Power'");
    } catch { return null; }
  };
  let lastGateState = '';
  const dreamGateOpen = (): boolean => {
    if (dreamIdleMin <= 0 && !dreamRequireAC) return true;
    const idle = dreamIdleMin > 0 ? humanIdleMinutes() : null;
    const ac = dreamRequireAC ? onACPower() : null;
    if (idle === null && ac === null && (dreamIdleMin > 0 || dreamRequireAC)) {
      if (lastGateState !== 'blind') {
        lastGateState = 'blind';
        process.stderr.write('[dream] gate probes failed — allowing dreams blind\n');
      }
      return true;
    }
    const idleOk = dreamIdleMin <= 0 || (idle !== null && idle >= dreamIdleMin);
    const acOk = !dreamRequireAC || ac === true;
    const state = idleOk && acOk ? 'open'
      : `deferred (idle=${idle === null ? '?' : idle.toFixed(1)}m, ac=${ac})`;
    if (state !== lastGateState) {
      lastGateState = state;
      process.stderr.write(`[dream] gate ${state}\n`);
    }
    return idleOk && acOk;
  };

  // --- RAM guardian ----------------------------------------------------------
  // Standing founder rule (2026-07-30): "I never want my RAM to spike over 80%
  // due to a model being live while I'm working." The dream gate stops OUR
  // model use while the human is active; this guard stops EVERYONE ELSE'S.
  // While the human is active (same idle threshold as the gate), any resident
  // Ollama model >= ramGuardMinModelGB is evicted the moment RAM crosses
  // ramGuardPct. Per-model 10-minute cooldown so a deliberately-running model
  // isn't fought every 30 seconds; kill switch FORGEFRAME_RAM_GUARD_PCT=0.
  const ramGuardPct = process.env.FORGEFRAME_RAM_GUARD_PCT
    ? Number(process.env.FORGEFRAME_RAM_GUARD_PCT)
    : 80;
  const ramGuardMinModelGB = process.env.FORGEFRAME_RAM_GUARD_MODEL_GB
    ? Number(process.env.FORGEFRAME_RAM_GUARD_MODEL_GB)
    : 8;
  process.stderr.write(
    `[guard] ram: evict models>=${ramGuardMinModelGB}GB when used>${ramGuardPct}% and founder active` +
      `${ramGuardPct > 0 ? '' : ' (disabled)'}\n`,
  );
  const ramUsedPct = (): number | null => {
    try {
      const total = Number(execSync('sysctl -n hw.memsize', { encoding: 'utf8', timeout: 5000 }).trim());
      const vm = execSync('vm_stat', { encoding: 'utf8', timeout: 5000 });
      const page = Number(vm.match(/page size of (\d+) bytes/)?.[1] ?? 16384);
      const g = (name: string): number =>
        Number(vm.match(new RegExp(`${name}:\\s+(\\d+)`))?.[1] ?? 0) * page;
      // Activity Monitor's formula: anonymous - purgeable + wired + compressed.
      const used = Math.max(0,
        g('Anonymous pages') - g('Pages purgeable') +
        g('Pages wired down') + g('Pages occupied by compressor'));
      return total > 0 ? (used / total) * 100 : null;
    } catch { return null; }
  };
  const lastEvictAt = new Map<string, number>();
  // Consent flow (founder, 2026-07-30: "or at least a pop up asking me if I'd
  // like to allow this resident while I'm on"): detection stays here, but the
  // pane (CreatureVitals) gets first say. We write ask.json; the app shows the
  // dialog and writes answer.json; we consume it. An unanswered ask falls back
  // to the standing 80% law after the grace period — consent is offered, the
  // ceiling is guaranteed.
  const os = await import('node:os');
  const fs = await import('node:fs');
  const path = await import('node:path');
  const guardDir = path.join(os.homedir(), '.creature', 'guard');
  const askFile = path.join(guardDir, 'ask.json');
  const answerFile = path.join(guardDir, 'answer.json');
  const allowFile = path.join(guardDir, 'allow.json');
  const resultFile = path.join(guardDir, 'result.json');
  const guardGraceMs = process.env.FORGEFRAME_RAM_GUARD_GRACE_MS
    ? Number(process.env.FORGEFRAME_RAM_GUARD_GRACE_MS)
    : 120_000;
  const guardAllowMs = 3_600_000; // "Allow" buys the model one hour
  const readJson = (f: string): Record<string, unknown> | null => {
    try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; }
  };
  const residentGb = async (name: string): Promise<number | null> => {
    try {
      const r = await fetch('http://127.0.0.1:11434/api/ps');
      if (!r.ok) return null;
      const d = (await r.json()) as { models?: Array<{ name?: string; size?: number }> };
      const hit = (d.models ?? []).find((m) => m.name === name);
      return hit ? (hit.size ?? 0) / 1e9 : 0;
    } catch { return null; }
  };
  // "Command accepted" is not "memory freed": ollama honours keep_alive:0 but
  // cannot release weights while a request is still generating. So verify, and
  // report what actually happened — the founder watched a 26GB model stay put
  // while the log claimed success (2026-07-30).
  const evictModel = async (name: string, gb: number, pct: number, why: string): Promise<void> => {
    lastEvictAt.set(name, Date.now());
    const before = (await residentGb(name)) ?? gb;
    await fetch('http://127.0.0.1:11434/api/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: name, keep_alive: 0 }),
    });
    let freed = false;
    for (let i = 0; i < 6 && !freed; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      freed = (await residentGb(name)) === 0;
    }
    const nowPct = ramUsedPct();
    const result = {
      model: name, freed, gb: Number(before.toFixed(1)),
      pct: nowPct === null ? null : Math.round(nowPct),
      reason: freed ? why : 'a request is still generating — it unloads when that finishes',
      ts: Date.now(),
    };
    try { fs.writeFileSync(resultFile, JSON.stringify(result)); } catch { /* best effort */ }
    process.stderr.write(
      freed
        ? `[guard] freed ${before.toFixed(1)}GB — ${name} unloaded (${why}); RAM now ${result.pct}%\n`
        : `[guard] ${name} still resident after unload request — busy generating; will free when idle (${why})\n`,
    );
  };
  const guardRam = async (): Promise<void> => {
    if (ramGuardPct <= 0) return;
    try { fs.mkdirSync(guardDir, { recursive: true }); } catch { /* exists */ }

    // Allowances: {model: untilMs}. Prune expired.
    const allowances = (readJson(allowFile) ?? {}) as Record<string, number>;
    let allowancesDirty = false;
    for (const [k, until] of Object.entries(allowances)) {
      if (typeof until !== 'number' || until < Date.now()) {
        delete allowances[k]; allowancesDirty = true;
      }
    }

    // Consume the pane's answer first, whatever the current pressure is.
    const answer = readJson(answerFile) as { model?: string; decision?: string } | null;
    if (answer?.model) {
      if (answer.decision === 'allow') {
        allowances[answer.model] = Date.now() + guardAllowMs;
        allowancesDirty = true;
        process.stderr.write(`[guard] founder allowed ${answer.model} for 1h\n`);
      } else if (answer.decision === 'evict') {
        await evictModel(answer.model, 0, ramUsedPct() ?? 0, 'founder said evict');
      }
      try { fs.unlinkSync(answerFile); } catch { /* gone */ }
      try { fs.unlinkSync(askFile); } catch { /* gone */ }
    }
    if (allowancesDirty) {
      try { fs.writeFileSync(allowFile, JSON.stringify(allowances)); } catch { /* best effort */ }
    }

    const idle = humanIdleMinutes();
    // Human away (or probe blind) => models may run; the dream gate's idle
    // threshold is the single definition of "the machine is the creature's".
    if (idle === null || idle >= dreamIdleMin) return;
    const pct = ramUsedPct();
    if (pct === null || pct <= ramGuardPct) {
      // Pressure resolved on its own — withdraw any pending ask.
      try { fs.unlinkSync(askFile); } catch { /* none */ }
      return;
    }
    try {
      const res = await fetch('http://127.0.0.1:11434/api/ps');
      if (!res.ok) return;
      const data = (await res.json()) as { models?: Array<{ name?: string; size?: number }> };
      for (const m of data.models ?? []) {
        const gb = (m.size ?? 0) / 1e9;
        const name = m.name;
        if (!name || gb < ramGuardMinModelGB) continue;
        if ((allowances[name] ?? 0) > Date.now()) continue;      // founder said yes
        if (Date.now() - (lastEvictAt.get(name) ?? 0) < 600_000) continue;
        const ask = readJson(askFile) as { model?: string; ts?: number } | null;
        if (ask?.model === name && typeof ask.ts === 'number') {
          if (Date.now() - ask.ts >= guardGraceMs) {
            await evictModel(name, gb, pct, 'ask unanswered — 80% law');
            try { fs.unlinkSync(askFile); } catch { /* gone */ }
          }
          continue;                                              // grace running
        }
        // New offender: ask the pane, don't act yet. Attribution comes from the
        // maintainer organ (it owns the sensors) so the question can name the
        // WORK, not just the model — "I don't know what project it was related
        // to" was the founder's verdict on the version without this.
        let attribution: unknown = null;
        try {
          const cli = path.join(os.homedir(), 'CREATURE', 'organs', 'maintainer', 'cli.py');
          attribution = JSON.parse(
            execSync(`/usr/bin/python3 ${cli} whocalls`, { encoding: 'utf8', timeout: 15000 }));
        } catch { /* no attribution is survivable; the ask still goes out */ }
        try {
          fs.writeFileSync(askFile, JSON.stringify(
            { model: name, gb: Number(gb.toFixed(1)), pct: Math.round(pct), ts: Date.now(),
              who: attribution }));
          process.stderr.write(`[guard] asking founder about ${name} (${gb.toFixed(1)}GB, RAM ${pct.toFixed(0)}%)\n`);
        } catch { /* fs trouble — next sweep retries */ }
        break;                                                   // one ask at a time
      }
    } catch { /* ollama down = nothing resident = nothing to guard */ }
  };

  // --- Night-shift gate -------------------------------------------------------
  // The RAM guard fights the MODEL; this fights the CAUSE. Heavy local batch
  // work (the pueue "off-hours" group: archive resume, consolidation) must only
  // run when the machine is the creature's — founder idle AND on AC. Otherwise
  // evicting a model is whack-a-mole: the producer reloads it in seconds.
  //
  // Graduated, because killing work is not free:
  //   on battery      -> pause the group AND kill what is running (a 29GB model
  //                      doing inference took the founder's laptop to 14% with
  //                      nine minutes left, 2026-07-30)
  //   active, on AC    -> pause the group; leave the in-flight task alone (the
  //                      consent card owns that decision)
  //   idle + AC        -> let it run
  // Two-way door: FORGEFRAME_OFFHOURS_GATE=0 disables it entirely.
  const offhoursGateOn = process.env.FORGEFRAME_OFFHOURS_GATE !== '0';
  const pueueBin = '/opt/homebrew/bin/pueue';
  const offhoursGroup = process.env.FORGEFRAME_OFFHOURS_GROUP ?? 'off-hours';
  let lastGateAction = '';
  process.stderr.write(
    `[nightshift] gate ${offhoursGateOn ? 'on' : 'off'}: "${offhoursGroup}" runs only when idle>=${dreamIdleMin}m and on AC\n`,
  );
  const gateNightShift = (): void => {
    if (!offhoursGateOn) return;
    const idle = humanIdleMinutes();
    const ac = onACPower();
    if (idle === null && ac === null) return;              // blind: leave it be
    const onBattery = ac === false;
    const mayRun = !onBattery && idle !== null && idle >= dreamIdleMin;
    try {
      const raw = execSync(`${pueueBin} status --json`, { encoding: 'utf8', timeout: 8000 });
      const st = JSON.parse(raw) as {
        groups?: Record<string, { status?: string }>;
        tasks?: Record<string, { group?: string; status?: unknown }>;
      };
      const groupStatus = st.groups?.[offhoursGroup]?.status;
      if (groupStatus === undefined) return;               // group not present
      const paused = String(groupStatus).toLowerCase().includes('paus');
      if (mayRun && paused) {
        execSync(`${pueueBin} start -g ${offhoursGroup}`, { timeout: 8000 });
        if (lastGateAction !== 'opened') {
          lastGateAction = 'opened';
          process.stderr.write('[nightshift] machine is idle and plugged in — night work resumed\n');
        }
        return;
      }
      if (!mayRun) {
        if (!paused) execSync(`${pueueBin} pause -g ${offhoursGroup}`, { timeout: 8000 });
        if (onBattery) {
          // Kill only what is actually running in this group; these jobs are
          // written to resume.
          const running = Object.entries(st.tasks ?? {})
            .filter(([, t]) => t.group === offhoursGroup
              && JSON.stringify(t.status ?? '').includes('Running'))
            .map(([id]) => id);
          for (const id of running) {
            try { execSync(`${pueueBin} kill ${id}`, { timeout: 8000 }); } catch { /* gone */ }
          }
          const action = `closed-battery:${running.length}`;
          if (lastGateAction !== action) {
            lastGateAction = action;
            process.stderr.write(
              `[nightshift] on battery — night work paused${running.length ? `, killed ${running.length} running task(s) (they resume later)` : ''}\n`,
            );
          }
        } else if (lastGateAction !== 'closed-active') {
          lastGateAction = 'closed-active';
          process.stderr.write('[nightshift] founder is active — night work paused (in-flight left alone)\n');
        }
      }
    } catch { /* pueue absent or busy — retry next tick */ }
  };

  let dreamInFlight = false;  // a full cycle (~60s+) outlives the 30s tick; never overlap
  // Seed no-repeat window: memory ids seeded in the last N cycles are off the
  // table for the next dream, so consecutive dreams draw from fresh regions
  // (2026-08-21: identical journal twice in an hour off the same hot cluster).
  // In-process like lastDreamAt; resets on restart, which is fine.
  const seedNoRepeatCycles = process.env.FORGEFRAME_SEED_NOREPEAT_CYCLES
    ? Number(process.env.FORGEFRAME_SEED_NOREPEAT_CYCLES)
    : 6;
  const seedHistory: Set<string>[] = [];
  const onDreamTick = async () => {
    if (dreamInFlight) return;
    dreamInFlight = true;
    try {
      gateNightShift();
      await guardRam();
      if (!dreamGateOpen()) return;
      const recentSeedIds = new Set(seedHistory.flatMap((s) => [...s]));
      const result = await maybeDream({
        store,
        generator: dreamGenerator,
        minDreamIntervalMs,
        lastDreamAt,
        maxNremStarvationHours,
        recentSeedIds,
      });
      if (result.remResult?.seeds.length) {
        seedHistory.push(
          new Set(result.remResult.seeds.flatMap((s) => s.memories.map((m) => m.id))),
        );
        while (seedHistory.length > seedNoRepeatCycles) seedHistory.shift();
      }
      if (result.phase !== 'awake') {
        // stamp even on partial error — REM usually journaled anyway, and an
        // unstamped error cycle is how the double-fire chained (2026-08-03)
        lastDreamAt = Date.now();
      }
      const summary = summarizeDreamResult(result);
      if (result.phase !== 'awake' || result.error) {
        process.stderr.write(`[dream] ${summary}\n`);
      }
      // Emit a compact schedule-result event for Feed Tab. Also emit the
      // phase-specific complete event on success so existing subscribers
      // that already listen for NremResult/RemResult shapes keep working.
      events.emit('dream:schedule:result', {
        phase: result.phase,
        pressureScore: result.pressure.score,
        summary,
        error: result.error,
      });
      // On success emit the phase-specific complete event(s). A 'full' cycle
      // carries both an NremResult and a RemResult, so both fire — existing
      // subscribers that listen for either shape keep working unchanged.
      if (!result.error) {
        if (result.nremResult) events.emit('dream:nrem:complete', result.nremResult);
        if (result.remResult) events.emit('dream:rem:complete', result.remResult);
      }
    } catch (err) {
      // maybeDream is defensive and shouldn't throw, but belt-and-suspenders.
      const message = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[dream] maybeDream threw: ${message}\n`);
    } finally {
      dreamInFlight = false;
    }
  };

  const stopOrchestrator = startOrchestrator({
    intervalMs,
    emit: (kind, payload) => events.emit(kind as any, payload),
    onDreamTick,
    dreamTickEvery: 6, // every ~30s at the 5s tick interval
  });
  process.stderr.write(`[orchestrator] heartbeat every ${intervalMs}ms, dream every 6 ticks\n`);

  // WAL health: the default auto-checkpoint gets blocked by the daemon's
  // long-lived read cursors, so the WAL grows unbounded — the fragile state that
  // silently corrupted the brain on 2026-07-09. A periodic TRUNCATE checkpoint
  // keeps it bounded. TRUNCATE is safe on the live connection; failures are
  // swallowed (a busy checkpoint just retries next tick). Two-way door:
  // FORGEFRAME_WAL_CHECKPOINT_MS=0 disables it.
  const walCheckpointMs = process.env.FORGEFRAME_WAL_CHECKPOINT_MS
    ? Number(process.env.FORGEFRAME_WAL_CHECKPOINT_MS)
    : 120_000; // 2 min
  let walTimer: ReturnType<typeof setInterval> | null = null;
  if (walCheckpointMs > 0) {
    walTimer = setInterval(() => {
      try {
        const r = store.walCheckpoint();
        if (r.log > 256) {
          process.stderr.write(`[wal] checkpoint: ${r.checkpointed}/${r.log} pages, busy=${r.busy}\n`);
        }
      } catch { /* busy/locked — retry next tick */ }
    }, walCheckpointMs);
    if (typeof walTimer.unref === 'function') walTimer.unref();
    process.stderr.write(`[wal] periodic checkpoint every ${walCheckpointMs}ms\n`);
  }

  // --- W5: self-dispatch seed (Hermes-α minimal) -----------------------------
  // Every tick, run at most ONE task from ~/.creature/dispatch/queue through the
  // shared agent loop (agent-loop.ts — same implementation as POST /api/agent).
  // Trust gates: AUTO runs immediately; ASK waits for a <stem>.approve file
  // (written by POST /api/dispatch/:stem/approve or by hand). Hourly cap +
  // kill-switch. The dispatcher NEVER bypasses organ-level human gates (email
  // send etc. keep their own approval seams). Two-way door: FORGEFRAME_DISPATCH=0
  // (or delete the queue dir) and the daemon reverts to pure heartbeat.
  const dispatchTickMs = process.env.FORGEFRAME_DISPATCH_TICK_MS
    ? Number(process.env.FORGEFRAME_DISPATCH_TICK_MS)
    : 30_000;
  const dispatchMaxPerHour = Number(process.env.FORGEFRAME_DISPATCH_MAX_PER_HOUR) || 6;
  const dispatchDir = resolve(homedir(), '.creature', 'dispatch');
  const dispatchRuns: number[] = []; // timestamps of runs, pruned to 1h
  const dispatchNotified = new Set<string>(); // ASK tasks we've already surfaced
  let dispatchInFlight = false;
  let dispatchTimer: ReturnType<typeof setInterval> | null = null;

  const dispatchTick = async () => {
    if (process.env.FORGEFRAME_DISPATCH === '0' || dispatchInFlight) return;
    const { readdir, readFile, writeFile, mkdir, rename, unlink } = await import('fs/promises');
    const { existsSync } = await import('fs');
    const qdir = resolve(dispatchDir, 'queue');
    let files: string[];
    try { files = (await readdir(qdir)).filter((f) => f.endsWith('.json')).sort(); }
    catch { return; } // no queue dir = nothing to do
    if (!files.length) return;

    // hourly cap
    const cutoff = Date.now() - 3_600_000;
    while (dispatchRuns.length && dispatchRuns[0] < cutoff) dispatchRuns.shift();
    if (dispatchRuns.length >= dispatchMaxPerHour) return;

    for (const f of files) {
      const stem = f.replace(/\.json$/, '');
      let item: any;
      try { item = JSON.parse(await readFile(resolve(qdir, f), 'utf-8')); } catch { continue; }
      if (item?.trust !== 'AUTO' && !existsSync(resolve(qdir, `${stem}.approve`))) {
        if (!dispatchNotified.has(stem)) {
          dispatchNotified.add(stem);
          events.emit('dispatch:waiting' as any, { stem, task: String(item?.task || '').slice(0, 120) });
          process.stderr.write(`[dispatch] ${stem} waiting for approval (ASK trust)\n`);
        }
        continue;
      }
      // claim it: move to running/ so a crash never re-runs it blind
      dispatchInFlight = true;
      dispatchRuns.push(Date.now());
      const rdir = resolve(dispatchDir, 'running');
      const ddir = resolve(dispatchDir, 'done');
      try {
        await mkdir(rdir, { recursive: true });
        await mkdir(ddir, { recursive: true });
        await rename(resolve(qdir, f), resolve(rdir, f));
        try { await unlink(resolve(qdir, `${stem}.approve`)); } catch { /* AUTO has none */ }
        events.emit('dispatch:start' as any, { stem, task: String(item.task).slice(0, 120) });
        process.stderr.write(`[dispatch] running ${stem}: ${String(item.task).slice(0, 80)}\n`);
        const { runAgentTask } = await import('./agent-loop.js');
        const result = await runAgentTask({
          store, generator: dreamGenerator, message: String(item.task),
          maxSteps: 6, sourceTag: 'source:dispatch',
        });
        await writeFile(resolve(ddir, f), JSON.stringify({
          ...item, finished: Date.now(),
          reply: result.reply, steps: result.steps, error: result.error,
        }, null, 2), 'utf-8');
        await unlink(resolve(rdir, f));
        events.emit('dispatch:done' as any, { stem, reply: (result.reply || result.error || '').slice(0, 200) });
        process.stderr.write(`[dispatch] done ${stem}\n`);
      } catch (err) {
        process.stderr.write(`[dispatch] ${stem} failed: ${err instanceof Error ? err.message : err}\n`);
      } finally {
        dispatchInFlight = false;
      }
      break; // one task per tick
    }
  };
  if (process.env.FORGEFRAME_DISPATCH !== '0') {
    dispatchTimer = setInterval(() => { dispatchTick().catch(() => {}); }, dispatchTickMs);
    if (typeof dispatchTimer.unref === 'function') dispatchTimer.unref();
    process.stderr.write(`[dispatch] self-dispatch tick every ${dispatchTickMs}ms, cap ${dispatchMaxPerHour}/h\n`);
  }

  process.stderr.write(`ForgeFrame daemon running (pid ${process.pid}, port ${opts.port})\n`);

  function shutdown() {
    stopOrchestrator();
    if (walTimer) clearInterval(walTimer);
    if (dispatchTimer) clearInterval(dispatchTimer);
    try { store.walCheckpoint(); } catch {} // final checkpoint so the WAL never outlives a clean stop
    try { unlinkSync(PID_PATH); } catch {}
    try { unlinkSync(PORT_PATH); } catch {}
    store.close();
    process.exit(0);
  }

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('SIGHUP', shutdown);
  process.on('SIGPIPE', () => {});

  // Block until signal
  await new Promise(() => {});
}
