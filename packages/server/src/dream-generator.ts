/**
 * @forgeframe/server — Ollama Dream Generator
 *
 * A local-only LLM generator wired into the daemon's dream cycle. Implements
 * the @forgeframe/memory `Generator` interface so it can be threaded into
 * `maybeDream({ generator })`, giving REM journal narration and NREM valence
 * backfill a real mind instead of falling back to templates.
 *
 * Constitutional guarantees:
 *   - SOVEREIGNTY: the dream may ONLY talk to a loopback/local Ollama. The
 *     constructor parses the base URL and THROWS if the host is anything but
 *     localhost / 127.0.0.1 / ::1. Cognitive consolidation must never leave
 *     the machine — that is the entire point of dreaming locally.
 *   - FAIL-SAFE: `generate()` returns `null` on ANY error (Ollama down, model
 *     missing, timeout, bad JSON). It never throws. The dream cycle treats a
 *     null return as "use the template" — so an unavailable model degrades to
 *     today's behavior instead of taking down the daemon.
 *
 * Reuses the /api/generate HTTP pattern from ollama-organ.ts and the
 * fail-silent posture from OllamaGenerator (packages/memory).
 */

import type { Generator } from '@forgeframe/memory';

const DEFAULT_BASE_URL = 'http://127.0.0.1:11434';
const DEFAULT_MODEL = 'qwen3:8b';
const DEFAULT_TEMPERATURE = 0.3;
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_INPUT_CHARS = 16_000;

export interface OllamaDreamGeneratorOptions {
  /** Ollama base URL. Defaults to env OLLAMA_BASE_URL, then http://127.0.0.1:11434. */
  baseUrl?: string;
  /** Model tag. Defaults to env FORGEFRAME_DREAM_MODEL, then qwen3:8b. */
  model?: string;
  /** Sampling temperature. Low by default — dreams recombine, they don't hallucinate wildly. */
  temperature?: number;
  /** Request timeout in ms. */
  timeoutMs?: number;
  /**
   * Ollama keep_alive for the dream model. "2m" survives a REM pair (journal
   * + self-model a minute apart) then evicts — a blink, not a comfortable
   * sunset. A 20GB dream model parked for the default 5m+ is how the founder's
   * machine kept redlining. Env: FORGEFRAME_DREAM_KEEP_ALIVE.
   */
  keepAlive?: string;
}

/**
 * Return true iff `hostname` is a loopback address the dream is allowed to
 * reach. Accepts localhost, the 127.0.0.0/8 range, and IPv6 ::1 (bracketed or
 * bare, as URL.hostname may or may not include brackets).
 */
export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (h === 'localhost') return true;
  if (h === '::1' || h === '[::1]') return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  return false;
}

/**
 * Strip <think>...</think> reasoning blocks that some models emit even with
 * think:false, plus any dangling/unclosed opener. Returns the trimmed remainder.
 */
export function stripThinkBlocks(text: string): string {
  return text
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<think>[\s\S]*$/i, '')
    .trim();
}

export class OllamaDreamGenerator implements Generator {
  private readonly _url: string;
  private readonly _model: string;
  private readonly _temperature: number;
  private readonly _timeoutMs: number;
  private readonly _keepAlive: string;

  constructor(opts: OllamaDreamGeneratorOptions = {}) {
    const rawUrl = opts.baseUrl ?? process.env.OLLAMA_BASE_URL ?? DEFAULT_BASE_URL;

    // SOVEREIGNTY GUARD — parse and reject any non-loopback host at construction
    // time. A bad URL string is also rejected (fail closed, not open).
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error(
        `OllamaDreamGenerator: invalid OLLAMA_BASE_URL "${rawUrl}" — refusing to construct.`,
      );
    }
    if (!isLoopbackHost(parsed.hostname)) {
      throw new Error(
        `OllamaDreamGenerator: refusing non-local Ollama host "${parsed.hostname}". ` +
          `Cognitive consolidation is local-only (loopback: localhost / 127.0.0.1 / ::1).`,
      );
    }

    this._url = rawUrl.replace(/\/$/, '');
    this._model = opts.model ?? process.env.FORGEFRAME_DREAM_MODEL ?? DEFAULT_MODEL;
    this._temperature = opts.temperature ?? DEFAULT_TEMPERATURE;
    this._timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this._keepAlive = opts.keepAlive ?? process.env.FORGEFRAME_DREAM_KEEP_ALIVE ?? '2m';
  }

  /** The model tag this generator will invoke. Handy for startup logging. */
  get model(): string {
    return this._model;
  }

  /**
   * Generate text from the local Ollama. Fail-safe: returns null on ANY
   * failure so the dream cycle can fall back to templates. Never throws.
   */
  async generate(prompt: string): Promise<string | null> {
    const input = prompt.length > MAX_INPUT_CHARS ? prompt.slice(0, MAX_INPUT_CHARS) : prompt;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this._timeoutMs);

    try {
      const res = await fetch(`${this._url}/api/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          model: this._model,
          prompt: input,
          stream: false,
          think: false,
          keep_alive: this._keepAlive,
          options: { temperature: this._temperature },
        }),
      });

      if (!res.ok) return null;

      const data = (await res.json()) as { response?: string };
      if (typeof data.response !== 'string') return null;

      const cleaned = stripThinkBlocks(data.response);
      return cleaned || null;
    } catch {
      // Ollama down, model missing, timeout/abort, bad JSON — all degrade to null.
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * Construct the dream generator from environment, honoring the enable switch.
 *
 * Two-way door: if FORGEFRAME_DREAM_MODEL is explicitly set to `off`, `none`,
 * or empty/whitespace, this returns `null` — which maybeDream treats as
 * template-only dreaming (today's behavior). Any other value (or unset) builds
 * a real OllamaDreamGenerator on the default/overridden model.
 *
 * The sovereignty guard still applies: a remote OLLAMA_BASE_URL will throw
 * here. That is deliberate — we do NOT silently downgrade a misconfigured
 * remote URL to template mode; a leak attempt is a hard error.
 */
export function createDreamGeneratorFromEnv(): Generator | null {
  const raw = process.env.FORGEFRAME_DREAM_MODEL;
  const trimmed = raw?.trim();
  if (trimmed !== undefined && (trimmed === '' || trimmed.toLowerCase() === 'off' || trimmed.toLowerCase() === 'none')) {
    return null;
  }
  // trimmed is either undefined (use default model) or a real tag.
  return new OllamaDreamGenerator({ model: trimmed || undefined });
}
