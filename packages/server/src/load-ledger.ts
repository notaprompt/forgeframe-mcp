/**
 * load-ledger — one board for every heavy tenant on the box.
 *
 * Born 2026-08-07 after a night when three tenants fought blind over one
 * unified-memory pool: an mlx training run OOM'd twice against Ollama
 * residents that kept re-summoning, while a swarm of claude processes and
 * the dream generator each assumed they had the machine to themselves.
 * Nothing could see the whole board; now something can.
 *
 * Same discipline as state-header: computed at call time from what daemons
 * already write, per-field fail-to-unknown, provenance everywhere, a short
 * cache, no polling loops. Conflicts are rule-based and honest — the ledger
 * NAMES the collision and suggests the question to ask the founder; it never
 * kills anything itself.
 */

import { execFile } from 'child_process';
import { readFile, stat } from 'fs/promises';
import { homedir } from 'os';
import { join } from 'path';

export interface LoadTenant {
  name: string;
  kind: 'model' | 'training' | 'agent-fleet' | 'sensor' | 'lease';
  detail: string;
  gb?: number;
  asOf: string;
}

export interface LoadConflict {
  kind: string;
  detail: string;
  ask: string; // the question the founder should be asked, phrased for the mouth
}

export interface LoadLedger {
  tenants: LoadTenant[];
  conflicts: LoadConflict[];
  freePct: number | null;
  computedAt: string;
}

const CACHE_TTL_MS = 20_000;
let cached: { at: number; ledger: LoadLedger } | null = null;

function sh(cmd: string, args: string[], timeoutMs = 900): Promise<string> {
  return new Promise((resolve) => {
    const p = execFile(cmd, args, { timeout: timeoutMs }, (err, stdout) => {
      resolve(err ? '' : stdout);
    });
    p.on('error', () => resolve(''));
  });
}

async function ollamaResidents(): Promise<LoadTenant[]> {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 700);
    const res = await fetch('http://localhost:11434/api/ps', { signal: ctrl.signal });
    clearTimeout(t);
    if (!res.ok) return [];
    const data = (await res.json()) as { models?: Array<{ name: string; size?: number }> };
    const now = new Date().toISOString();
    return (data.models ?? []).map((m) => ({
      name: m.name,
      kind: 'model' as const,
      detail: 'resident on GPU',
      gb: m.size ? Math.round((m.size / 2 ** 30) * 10) / 10 : undefined,
      asOf: now,
    }));
  } catch {
    return [];
  }
}

async function trainingTenant(): Promise<LoadTenant | null> {
  try {
    const p = join(homedir(), '.creature', 'voice', 'chain-status');
    const [txt, st] = await Promise.all([readFile(p, 'utf-8'), stat(p)]);
    const status = txt.trim();
    // terminal states are history, not load
    if (/ALL-OK|FAILED/.test(status)) return null;
    return {
      name: 'voice-train',
      kind: 'training',
      detail: status,
      gb: 7, // reduced-profile working set, measured 2026-08-06
      asOf: st.mtime.toISOString(),
    };
  } catch {
    return null;
  }
}

async function procCount(pattern: string): Promise<number> {
  const out = await sh('pgrep', ['-f', pattern]);
  return out.split('\n').filter(Boolean).length;
}

async function keeperLeases(): Promise<LoadTenant[]> {
  try {
    const p = join(homedir(), '.creature', 'keeper', 'leases.json');
    const [txt, st] = await Promise.all([readFile(p, 'utf-8'), stat(p)]);
    const data = JSON.parse(txt) as { leases?: Array<{ id?: string; need_id?: string }> };
    return (data.leases ?? []).map((l) => ({
      name: l.id ?? l.need_id ?? 'lease',
      kind: 'lease' as const,
      detail: 'keeper lease held',
      asOf: st.mtime.toISOString(),
    }));
  } catch {
    return [];
  }
}

async function freeMemPct(): Promise<number | null> {
  const out = await sh('memory_pressure', ['-Q'], 1200);
  const m = out.match(/free percentage:\s*(\d+)/);
  return m ? Number(m[1]) : null;
}

function findConflicts(tenants: LoadTenant[], freePct: number | null): LoadConflict[] {
  const conflicts: LoadConflict[] = [];
  const training = tenants.find((t) => t.kind === 'training');
  const residentGb = tenants
    .filter((t) => t.kind === 'model')
    .reduce((s, t) => s + (t.gb ?? 0), 0);
  const fleet = tenants.find((t) => t.kind === 'agent-fleet');

  if (training && residentGb >= 15) {
    conflicts.push({
      kind: 'gpu-contention',
      detail: `training (${training.detail}) sharing unified memory with ${residentGb}GB of resident models`,
      ask: `training and a ${residentGb}GB model both want the GPU — defer training, or evict the model and take one slow reply?`,
    });
  }
  if (training && freePct !== null && freePct < 15) {
    conflicts.push({
      kind: 'memory-pressure',
      detail: `training active with ${freePct}% system memory free`,
      ask: `memory is at ${100 - freePct}% with training running — pause something?`,
    });
  }
  if (training && fleet && Number(fleet.detail.split(' ')[0]) >= 3) {
    conflicts.push({
      kind: 'swarm-plus-training',
      detail: `${fleet.detail} while training runs`,
      ask: 'a swarm and a training run are sharing the box — sequence them?',
    });
  }
  return conflicts;
}

export async function buildLoadLedger(opts?: { ttlMs?: number }): Promise<LoadLedger> {
  const ttl = opts?.ttlMs ?? CACHE_TTL_MS;
  if (cached && Date.now() - cached.at < ttl) return cached.ledger;

  const now = new Date().toISOString();
  const [models, training, leases, mlxCount, claudeCount, eyesCount, freePct] =
    await Promise.all([
      ollamaResidents(),
      trainingTenant(),
      keeperLeases(),
      procCount('mlx_lm'),
      procCount('claude -p'),
      procCount('screenpipe record'),
      freeMemPct(),
    ]);

  const tenants: LoadTenant[] = [...models, ...leases];
  if (training) tenants.push(training);
  if (mlxCount > 1) {
    tenants.push({
      name: 'mlx-extra',
      kind: 'training',
      detail: `${mlxCount} mlx processes (mutex breach if >1 trainer)`,
      asOf: now,
    });
  }
  if (claudeCount > 0) {
    tenants.push({
      name: 'claude-agents',
      kind: 'agent-fleet',
      detail: `${claudeCount} headless claude process(es)`,
      asOf: now,
    });
  }
  if (eyesCount > 0) {
    tenants.push({ name: 'eyes', kind: 'sensor', detail: 'screenpipe rolling window', asOf: now });
  }

  const ledger: LoadLedger = {
    tenants,
    conflicts: findConflicts(tenants, freePct),
    freePct,
    computedAt: now,
  };
  cached = { at: Date.now(), ledger };
  return ledger;
}

/** One compact line for the STATE header: what the mind should know about its body's load. */
export async function loadHeaderLine(): Promise<string> {
  try {
    const l = await buildLoadLedger();
    const gb = l.tenants.filter((t) => t.kind === 'model').reduce((s, t) => s + (t.gb ?? 0), 0);
    const train = l.tenants.find((t) => t.kind === 'training');
    const parts = [
      train ? `training(${train.detail.split(' ')[0]})` : 'no training',
      `${gb}GB models resident`,
      l.freePct !== null ? `${l.freePct}% mem free` : 'mem unknown',
    ];
    if (l.conflicts.length) parts.push(`${l.conflicts.length} CONFLICT(S)`);
    return `load: ${parts.join(' · ')}`;
  } catch {
    return 'load: unknown';
  }
}
