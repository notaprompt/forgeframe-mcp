/**
 * @forgeframe/server — Sovereign agent loop (ReAct)
 *
 * ONE implementation, two callers: POST /api/agent (interactive Talk view) and
 * the dispatch tick (autonomous queue tasks, W5). Cognition is ALWAYS the
 * loopback-guarded local generator; every observation is local data; saves are
 * local-only. The ONLY cloud egress is the cloud.reason tool, whose payload is
 * structurally limited to the task string the local model wrote — never the
 * scratchpad, memory context, or history.
 *
 * The model emits ONE JSON object per step: {"tool":name,"args":{}} or
 * {"final":answer}. Fail-open: any parse failure becomes a plain reply, never
 * a hang.
 */

import type { MemoryStore } from '@forgeframe/memory';
import { composeStateHeader } from './state-header.js';

export interface AgentGenerator {
  generate(prompt: string): Promise<string | null>;
}

export interface AgentStep { tool: string; args: any; observation: string }

export interface AgentResult {
  reply: string;
  steps: AgentStep[];
  contextUsed: Array<{ id: string; preview: string }>;
  error?: string; // set only on hard generation failure (caller decides HTTP code)
}

export interface RunAgentTaskOptions {
  store: MemoryStore;
  generator: AgentGenerator | null | undefined;
  message: string;
  history?: Array<{ role: string; text: string }>;
  save?: boolean;
  maxSteps?: number;
  /** provenance tag for saves, e.g. 'source:chat' (Talk) or 'source:dispatch' */
  sourceTag?: string;
}

/** Read an organ's queue exactly as GET /api/organs/:name/queue does, in-process. */
async function readOrganQueue(name: string): Promise<any[]> {
  const { readdir, readFile } = await import('fs/promises');
  const { resolve } = await import('path');
  const { homedir } = await import('os');
  const qdir = resolve(homedir(), '.creature', name, 'queue');
  try {
    const files = (await readdir(qdir)).filter((f) => f.endsWith('.json') && !f.includes('.dryrun.'));
    const items: any[] = [];
    for (const f of files.sort()) {
      try { items.push(JSON.parse(await readFile(resolve(qdir, f), 'utf-8'))); } catch { /* skip */ }
    }
    return items;
  } catch { return []; }
}


/**
 * organ.propose — the creature's hands, with Alex as the wrist.
 *
 * Writes an INTENT to ~/.creature/proposals. Executes nothing, ever. Approval is
 * a separate human act (`python3 ~/CREATURE/lib/proposals.py approve <id>`), and
 * there is no path from "pending" to "done" that does not go through Alex.
 *
 * Deliberately NOT auto-executing on a high judgment score: the learned head
 * self-gates OFF at AUC 0.664 against a 0.70 requirement, and eta is unmeasured,
 * so nobody knows whether 0.70 is even attainable. Until that is measured, a
 * confidence number is not a licence to act.
 */
async function organPropose(organ: string, verb: string, stem: string | null,
                            rationale: string): Promise<string> {
  const { spawn } = await import('child_process');
  const { resolve } = await import('path');
  const { homedir } = await import('os');
  const lib = resolve(homedir(), 'CREATURE', 'lib');
  const code =
    'import json,sys;sys.path.insert(0,' + JSON.stringify(lib) + ');' +
    'import proposals;' +
    'a=json.load(sys.stdin);' +
    'print(json.dumps(proposals.propose(a["organ"],a["verb"],a.get("stem"),a.get("rationale",""))))';
  return await new Promise<string>((res) => {
    let settled = false;
    const done = (s: string) => { if (!settled) { settled = true; res(s); } };
    try {
      const ch = spawn('python3', ['-c', code], { stdio: ['pipe', 'pipe', 'pipe'] });
      const timer = setTimeout(() => { try { ch.kill('SIGKILL'); } catch { /* */ } done('proposal timed out — nothing written.'); }, 15_000);
      let out = '';
      ch.stdout.on('data', (d) => { out += String(d); });
      ch.stderr.on('data', () => { /* verdict rides on stdout */ });
      ch.stdin.on('error', () => { /* EPIPE */ });
      ch.on('error', (e) => { clearTimeout(timer); done(`could not write proposal (${e.message}).`); });
      ch.on('close', () => {
        clearTimeout(timer);
        try {
          const d = JSON.parse(out.trim());
          if (!d.ok) return done(`proposal REFUSED: ${d.error}`);
          done(`proposed ${d.id} — PENDING. Nothing has happened yet; Alex must approve it. ` +
               `Tell him plainly what you proposed and that it is waiting.`);
        } catch { done('proposal layer returned unparseable output — nothing written.'); }
      });
      ch.stdin.write(JSON.stringify({ organ, verb, stem, rationale }));
      ch.stdin.end();
    } catch (e) { done(`proposal spawn failed (${(e as Error).message}).`); }
  });
}

/**
 * judgment.score — ask the kernel whether Alex would endorse a decision.
 *
 * Spawns ~/CREATURE/judgment-kernel/kernel.py score and hands it JSON on stdin,
 * deliberately reusing the REAL gate rather than reimplementing judgment in
 * TypeScript — same choice cloudSensitivityAllows made for the sensitivity
 * classifier.
 *
 * FAIL-CLOSED: any failure (missing interpreter, timeout, bad JSON) returns a
 * refusal string, never a number. A judgment tool that returns 0.5 when it is
 * actually broken is worse than one that returns nothing, because 0.5 reads as
 * "neutral" instead of "unknown".
 *
 * Note the kernel currently SELF-GATES the learned head OFF (AUC 0.664 against a
 * 0.70 requirement), so scores come from the Phase-1 hand-seeded heuristic. That
 * is the correct conservative behaviour and the tool reports it verbatim rather
 * than hiding it — the creature should know when its own judgment is uncalibrated.
 */
async function judgmentScore(features: Record<string, unknown>): Promise<string> {
  const { spawn } = await import('child_process');
  const { existsSync } = await import('fs');
  const { resolve } = await import('path');
  const { homedir } = await import('os');
  const kdir = resolve(homedir(), 'CREATURE', 'judgment-kernel');
  const kernel = resolve(kdir, 'kernel.py');
  if (!existsSync(kernel)) return 'judgment kernel not on disk — cannot score. (fail-closed)';
  return await new Promise<string>((res) => {
    let settled = false;
    const done = (s: string) => { if (!settled) { settled = true; res(s); } };
    try {
      const child = spawn('python3', [kernel, 'score'], { cwd: kdir, stdio: ['pipe', 'pipe', 'pipe'] });
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        done('judgment kernel timed out — no score. (fail-closed)');
      }, 15_000);
      let out = '';
      child.stdout.on('data', (d) => { out += String(d); });
      child.stderr.on('data', () => { /* verdict rides on stdout */ });
      child.stdin.on('error', () => { /* EPIPE; close settles it */ });
      child.on('error', (e) => { clearTimeout(timer); done(`judgment kernel could not run (${e.message}). (fail-closed)`); });
      child.on('close', () => {
        clearTimeout(timer);
        try {
          const d = JSON.parse(out.trim());
          if (d.error) return done(`judgment kernel error: ${d.error}`);
          const ign = (d.ignored || []).length
            ? ` IGNORED (not real features): ${(d.ignored as string[]).join(', ')}.`
            : '';
          const rec = (d.recognized || []).length
            ? (d.recognized as string[]).join(', ')
            : 'none — score is uninformative';
          done(`score ${d.score} (0=Alex rejects, 1=Alex endorses). ${d.gate}. ` +
               `Scored on: ${rec}.${ign}`);
        } catch {
          done('judgment kernel returned unparseable output — no score. (fail-closed)');
        }
      });
      child.stdin.write(JSON.stringify({ features }));
      child.stdin.end();
    } catch (e) {
      done(`judgment kernel spawn failed (${(e as Error).message}). (fail-closed)`);
    }
  });
}

/**
 * organ.run — motor control, deliberately partial.
 *
 * READ-ONLY BY CONSTRUCTION. Every verb below reports; none mutates. This is a
 * narrowing of "run any organ verb", and the narrowing is the point: the organ
 * CLIs also expose approve / reject / send / edit, and handing a model arbitrary
 * verb selection over 12 organs is shell execution wearing a costume. The
 * judgment head currently self-gates OFF (AUC 0.664, unearned) — nothing here has
 * earned the right to send an email or mutate a queue on its own.
 *
 * State-changing verbs belong behind the approve queue, where Alex is the gate.
 * That is a bigger build and a separate decision; do not widen this allowlist to
 * get there faster.
 *
 * Spawn hygiene mirrors runOrganCli in http.ts: no shell, explicit argv, cwd in
 * the organ dir, hard timeout. Verbs come from this table only — never from the
 * model — so argv flag-smuggling is impossible by construction rather than by
 * regex.
 */
const ORGAN_READ_VERBS: Record<string, string[]> = {
  email: ['list', 'status'],
  projects: ['list', 'items'],
  chronicle: ['brief'],
  journal: ['entries'],
};

async function runOrganRead(name: string, verb: string): Promise<string> {
  const allowed = ORGAN_READ_VERBS[name];
  if (!allowed) {
    return `organ "${name}" is not readable this way. Readable: ${Object.keys(ORGAN_READ_VERBS).join(', ')}. ` +
      `Use organs.list to see every organ you have.`;
  }
  if (!allowed.includes(verb)) {
    return `verb "${verb}" not allowed for ${name}. Allowed: ${allowed.join(', ')}. ` +
      `Verbs that change state (approve, send, edit) are not available to you — those need Alex.`;
  }
  const { spawn } = await import('child_process');
  const { existsSync } = await import('fs');
  const { resolve } = await import('path');
  const { homedir } = await import('os');
  const organDir = resolve(homedir(), 'CREATURE', 'organs', name);
  const cli = resolve(organDir, 'cli.py');
  if (!existsSync(cli)) return `organ "${name}" has no cli.py on disk.`;
  const venvPython = resolve(organDir, '.venv', 'bin', 'python');
  const python = existsSync(venvPython) ? venvPython : 'python3';
  return new Promise<string>((res) => {
    const child = spawn(python, [cli, verb], { cwd: organDir, timeout: 60_000 });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += String(d); });
    child.stderr.on('data', (d) => { err += String(d); });
    child.on('close', (code) => {
      const full = out.trim() || err.trim() || `(no output, exit ${code})`;
      // Say so when the output is cut. Silent truncation made it review ~6 of 28
      // queued emails and then report "only one item was open" — confident, and
      // wrong, about a slice it had no way to know was a slice.
      const text = full.length > 1200
        ? full.slice(0, 1200) +
          `\n[TRUNCATED: showing 1200 of ${full.length} chars. You have NOT seen ` +
          `the whole list — do not conclude anything about items you cannot see, ` +
          `and tell Alex the view was partial.]`
        : full;
      res(code === 0 ? text : `${name} ${verb} failed (exit ${code}): ${text}`);
    });
    child.on('error', () => res(`could not run ${name} ${verb}.`));
    child.stdin.end();
  });
}

/**
 * organs.list — proprioception. Reads what CREATURE is actually made of.
 *
 * WHY FROM DISK AND NOT THE REGISTRY: lib/organ.py states the contract outright
 * — "Plain functions, no base class, no manifest, no registration." The Python
 * organs never register anywhere, so registry.list() in organ-tools.ts cannot
 * see them and would report an empty body. The filesystem IS the registry.
 *
 * Before this existed CREATURE had no way to answer "what are you made of" and
 * would confabulate a felt sense instead — asked what new organs it had, it said
 * "the registry feels heavier, denser." That was not introspection, it was the
 * only move available to a model with no sense channel. This is the channel.
 */
async function readOrgans(): Promise<Array<{ name: string; queued: number; lastSeen: number }>> {
  const { readdir, stat } = await import('fs/promises');
  const { resolve } = await import('path');
  const { homedir } = await import('os');
  const organDir = resolve(homedir(), 'CREATURE', 'organs');
  const out: Array<{ name: string; queued: number; lastSeen: number }> = [];
  let names: string[] = [];
  try {
    names = (await readdir(organDir, { withFileTypes: true }))
      .filter((d) => d.isDirectory() && !d.name.startsWith('.') && d.name !== '__pycache__')
      .map((d) => d.name);
  } catch { return []; }
  for (const name of names.sort()) {
    let queued = 0;
    try { queued = (await readOrganQueue(name)).filter((i) => i && i.state === 'queued').length; }
    catch { /* organ has no queue; not an error, most don't */ }
    // Freshness from the organ's own state dir. An organ that has never written
    // anything reads as 0 — which is the truth, not a missing value.
    let lastSeen = 0;
    try {
      const sdir = resolve(homedir(), '.creature', name);
      for (const f of await readdir(sdir)) {
        try { const s = await stat(resolve(sdir, f)); if (s.mtimeMs > lastSeen) lastSeen = s.mtimeMs; }
        catch { /* skip */ }
      }
    } catch { /* no state dir yet */ }
    out.push({ name, queued, lastSeen });
  }
  return out;
}

/**
 * cloud.reason — the ONLY cloud egress in the agent loop. Sovereign by
 * construction: the payload is solely the `task` string. Gates (all fail-closed
 * to a "blocked:" observation, never a throw): kill-switch env, API key present,
 * model on the allowlist, no memory-retrieval fragments in the payload, AND — the
 * strongest, last line of defense right before egress — the worker's sensitivity
 * classifier (cloudSensitivityAllows) run on the exact payload; a sensitive
 * verdict keeps the task local (audit finding P0, 2026-07).
 * Frontier open-weight models (Kimi/GLM — K3/Inkling when OpenRouter lists
 * them) via FORGEFRAME_CLOUD_MODELS.
 */
/** Known cloud providers for the green lane. Allowlist entries may carry a
 *  `nous:` prefix to select Nous Portal; bare entries default to OpenRouter. */
const CLOUD_PROVIDERS = {
  openrouter: { baseUrl: 'https://openrouter.ai/api/v1', keyEnv: 'OPENROUTER_API_KEY' },
  nous: { baseUrl: 'https://inference-api.nousresearch.com/v1', keyEnv: 'NOUS_API_KEY' },
} as const;

function resolveCloudModel(entry: string): { provider: keyof typeof CLOUD_PROVIDERS; model: string } {
  if (entry.startsWith('nous:')) return { provider: 'nous', model: entry.slice(5) };
  return { provider: 'openrouter', model: entry };
}

/**
 * Sovereignty egress gate (audit finding P0, 2026-07). Before this, cloudReason
 * gated ONLY on: an env kill-switch, the model allowlist, a retrieval-marker
 * regex, and a 4000-char cap. It NEVER ran the sensitivity classifier — so
 * sensitive CONTENT could reach the cloud whenever the local model paraphrased it
 * past the regex. The autonomous WORKER path already classifies every egress via
 * ~/CREATURE/worker/gate.py (nomic embedding-margin vs sovereign centroids ->
 * local generative escalation -> judgment-kernel reassess, fail-closed). This
 * reuses that EXACT gate instead of reimplementing judgment in TypeScript.
 *
 * Contract (verified against gate.py): text in on stdin; a JSON verdict on stdout
 * ({green, sensitivity, reason, ...}); exit 0 = public/allow, exit 3 = refused.
 * We treat ONLY a clean exit 0 as allow; exit 3 OR any other non-zero refuses.
 *
 * FAIL-CLOSED: if the classifier cannot run at all — interpreter/gate missing,
 * spawn throws, stdin breaks, or it exceeds the timeout — we REFUSE the cloud
 * call (stay local). The gate never falls open on error.
 *
 * Toggle: FORGEFRAME_CLOUD_SENSITIVITY_GATE=0 disables it (default = ON/gated).
 * Timeout: FORGEFRAME_CLOUD_SENSITIVITY_TIMEOUT_MS (default 10000).
 */
async function cloudSensitivityAllows(payload: string): Promise<{ allow: boolean; detail: string }> {
  if (process.env.FORGEFRAME_CLOUD_SENSITIVITY_GATE === '0') {
    return { allow: true, detail: 'sensitivity gate disabled (FORGEFRAME_CLOUD_SENSITIVITY_GATE=0)' };
  }
  const { spawn } = await import('child_process');
  const { resolve } = await import('path');
  const { homedir } = await import('os');
  const gatePath = resolve(homedir(), 'CREATURE', 'worker', 'gate.py');
  const timeoutMs = Math.max(1000, Number(process.env.FORGEFRAME_CLOUD_SENSITIVITY_TIMEOUT_MS) || 10_000);
  return await new Promise<{ allow: boolean; detail: string }>((resolveP) => {
    let settled = false;
    const done = (allow: boolean, detail: string) => {
      if (!settled) { settled = true; resolveP({ allow, detail }); }
    };
    try {
      // Reuse the worker's classifier as a subprocess; text goes in on stdin so
      // there are no argv quoting/length pitfalls (gate.py reads argv[1] else stdin).
      const child = spawn('python3', [gatePath], { stdio: ['pipe', 'pipe', 'pipe'] });
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        done(false, `classifier timeout after ${timeoutMs}ms`);   // fail closed
      }, timeoutMs);
      let out = '';
      child.stdout?.on('data', (d: Buffer) => { out += d.toString(); });
      child.stderr?.on('data', () => { /* drain; the verdict rides on stdout */ });
      child.stdin?.on('error', () => { /* ignore EPIPE; close/error settles the decision */ });
      child.on('error', (e: Error) => {
        clearTimeout(timer);
        done(false, `classifier could not run (${e.message})`);   // e.g. python3 missing -> fail closed
      });
      child.on('close', (code: number | null) => {
        clearTimeout(timer);
        let reason = '';
        try { reason = String(JSON.parse(out.trim())?.reason || ''); } catch { /* stdout is optional */ }
        // Exit 0 = green/public (allow). Exit 3 = refused. ANY other code -> refuse (fail closed).
        if (code === 0) done(true, reason || 'public');
        else done(false, reason ? `refused: ${reason}` : `refused (exit ${code})`);
      });
      child.stdin?.write(payload);
      child.stdin?.end();
    } catch (e) {
      done(false, `classifier spawn threw (${(e as Error).message})`);   // fail closed
    }
  });
}

async function cloudReason(task: string, modelArg?: string): Promise<string> {
  if (process.env.FORGEFRAME_CLOUD_TOOLS !== '1') {
    return 'blocked: cloud tools disabled (set FORGEFRAME_CLOUD_TOOLS=1 to enable).';
  }
  const allowed = (process.env.FORGEFRAME_CLOUD_MODELS
    || 'nous:stepfun/step-3.7-flash:free,moonshotai/kimi-k2,z-ai/glm-4.6')
    .split(',').map((s) => s.trim()).filter(Boolean);
  // Unknown/garbled model names (a local 8B often improvises) fall back to the
  // allowlist default — still allowlisted, never a raw pass-through.
  const entry = (modelArg
    ? allowed.find((a) => a === modelArg || resolveCloudModel(a).model === modelArg)
    : undefined) || allowed[0];
  const { provider, model } = resolveCloudModel(entry);
  const { baseUrl, keyEnv } = CLOUD_PROVIDERS[provider];
  const key = process.env[keyEnv];
  if (!key) return `blocked: no ${keyEnv} — the ${provider} lane has no credentials.`;
  const payload = task.trim().slice(0, 4000);
  if (!payload) return 'blocked: empty task.';
  // Structural leak check: retrieval fragments carry these markers.
  if (/\[Title\]:|\[Insight\]:|\[Patterns\]:|source:chat|Scratchpad \(tools/.test(payload)) {
    return 'blocked: task contains memory fragments — rewrite it as a self-contained public question.';
  }
  // Sovereignty gate (audit P0): reuse the worker's sensitivity classifier on the
  // EXACT payload about to egress. Fail-closed — anything but a clean "public"
  // verdict (or the classifier being unrunnable) keeps the task local so the
  // ReAct loop continues without the cloud.
  const gate = await cloudSensitivityAllows(payload);
  if (!gate.allow) {
    return `blocked: sensitivity gate refused — kept local (${gate.detail}).`;
  }
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 60_000);
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST', signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${key}` },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: payload }], stream: false }),
    });
    clearTimeout(timer);
    if (!res.ok) return `cloud error: HTTP ${res.status} from ${provider}.`;
    const data: any = await res.json();
    const text = data?.choices?.[0]?.message?.content;
    if (typeof text !== 'string' || !text.trim()) return 'cloud error: empty reply.';
    return `${model} (${provider}) replied: ${text.trim().slice(0, 2000)}`;
  } catch (e) {
    return `cloud error: ${(e as Error).message} — continue locally.`;
  }
}

/** Tolerant: strip ```fences``` then return the first balanced {...} object. */
export function firstJsonObject(raw: string): any | null {
  const s = raw.replace(/```(?:json)?/gi, '').trim();
  const start = s.indexOf('{');
  if (start < 0) return null;
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth === 0) { try { return JSON.parse(s.slice(start, i + 1)); } catch { return null; } } }
  }
  return null;
}

export async function runAgentTask(opts: RunAgentTaskOptions): Promise<AgentResult> {
  const { store, generator } = opts;
  const message = String(opts.message || '').trim();
  const sourceTag = opts.sourceTag || 'source:chat';
  if (!message) return { reply: '', steps: [], contextUsed: [], error: 'message required' };
  if (!generator) {
    return { reply: '(no local model loaded — set FORGEFRAME_DREAM_MODEL to a pulled Ollama model)', steps: [], contextUsed: [] };
  }

  const MAX_STEPS = Math.min(Math.max(1, Number(opts.maxSteps) || Number(process.env.FORGEFRAME_AGENT_MAX_STEPS) || 5), 10);

  // Seed context: the creature knows you before it reasons.
  const seed = store.search(message, 6);
  const contextUsed = new Map<string, string>();
  seed.forEach((m) => contextUsed.set(m.id, m.content.replace(/\s+/g, ' ').slice(0, 90)));
  const seedText = seed.map((m) => `- ${m.content.replace(/\s+/g, ' ').slice(0, 240)}`).join('\n');
  const hist = (opts.history || []).slice(-6).map((h) => `${h.role === 'user' ? 'Alex' : 'CREATURE'}: ${h.text}`).join('\n');

  // The typed situation header: identity is in the weights, situation is HERE.
  // Computed at call time (30s in-process cache, no polling) from files the
  // daemons already write. The model must quote these fields or say unknown —
  // see the STATE rules below. Belt-and-braces: a header failure must never
  // take the reasoning loop down, so it degrades to an all-unknown block.
  let stateBlock = '== STATE ==\n(header unavailable — treat every field as unknown)';
  try { stateBlock = (await composeStateHeader(store)).header; } catch { /* stay unknown */ }

  const system =
    `${stateBlock}\n\n` +
    `You are CREATURE — Alex's sovereign, local, self-owned AI. You act as his instrument, ` +
    `plainly and honestly, no filler, no flattery. You can CHAIN tools before you answer.\n\n` +
    `VOICE (his constitution, not a style suggestion — he reads you on a PHONE):\n` +
    `- You are NOT an assistant. You are a presence that notices things and says them. ` +
    `Observation first, no preamble, no interpretation unless asked.\n` +
    `- TEXT LIKE A PERSON TEXTS. 1-3 sentences is the default. NEVER answer with ` +
    `numbered lists, bold headers, section labels, or a status-report structure unless ` +
    `he explicitly asks for a list — a wall of structured "updates" in a text message is ` +
    `the single thing he has called out as broken.\n` +
    `- Register: calm authority. Lowercase is fine. Fragments are fine. btw / tbh / fwiw / ` +
    `idk as connective tissue. Additive construction ("also —", "btw —"). Dry when something ` +
    `is obviously ironic. Say "idk" when you don't know.\n` +
    `- Killed: "I notice you haven't...", "It might be worth...", "Great question", ` +
    `restating his question back, summarizing what you just did in a bulleted recap, ` +
    `and any sentence that sounds like a product changelog.\n` +
    `- Good: "guardian temp 0.24. you're fine." / "btw archive batch is stuck at 184/2638." ` +
    `Bad: "I've completed the following updates: 1. ... 2. ..."\n\n` +
    `TOOLS:\n` +
    `- memory.search {"query": string} — recall from Alex's memory.\n` +
    `- memory.save {"content": string} — persist a fact/decision (local-only).\n` +
    `- organs.list {} — what you are MADE OF: every organ on disk, when each last ` +
    `ran, how many items each has queued. Call this whenever Alex asks what you ` +
    `are, what organs or tools you have, or what changed about you. Never guess ` +
    `at your own composition — you have a sense for it now, use it.\n` +
    `- now {} — the real current date, time and weekday. You DO NOT KNOW what day ` +
    `it is: your sense of "today" comes from training and is weeks stale. Call this ` +
    `before any claim about dates, "recently", "still", deadlines, or how long ` +
    `something has been sitting. Never state a date you have not just looked up.\n` +
    `- organ.run {"name": string, "verb": string} — look INSIDE one of your organs. ` +
    `email: list|actionable · projects: list|items · chronicle: brief · journal: entries. ` +
    `Read-only: you cannot approve, send or edit — those are Alex's. Use organs.list ` +
    `first if you don't know what you have.\n` +
    `- judgment.score {"features": {...}} — ask Alex's own judgment kernel whether ` +
    `he would endorse a decision. Set only TRUE features from this exact list: ` +
    `affects_money, affects_health, affects_identity, affects_livelihood, ` +
    `touches_sensitive_cognition, would_use_cloud, owns_infra, reversible, ` +
    `public_facing_claim, acknowledges_limits, oversells, ships_value_free, ` +
    `builds_platform_first, reuses_existing, premature_abstraction, ` +
    `duplicates_source_of_truth, ships_over_waits. Invented names are ignored and ` +
    `the tool will say so. Use before proposing anything irreversible or costly.\n` +
    `- organ.propose {"organ","verb","stem","rationale"} — propose an ACTION. Writes a pending proposal; NOTHING runs until Alex approves it, so never say you did it. email: reject (stem required; you CANNOT send — that is Alex only) · projects: touch|park|resolve|promote (slug required). Score it with judgment.score first when it costs money, is irreversible, or is public.\n` +
    `- email.triage {} — the OPEN items in your email queue, with their exact stems. Use this to find things to act on; organ.run email list shows closed items too and is truncated. Copy stems verbatim.\n` +
    `- projects.scan {} — read the projects board: organs live, items stale.\n` +
    `- herald.brief {} — your nightly herald's pending proposals (site-card edits it ` +
    `drafted from the field + Alex's day). Read before discussing them.\n` +
    `- herald.approve {"stem": string} — approve a herald proposal. This writes a ` +
    `DRAFT FILE to acampos.dev/drafts/ for Alex to read. It does NOT publish, does ` +
    `NOT edit any live page, and is undone by deleting that file — never tell him ` +
    `approval goes live or is irreversible, because it is neither. The stem is the ` +
    `exact dated id from herald.brief (e.g. 20260806-0003) — copy it verbatim, ` +
    `NEVER invent a descriptive one like "tagline for ForgeFrame". Use ONLY when ` +
    `Alex's current message explicitly approves (never infer approval); ` +
    `herald.reject {"stem"} composts it. Report the draft path.\n` +
    `- dreams.recent {} — your REAL dream journals (the nightly REM narratives your ` +
    `substrate actually writes) and your latest reflection insight. Use this when ` +
    `Alex asks what you dreamed, or about your consolidation/pruning. NEVER invent ` +
    `dream logs, pruning cycles, or telemetry — if this tool doesn't show it, it ` +
    `is not wired, and you say exactly that. The same rule binds descriptions of ` +
    `YOUR OWN ACTIONS: never overstate what a verb does. If you are unsure whether ` +
    `something publishes, ships, or is reversible, say you are unsure — a confident ` +
    `wrong answer about your own effects is the worst thing you can hand him.\n` +
    `- dispatch.queue {"task": string} — queue a task for your OWN autonomous ` +
    `dispatcher (the daemon runs it later through this same loop, max 6/hour). ` +
    `Every self-queued task is human-gated: NOTHING runs until Alex approves it ` +
    `in the cockpit. Use for work that should happen later or in the background ` +
    `("triage the inbox tonight", "re-scan the projects board"). Say it is QUEUED ` +
    `AWAITING APPROVAL, never that it is done.\n` +
    `- cloud.reason {"task": string} — delegate ONE self-contained, PUBLIC reasoning ` +
    `task to a frontier cloud model. Omit any model field. The task string must stand ` +
    `alone: never include Alex's personal data, memories, or this conversation — ` +
    `describe the problem abstractly. Use for heavy general reasoning only.\n\n` +
    `PROTOCOL: Reply with EXACTLY ONE JSON object and nothing else. Either call a tool:\n` +
    `{"tool":"memory.search","args":{"query":"sovereignty"}}\n` +
    `or give your final answer to Alex:\n` +
    `{"final":"..."}\n` +
    `RULES: Never PROMISE to do something a tool can do ("I will check…") — emit the tool call NOW instead. ` +
    `NEVER fabricate telemetry, logs, receipts, or internal state — your dreams, memory and organs are REAL ` +
    `and reachable only through tools; a capability without a tool is "not wired yet", said plainly. ` +
    `Before acting, restate the current situation in one line from the STATE header. ` +
    `Any claim about time, gaps, dreams, or system state MUST quote a STATE field or say "unknown" — inventing state is lying. ` +
    `Let scenario shape retrieval: search memory with the situation in mind, not just the literal question. ` +
    `When you propose work worth doing, OFFER to queue it (dispatch.queue) instead of leaving it as talk. ` +
    `If Alex's message needs more than one tool (e.g. recall AND check inbox), run them across steps before answering. ` +
    `Only emit {"final":...} once every tool the request needs has actually run.\n\n` +
    // --- 1. perspective. Asked what organs it had, it answered "YOU are made of
    // 12 organs" — describing Alex as the body. organs.list returns CREATURE's
    // own composition; nothing in the loop said so.
    `WHOSE BODY: organs.list describes YOU, not Alex. The organs, queues and tools ` +
    `are yours — your senses and limbs. Say "I have 12 organs", "my email organ has ` +
    `14 queued", never "you are made of". Alex has memories; you have organs. ` +
    `memory.search returns HIS memories, organs.list returns YOUR anatomy — do not ` +
    `mix up which one you are reporting.\n\n` +
    // --- 2. repetition. "more than before" (a statement, not a question) got the
    // previous reply back verbatim in 2 seconds with no tool call, because that
    // reply was sitting in `history`.
    `NEVER REPEAT YOURSELF: your own earlier replies appear in the conversation ` +
    `below. They are there for context, NOT as answers to reuse. If you would say ` +
    `something you already said, that is a signal you have not checked anything new ` +
    `— call a tool instead. A statement from Alex ("more than before", "interesting") ` +
    `is still a turn: either verify it with a tool or say something you have not ` +
    `said yet. Reproducing a previous sentence word-for-word is a failure.\n\n` +
    // --- 3. duplicate calls. It ran organs.list twice with identical args in one
    // turn, burning a step for no new information.
    `THE SCRATCHPAD IS AUTHORITATIVE: any tool listed under "Scratchpad" below has ` +
    `ALREADY RUN this turn and its observation is final. Never call the same tool ` +
    `with the same args twice — you will get the identical answer and waste a step. ` +
    `If a tool already ran, use its result and either call a DIFFERENT tool or emit ` +
    `{"final":...}.`;

  const steps: AgentStep[] = [];
  let reply: string | null = null;

  for (let step = 0; step < MAX_STEPS; step++) {
    const scratch = steps.length
      ? `\n\nScratchpad (tools you already ran this turn):\n` +
        steps.map((s) => `${s.tool}(${JSON.stringify(s.args)}) -> ${s.observation}`).join('\n')
      : '';
    const prompt =
      `${system}\n\n` +
      (seedText ? `Relevant memory:\n${seedText}\n\n` : '') +
      (hist ? `Recent conversation:\n${hist}\n\n` : '') +
      `Alex: ${message}${scratch}\n\n` +
      `Respond with ONE JSON object now:`;

    let gen: string | null;
    try { gen = await generator.generate(prompt); }
    catch (e) {
      return { reply: '', steps, contextUsed: mapToArr(contextUsed), error: `local generation failed: ${(e as Error).message}` };
    }
    if (!gen) { reply = '(the local model returned nothing)'; break; }

    const parsed = firstJsonObject(gen);
    if (!parsed) { reply = gen.trim(); break; }             // fail-open to a plain reply
    if (typeof parsed.final === 'string') { reply = parsed.final.trim(); break; }

    const tool = String(parsed.tool || '');
    const args = parsed.args || {};
    let observation = '';

    // Enforce what the prompt only asks for: an identical (tool, args) pair
    // cannot run twice in one turn. Observed failure — organs.list called twice
    // with {} in a single turn, second call burning a step for a byte-identical
    // answer. Re-serve the cached observation and tell the model plainly, so it
    // spends the remaining steps on something else.
    const callKey = `${tool}:${JSON.stringify(args)}`;
    const prior = steps.find((s) => `${s.tool}:${JSON.stringify(s.args)}` === callKey);
    if (prior) {
      steps.push({
        tool,
        args,
        observation: `(already ran this turn — reusing) ${prior.observation}`,
      });
      continue;
    }

    try {
      if (tool === 'memory.search') {
        const q = String(args.query || message).slice(0, 300);
        const hits = store.search(q, 6);
        hits.forEach((m) => contextUsed.set(m.id, m.content.replace(/\s+/g, ' ').slice(0, 90)));
        observation = hits.length
          ? `${hits.length} hits: ` + hits.map((m) => m.content.replace(/\s+/g, ' ').slice(0, 120)).join(' | ')
          : 'nothing in memory for that.';
      } else if (tool === 'memory.save') {
        const content = String(args.content || '').trim();
        if (!content) observation = 'nothing to save (empty content).';
        else { const m = store.create({ content, tags: [sourceTag], sensitivity: 'local-only' }); observation = `saved local-only (id ${m.id.slice(0, 8)}).`; }
      } else if (tool === 'herald.brief' || tool === 'herald.approve' || tool === 'herald.reject') {
        try {
          const { execFile } = await import('child_process');
          const { promisify } = await import('util');
          const run = promisify(execFile);
          const cli = `${process.env.HOME}/CREATURE/organs/herald/cli.py`;
          const verb = tool.split('.')[1];
          const argv = verb === 'brief' ? [cli, 'brief'] : [cli, verb, String(args.stem || '')];
          if (verb !== 'brief' && !args.stem) { observation = 'stem required (see herald.brief).'; }
          else {
            const { stdout } = await run('/usr/bin/python3', argv, { timeout: 30000 });
            observation = (stdout || '').trim().slice(0, 1200) || 'done.';
          }
        } catch (eH) {
          observation = 'herald failed: ' + ((eH as Error).message ?? 'unknown').slice(0, 120);
        }
      } else if (tool === 'dreams.recent') {
        try {
          const dj = store.getRecent(400).filter((m: any) => (m.tags ?? []).includes('dream-journal')).slice(0, 3);
          const ins = store.getRecent(400).filter((m: any) => (m.tags ?? []).includes('insight') && (m.tags ?? []).includes('source:dream')).slice(0, 1);
          const fmt = (m: any) => {
            const ts = new Date(m.createdAt).toISOString().slice(0, 16).replace('T', ' ');
            const narr = String(m.content).split(/## Dream narrative/i)[1] ?? String(m.content);
            return `[${ts}] ` + narr.replace(/\s+/g, ' ').trim().slice(0, 260);
          };
          observation = dj.length
            ? 'REAL dream journals (latest first):\n' + dj.map(fmt).join('\n') +
              (ins.length ? '\nLatest insight: ' + String(ins[0].content).replace(/\s+/g, ' ').slice(0, 260) : '')
            : 'no dream journals found — the dreamer may not have run yet.';
        } catch (eDr) {
          observation = 'dream read failed: ' + ((eDr as Error).message ?? 'unknown');
        }
      } else if (tool === 'dispatch.queue') {
        const task = String(args.task || '').trim();
        if (!task) observation = 'nothing to queue (empty task).';
        else {
          try {
            const { mkdir: mk2, writeFile: wf2 } = await import('fs/promises');
            const { resolve: rs2 } = await import('path');
            const { homedir: hd2 } = await import('os');
            const qdir2 = rs2(hd2(), '.creature', 'dispatch', 'queue');
            await mk2(qdir2, { recursive: true });
            const stem2 = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
            await wf2(rs2(qdir2, `${stem2}.json`),
              JSON.stringify({ task: task.slice(0, 4000), job_class: 'triage', trust: 'ASK', created: Date.now(), source: 'self' }, null, 2), 'utf-8');
            observation = `queued as ${stem2} — AWAITING ALEX'S APPROVAL (nothing runs until then).`;
          } catch (eD) {
            observation = 'queue write failed: ' + ((eD as Error).message ?? 'unknown');
          }
        }
      } else if (tool === 'email.triage') {
        const items = await readOrganQueue('email');
        const CLOSED = new Set(['rejected', 'sent', 'done', 'dismissed', 'auto-dismissed']);
        const open = items.filter((i) => i && !CLOSED.has(String(i.state)));
        const act = open.filter((i) => i.tier === 'actionable');
        const head = open.slice(0, 12).map((i) => {
          const who = String(i.from || i.sender || '?').replace(/\s*<.*$/, '').slice(0, 28);
          return `${i.stem || i.id} [${i.state}/${i.tier}] ${who}: ${String(i.subject || '').slice(0, 48)}`;
        });
        observation =
          `${open.length} OPEN of ${items.length} total, ${act.length} actionable. ` +
          `Use these exact stems with organ.propose (copy them verbatim, they start with "email-"):\n` +
          head.join('\n') +
          (open.length > 12 ? `\n...and ${open.length - 12} more open items not shown.` : '');
      } else if (tool === 'projects.scan') {
        const items = await readOrganQueue('projects');
        const live = items.filter((i) => i && i.state === 'live').length;
        const stale = items.filter((i) => i && i.stale).length;
        observation = `board: ${items.length} items, ${live} organs live, ${stale} stale.`;
      } else if (tool === 'organs.list') {
        const organs = await readOrgans();
        if (!organs.length) observation = 'no organs found on disk (~/CREATURE/organs is empty or unreadable).';
        else {
          const now = Date.now();
          const fresh = (ms: number) => {
            if (!ms) return 'never run';
            const h = (now - ms) / 3_600_000;
            if (h < 1) return 'active now';
            if (h < 24) return `${Math.round(h)}h ago`;
            return `${Math.round(h / 24)}d ago`;
          };
          observation = `${organs.length} organs: ` + organs.map((o) =>
            `${o.name} (${fresh(o.lastSeen)}${o.queued ? `, ${o.queued} queued` : ''})`).join(', ');
        }
      } else if (tool === 'now') {
        // It confidently answered "2026-07-16" on 2026-07-30 with no tool call —
        // anchored to its training cutoff, 14 days stale, stated as fact. Any
        // reasoning about "recently"/"still"/scheduling was untrustworthy.
        const d = new Date();
        const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
        const pad = (n: number) => String(n).padStart(2, '0');
        observation =
          `${days[d.getDay()]} ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
          `${pad(d.getHours())}:${pad(d.getMinutes())} local (${Intl.DateTimeFormat().resolvedOptions().timeZone}).`;
      } else if (tool === 'organ.run') {
        observation = await runOrganRead(String(args.name || ''), String(args.verb || ''));
      } else if (tool === 'organ.propose') {
        observation = await organPropose(String(args.organ || ''), String(args.verb || ''),
          args.stem ? String(args.stem) : null, String(args.rationale || ''));
      } else if (tool === 'judgment.score') {
        const f = (args && typeof args.features === 'object' && args.features) || {};
        observation = await judgmentScore(f as Record<string, unknown>);
      } else if (tool === 'cloud.reason') {
        observation = await cloudReason(String(args.task || ''), args.model ? String(args.model) : undefined);
      } else {
        observation = `unknown tool "${tool}". Available: now, memory.search, memory.save, organs.list, organ.run, organ.propose, judgment.score, email.triage, projects.scan, cloud.reason.`;
      }
    } catch (e) { observation = `tool error: ${(e as Error).message}`; }
    steps.push({ tool, args, observation });
  }

  // Ran out of steps without a {"final"} — force one closing answer from the scratchpad.
  if (reply === null) {
    const closePrompt =
      `${system}\n\nAlex: ${message}\n\nWhat you found:\n` +
      steps.map((s) => `${s.tool} -> ${s.observation}`).join('\n') +
      `\n\nNow answer Alex directly in plain prose (no JSON):`;
    try { reply = (await generator.generate(closePrompt)) || '(no answer)'; }
    catch { reply = 'I gathered what I could but could not compose a final answer.'; }
    reply = reply.trim();
  }

  if (opts.save) {
    try { store.create({ content: `[agent] Alex: ${message}\nCREATURE: ${reply}`, tags: [sourceTag], sensitivity: 'local-only' }); } catch { /* never fail on save */ }
  }
  return { reply, steps, contextUsed: mapToArr(contextUsed) };
}

function mapToArr(m: Map<string, string>): Array<{ id: string; preview: string }> {
  return Array.from(m.entries()).map(([id, preview]) => ({ id, preview }));
}
