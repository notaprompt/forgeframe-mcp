/**
 * @forgeframe/memory — Dream Curriculum (sleep-time compute)
 *
 * Consolidation that trains the dreamer: gathers the day's episode material
 * (conversation/feedback memories, recent contradiction resolutions) and emits
 * up to 3 training pairs — "in situation X, the better response was Y" —
 * where the better response QUOTES real memory content. No invention: a day
 * that yields nothing quotable emits zero pairs, and that is a valid day.
 *
 * Pairs append to ~/.creature/voice/curriculum.jsonl for the nightly voice
 * LoRA to ingest LATER, opt-in, via prep.py. This module never touches
 * training itself. Local file + local generator only — nothing crosses the seam.
 */

import { appendFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { MemoryStore } from './store.js';
import type { Memory } from './types.js';
import type { Generator } from './generator.js';

export interface CurriculumPair {
  situation: string;
  better_response: string;
  source_ids: string[];
  emitted_at: string;
}

export interface CurriculumOptions {
  /** Reference time (ms epoch). Defaults to Date.now(). */
  now?: number;
  /** Episode lookback window. Default 24h. */
  windowMs?: number;
  /** Max pairs per emission. Default 3. */
  maxPairs?: number;
  /** JSONL destination. Default ~/.creature/voice/curriculum.jsonl. */
  outPath?: string;
  /** false = dry run: build pairs, never touch the filesystem. Default true. */
  write?: boolean;
  /** Optional local generator to polish the situation line. Template fallback. */
  generator?: Generator | null;
}

export interface CurriculumResult {
  pairs: CurriculumPair[];
  /** Episode memories + resolutions examined before selection. */
  considered: number;
  written: boolean;
  outPath: string;
  errors: string[];
}

const DAY_MS = 24 * 60 * 60 * 1000;
const EPISODE_TAGS = ['conversation', 'feedback'] as const;
const SKIP_TAGS = ['dream-journal', 'me:state'];
/** Below this (normalized) length there is nothing quotable. */
const MIN_QUOTABLE_CHARS = 60;
/** Quotes are trimmed to this length at a word boundary. */
const MAX_RESPONSE_CHARS = 600;
const MAX_SITUATION_CHARS = 300;

/** Whitespace-collapse used for all quoting; exported so tests can verify fidelity. */
export function normalizeQuote(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** Trim a normalized quote to MAX_RESPONSE_CHARS at a word boundary — stays a prefix, so still a substring of the source. */
function trimQuote(text: string, max = MAX_RESPONSE_CHARS): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const lastSpace = cut.lastIndexOf(' ');
  return (lastSpace > max * 0.5 ? cut.slice(0, lastSpace) : cut).trim();
}

interface Candidate {
  situation: string;
  response: string;
  /** Memory whose content the response quotes — used for dedup. */
  quotedId: string;
  sourceIds: string[];
  salience: number;
}

/** Salience: length (capped, 0..1) + strength (0..1). */
function salience(m: Memory): number {
  return Math.min(normalizeQuote(m.content).length, 2000) / 2000 + m.strength;
}

/**
 * Split an episode into (situation = first sentence, response = the rest)
 * when the content genuinely has both. Both halves are quotes of the source.
 * Returns null when the content doesn't split cleanly.
 */
function splitEpisode(normalized: string): { situation: string; response: string } | null {
  const re = /[.!?](\s+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(normalized)) !== null) {
    const boundary = match.index + 1;
    const rest = normalized.slice(boundary + match[1].length);
    if (boundary >= 40 && rest.length >= MIN_QUOTABLE_CHARS) {
      return {
        situation: trimQuote(normalized.slice(0, boundary), MAX_SITUATION_CHARS),
        response: rest,
      };
    }
    if (boundary >= 40) return null; // long-enough opener but a stub remainder
  }
  return null;
}

/** Template situation from real metadata only — used when the content doesn't split. */
function templateSituation(m: Memory): string {
  const day = new Date(m.createdAt).toISOString().slice(0, 10);
  const kind = m.tags.includes('feedback') ? 'feedback' : 'conversation';
  const topics = m.tags
    .filter((t) => !(EPISODE_TAGS as readonly string[]).includes(t) && !t.startsWith('session:') && !t.startsWith('source:'))
    .slice(0, 3);
  const topicPart = topics.length ? ` about ${topics.join(', ')}` : '';
  return `A ${kind} episode from ${day}${topicPart}. What was the better response?`;
}

function gatherEpisodes(store: MemoryStore, cutoff: number): Memory[] {
  const byId = new Map<string, Memory>();
  for (const tag of EPISODE_TAGS) {
    for (const m of store.listByTag(tag, 200)) {
      if (m.createdAt < cutoff) continue;
      if (m.supersededBy) continue; // corrected memories are not "better responses"
      if (m.tags.some((t) => SKIP_TAGS.includes(t))) continue;
      if (normalizeQuote(m.content).length < MIN_QUOTABLE_CHARS) continue;
      byId.set(m.id, m);
    }
  }
  return [...byId.values()];
}

function episodeCandidate(m: Memory): Candidate {
  const normalized = normalizeQuote(m.content);
  const split = splitEpisode(normalized);
  return {
    situation: split ? split.situation : templateSituation(m),
    response: trimQuote(split ? split.response : normalized),
    quotedId: m.id,
    sourceIds: [m.id],
    salience: salience(m),
  };
}

/**
 * Recent contradiction resolutions: the loser's claim is the situation, the
 * winner's content is the better response. keep-both resolutions carry no
 * "better" signal and are skipped. Resolutions outrank plain episodes.
 */
function resolutionCandidates(store: MemoryStore, cutoff: number): Candidate[] {
  const out: Candidate[] = [];
  for (const p of store.listContradictionProposals('resolved')) {
    if (!p.resolvedAt || p.resolvedAt < cutoff) continue;
    if (!p.resolution || p.resolution === 'keep-both') continue;

    const a = store.get(p.memoryAId);
    const b = store.get(p.memoryBId);
    let winner: Memory | null = null;
    let loser: Memory | null = null;
    if (p.resolution === 'supersede-a-with-b') { winner = b; loser = a; }
    else if (p.resolution === 'supersede-b-with-a') { winner = a; loser = b; }
    else if (p.resolution === 'merge') { winner = a?.supersededBy ? store.get(a.supersededBy) : null; loser = a; }
    if (!winner || !loser) continue;

    const winnerText = normalizeQuote(winner.content);
    if (winnerText.length < MIN_QUOTABLE_CHARS) continue;

    const loserExcerpt = trimQuote(normalizeQuote(loser.content), 160);
    out.push({
      situation: trimQuote(`An earlier memory held: "${loserExcerpt}" — it was contradicted and resolved.`, MAX_SITUATION_CHARS),
      response: trimQuote(winnerText),
      quotedId: winner.id,
      sourceIds: [loser.id, winner.id],
      salience: salience(winner) + 0.5,
    });
  }
  return out;
}

/** Optional polish: ONE plain sentence, local generator only, template fallback. Never touches the response quote. */
async function polishSituation(generator: Generator, situation: string): Promise<string> {
  try {
    const raw = await generator.generate(
      'Rewrite this situation as ONE plain sentence framing a prompt. ' +
      'Use only facts present in the text — no invention, no preamble.\n\n' + situation,
    );
    const polished = normalizeQuote(raw ?? '');
    if (polished.length >= 20 && polished.length <= MAX_SITUATION_CHARS) return polished;
  } catch { /* polish is optional — template stands */ }
  return situation;
}

/**
 * Gather the day's episodes, extract up to maxPairs training pairs whose
 * better_response quotes real memory content, and append them as JSONL.
 * Read-only against the store; never auto-ingests into training.
 */
export async function emitCurriculum(
  store: MemoryStore,
  opts: CurriculumOptions = {},
): Promise<CurriculumResult> {
  const now = opts.now ?? Date.now();
  const cutoff = now - (opts.windowMs ?? DAY_MS);
  const maxPairs = opts.maxPairs ?? 3;
  const outPath = opts.outPath ?? join(homedir(), '.creature', 'voice', 'curriculum.jsonl');
  const errors: string[] = [];

  const episodes = gatherEpisodes(store, cutoff);
  let resolutions: Candidate[] = [];
  try {
    resolutions = resolutionCandidates(store, cutoff);
  } catch (e) {
    errors.push(`resolutions: ${(e as Error).message}`);
  }

  const candidates = [...resolutions, ...episodes.map(episodeCandidate)]
    .sort((x, y) => y.salience - x.salience);

  const emittedAt = new Date(now).toISOString();
  const pairs: CurriculumPair[] = [];
  const quoted = new Set<string>();
  for (const c of candidates) {
    if (pairs.length >= maxPairs) break;
    if (quoted.has(c.quotedId)) continue;
    quoted.add(c.quotedId);
    const situation = opts.generator ? await polishSituation(opts.generator, c.situation) : c.situation;
    pairs.push({
      situation,
      better_response: c.response,
      source_ids: c.sourceIds,
      emitted_at: emittedAt,
    });
  }

  let written = false;
  if (pairs.length > 0 && opts.write !== false) {
    try {
      mkdirSync(dirname(outPath), { recursive: true });
      appendFileSync(outPath, pairs.map((p) => JSON.stringify(p) + '\n').join(''), 'utf8');
      written = true;
    } catch (e) {
      errors.push(`write: ${(e as Error).message}`);
    }
  }

  return {
    pairs,
    considered: episodes.length + resolutions.length,
    written,
    outPath,
    errors,
  };
}
