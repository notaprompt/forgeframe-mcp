/**
 * @forgeframe/server — the typed situation header.
 *
 * Identity lives in the weights; SITUATION lives here. One authoritative
 * computed block goes at the top of every reasoning call, and every field
 * either carries provenance ("(34s ago)", "(contact 2026-08-06T12:01)") or
 * reads "unknown" — the model quotes it or says unknown, never invents state.
 *
 * No polling, no timers: computed at call time from files the daemons already
 * write, behind a 30s in-process cache so a chatty loop costs one probe per
 * window. Every read fails to "unknown" independently — a missing organ file
 * must never take the header (or the agent loop) down with it.
 */

import { resolve } from 'path';
import { homedir } from 'os';
import { loadHeaderLine } from './load-ledger.js';
import type { MemoryStore } from '@forgeframe/memory';

/** The present, classified: a small closed enum computed from gap + local hour
 *  + chronicle recency. Pure heuristics — no model, no polling — so the
 *  situation can key what the mind recalls without another inference call. */
export type Scenario =
  | 'deep-work'         // short gap, recent contact, daytime — he's here, mid-build
  | 'late-session'      // local 23:00-05:00 and engaged — the night shift
  | 'just-returned'     // 3h-48h since contact — he just walked back in
  | 'long-away-return'  // > 48h since contact — reorient before anything else
  | 'quiet-day'         // daytime, 3h+ silent, chronicle quiet — nobody's around
  | 'steady';           // fallback — nothing distinctive about the moment

export interface StateFields {
  gap: string;
  scenario: Scenario;
  maintainer: string;
  dreamsToday: string;
  chronicle: string;
  ollama: string;
}

export interface StateHeader {
  header: string;
  fields: StateFields;
  computedAt: string;
}

export interface StateHeaderOptions {
  /** Override ~/.creature (tests). */
  creatureDir?: string;
  /** Override the Ollama base URL (tests). */
  ollamaUrl?: string;
  /** Cache TTL in ms; 0 forces recompute (default 30_000). */
  ttlMs?: number;
}

let cache: { at: number; value: StateHeader } | null = null;

/** Drop the cached header (tests). */
export function resetStateHeaderCache(): void { cache = null; }

/** Compact duration: 34s, 6m, 6h11m, 3d2h. */
function fmtDur(ms: number): string {
  const s = Math.floor(Math.max(0, ms) / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h` + (m % 60 ? `${m % 60}m` : '');
  const d = Math.floor(h / 24);
  return `${d}d` + (h % 24 ? `${h % 24}h` : '');
}

/** Local time to the minute — the timezone the keeper actually lives in.
 *  Was UTC until 2026-08-10, when the creature itself caught the ambiguity over
 *  iMessage: the header said "02:38" while his clock said 23:14, so it inferred
 *  a wrong gap from a stamp that never said which zone it meant. A timestamp a
 *  human reads must be local AND self-describing. */
function isoMinute(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** The keeper's timezone abbreviation (EDT/PST/…) so no stamp is ambiguous. */
function tzName(): string {
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZoneName: 'short' }).formatToParts(new Date());
    return parts.find((x) => x.type === 'timeZoneName')?.value ?? 'local';
  } catch {
    return 'local';
  }
}

async function readJson(path: string): Promise<any> {
  const { readFile } = await import('fs/promises');
  return JSON.parse(await readFile(path, 'utf-8'));
}

/** Gap since keeper contact, from ~/.creature/last-contact.json (ts in ms).
 *  Returns the rendered field plus the raw gap for scenario classification. */
async function readGap(dir: string, now: number): Promise<{ text: string; gapMs: number | null }> {
  try {
    const ts = Number((await readJson(resolve(dir, 'last-contact.json'))).ts);
    if (!Number.isFinite(ts) || ts <= 0) return { text: 'unknown', gapMs: null };
    return { text: `${fmtDur(now - ts)} (contact ${isoMinute(ts)})`, gapMs: now - ts };
  } catch { return { text: 'unknown', gapMs: null }; }
}

const MIN = 60_000;
const HOUR = 3_600_000;

export interface ScenarioInputs {
  /** ms since last keeper contact; null when unknown. */
  gapMs: number | null;
  /** Local hour 0-23 at compute time. */
  hour: number;
  /** ms since last chronicle deposit; null when unknown. */
  chronicleAgeMs: number | null;
}

/** Classify the present. Pure — exported so tests can pin every branch
 *  without controlling the wall clock. Precedence on overlap:
 *  long-away-return > quiet-day > just-returned > late-session > deep-work,
 *  i.e. the longer the silence, the more it dominates the reading. */
export function classifyScenario({ gapMs, hour, chronicleAgeMs }: ScenarioInputs): Scenario {
  const late = hour >= 23 || hour < 5;
  const daytime = hour >= 8 && hour < 20;
  const chronicleQuiet = chronicleAgeMs === null || chronicleAgeMs > 3 * HOUR;
  if (gapMs === null) return 'steady';
  if (gapMs > 48 * HOUR) return 'long-away-return';
  if (gapMs >= 3 * HOUR) {
    // Away 3h+: a quiet daytime box means nobody's around; an active
    // chronicle means work is landing, so read it as a return instead.
    if (daytime && chronicleQuiet) return 'quiet-day';
    return 'just-returned';
  }
  if (late) return 'late-session';
  if (daytime && gapMs <= 45 * MIN) return 'deep-work';
  return 'steady';
}

/** Maintainer summary counts, with the snapshot's own age as provenance —
 *  a stale snapshot must never read as a current all-clear. */
async function readMaintainer(dir: string, now: number): Promise<string> {
  try {
    const s = await readJson(resolve(dir, 'maintainer', 'state.json'));
    const critical = Number(s?.summary?.critical);
    const warn = Number(s?.summary?.warn);
    if (!Number.isFinite(critical) || !Number.isFinite(warn)) return 'unknown';
    const tickMs = s.ts ? new Date(s.ts).getTime() : NaN;
    const age = Number.isFinite(tickMs) ? `${fmtDur(now - tickMs)} ago` : 'age unknown';
    return `${critical} critical, ${warn} warn (${age})`;
  } catch { return 'unknown'; }
}

/** Count of dream-journal memories created since local midnight. */
function readDreamsToday(store: Pick<MemoryStore, 'listByTag'>, now: number): string {
  try {
    const midnight = new Date(now);
    midnight.setHours(0, 0, 0, 0);
    const n = store.listByTag('dream-journal', 500)
      .filter((m) => m.createdAt >= midnight.getTime()).length;
    return `${n} (since local midnight)`;
  } catch { return 'unknown'; }
}

/** Timestamp of the last chronicle deposit. Reads only the file tail so the
 *  growing journal never makes the header expensive; the journal's ts is
 *  seconds (float) — normalize before rendering. */
async function readChronicle(
  dir: string, now: number,
): Promise<{ text: string; ageMs: number | null }> {
  const unknown = { text: 'unknown', ageMs: null };
  try {
    const { open } = await import('fs/promises');
    const fh = await open(resolve(dir, 'chronicle', 'journal.jsonl'), 'r');
    try {
      const size = (await fh.stat()).size;
      const len = Math.min(size, 65536);
      if (len === 0) return unknown;
      const buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, size - len);
      const lines = buf.toString('utf-8').split('\n').map((l) => l.trim()).filter(Boolean);
      if (!lines.length) return unknown;
      const ts = JSON.parse(lines[lines.length - 1]).ts;
      const ms = typeof ts === 'number' ? (ts < 1e12 ? ts * 1000 : ts) : new Date(ts).getTime();
      if (!Number.isFinite(ms) || ms <= 0) return unknown;
      return { text: `last deposit ${fmtDur(now - ms)} ago (${isoMinute(ms)})`, ageMs: now - ms };
    } finally { await fh.close(); }
  } catch { return unknown; }
}

/** Live Ollama probe, 300ms hard timeout. Probed at compute time — the block's
 *  own "computed" stamp is this field's provenance. */
async function probeOllama(baseUrl: string): Promise<string> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 300);
  try {
    const res = await fetch(`${baseUrl}/api/version`, { signal: ctrl.signal });
    return res.ok ? 'up (probed at compute)' : `unreachable (HTTP ${res.status} at compute)`;
  } catch {
    return 'unreachable (probed at compute)';
  } finally { clearTimeout(timer); }
}

export async function composeStateHeader(
  store: Pick<MemoryStore, 'listByTag'>,
  opts: StateHeaderOptions = {},
): Promise<StateHeader> {
  const ttl = opts.ttlMs ?? 30_000;
  const now = Date.now();
  if (cache && now - cache.at < ttl) return cache.value;

  const dir = opts.creatureDir ?? resolve(homedir(), '.creature');
  const ollamaUrl = opts.ollamaUrl ?? 'http://localhost:11434';

  const [gap, maintainer, chronicle, ollama] = await Promise.all([
    readGap(dir, now),
    readMaintainer(dir, now),
    readChronicle(dir, now),
    probeOllama(ollamaUrl),
  ]);
  const fields: StateFields = {
    gap: gap.text, maintainer, chronicle: chronicle.text, ollama,
    scenario: classifyScenario({
      gapMs: gap.gapMs,
      hour: new Date(now).getHours(),
      chronicleAgeMs: chronicle.ageMs,
    }),
    dreamsToday: readDreamsToday(store, now),
  };

  const computedAt = new Date(now).toISOString();
  const header = [
    `== STATE (computed ${isoMinute(now)} ${tzName()} — all times below are LOCAL) ==`,
    `gap: ${fields.gap}`,
    `scenario: ${fields.scenario} (from gap+hour)`,
    await loadHeaderLine(),
    `maintainer: ${fields.maintainer}`,
    `dreams today: ${fields.dreamsToday}`,
    `chronicle: ${fields.chronicle}`,
    `ollama: ${fields.ollama}`,
  ].join('\n');

  const value: StateHeader = { header, fields, computedAt };
  cache = { at: now, value };
  return value;
}
