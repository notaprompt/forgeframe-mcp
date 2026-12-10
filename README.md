# forgeframe-mcp

**Your agents remember, and you can prove what they sent.**

Model and harness vendors have no incentive to block or audit what leaves your machine. `forgeframe-mcp` puts a localhost scrubbing proxy (`@forgeframe/proxy`), code-enforced sensitivity rules (`local-only` never leaves the machine; `sensitive` gets redacted before cloud egress), and a disk provenance ledger in front of your coding agents. Underneath that boundary sits user-owned SQLite + FTS5 memory, two-stage NREM/REM offline consolidation, and one-command export across 11 coding harnesses.

Read the system log on [campos.works/projects/forgeframe](https://campos.works/projects/forgeframe), the empirical sleep/fine-tuning demos in [notaprompt/creature-dreams](https://github.com/notaprompt/creature-dreams), and the pre-registered behavioral drift paper in [notaprompt/assistant-axis-drift](https://github.com/notaprompt/assistant-axis-drift) ([DOI: 10.5281/zenodo.25028742](https://doi.org/10.5281/zenodo.25028742)).

## Core mechanisms in this repository

1. **Outbound PII/secret scrubbing proxy and provenance ledger (`packages/proxy`, `sovereignty.ts`):** Intercepts inference traffic locally (`@forgeframe/proxy`), scrubs personal data and credentials before any request leaves the machine, rehydrates responses on return, enforces `public`, `sensitive`, and `local-only` sensitivity policies in code, and writes an inspectable provenance log on disk.
2. **Sub-50ms deterministic hook policy router (`loom/policy.ts`, `packages/core`):** Compiles approved routing principles stored in SQLite into single-scan `<50ms p95` hook decisions across local and cloud providers.
3. **11-harness sovereign exporter (`packages/server/src/harness-export.ts`):** Writes non-destructive configs (`forgeframe export --harness <target|all>`), injects `FORGEFRAME_PROXY_URL` with `--include-proxy`, and exports sensitivity-filtered memory briefs across all 11 supported harnesses (`hermes`, `amp`, Vercel `fx`, `omp`, `openclaw`, `opencode`, `pi`, `claude-code`, `codex`, `gemini-cli`, and `cursor`). Unpaid-terms pilot harnesses default to blocking `local-only` records and redacting `sensitive` records unless `--paid-api` is passed.
4. **User-owned memory with two-stage NREM/REM offline consolidation (`dream-nrem.ts`, `dream-rem.ts`, `dream-seeding.ts`, `dream-curriculum.ts`):** When sleep pressure crosses threshold, NREM runs Hebbian LTD decay, community clustering, dedup proposals, and valence backfill (`>= 20`). REM (`>= 50`) runs anti-Hebbian recombination across disconnected graph clusters while excluding self-generated and constitutional records, then emits grounded preference pairs for local LoRA tuning.
5. **Epistemic drift, bounded construal, and contradictions (`drift.ts`, `construal-radius.ts`, `contradictions.ts`):** Measures belief-cluster shift across time windows, parameterizes graph neighborhood expansion via a Castanheira et al. (2026) / Ho et al. (2022) bounded-radius operator, and flags conflicting principle/voice records without auto-resolving tensions unreviewed.

## Packages

| Package | Role | License |
| --- | --- | --- |
| [`@forgeframe/proxy`](packages/proxy) | Localhost PII/secret scrubbing, memory injection, rehydration, and provenance log | AGPL-3.0 |
| [`@forgeframe/core`](packages/core) | Tier-based model router, sensitivity rules, and provider registry | AGPL-3.0 |
| [`@forgeframe/server`](packages/server) | MCP server (`@forgeframe/server` on npm), REST/SSE API, and 11-harness CLI exporter | MIT |
| [`@forgeframe/memory`](packages/memory) | SQLite + FTS5 graph, Hebbian decay, NREM/REM consolidation, drift, contradictions | MIT |

## Wire your coding harnesses

Preview generated configs across all 11 supported harnesses without writing to disk:

```bash
npx forgeframe export --harness all --include-proxy --dry-run
```

Export merged config, proxy wiring, and a sensitivity-filtered brief (`--with-brief`) for a harness (`hermes`, `amp`, `fx`, `omp`, `openclaw`, `opencode`, `pi`, `claude-code`, `codex`, `gemini-cli`, or `cursor`):

```bash
npx forgeframe export --harness hermes --include-proxy --with-brief
```

Google AI Ultra's December 2026 pilot runs under Unpaid Services Terms, where prompts and context may be logged. Unless `--paid-api` is set, the exporter classifies pilot harnesses under `unpaid-pilot` and blocks `local-only` entries while redacting `sensitive` records in generated briefs.

## Build and test

Requires Node 24 (`>=24 <25`).

```bash
npm install
npm run build
npm test
```

## Companion work

- [notaprompt/assistant-axis-drift](https://github.com/notaprompt/assistant-axis-drift): Pre-registered two-study audit showing persistent cross-chat memory and model updates drove 60.5% of longitudinal persona shifts before Turn 0.
- [notaprompt/creature-dreams](https://github.com/notaprompt/creature-dreams): Offline demo cockpit, 48-hour correction replay, and three local LoRA fine-tuning failure curves.
- [notaprompt/guardian](https://github.com/notaprompt/guardian): Earlier Electron desktop prototype that originally proved the local inference control-plane workflow.

## Scope

This public repository exports the open-source workspace packages (`proxy`, `core`, `server`, `memory`). Personal runtime state (`~/.creature`), private deployment configs, and owner-only workspaces remain local.
