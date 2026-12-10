# forgeframe-mcp

Harness-agnostic persistent memory, two-stage NREM/REM offline consolidation, and outbound sovereignty boundaries for local and cloud coding agents.

Commercial coding harnesses lock user memory inside separate vendor formats, feed raw chat transcripts into append-only RAG stores, and silently ship local context to unpaid pilot backends. `forgeframe-mcp` places the memory graph, offline consolidation loop, and PII scrubbing boundary under local user control while exporting native MCP configs and filtered memory briefs across 11 coding agent harnesses.

Read the system log on [campos.works/projects/forgeframe](https://campos.works/projects/forgeframe), the empirical sleep/fine-tuning demos in [notaprompt/creature-dreams](https://github.com/notaprompt/creature-dreams), and the pre-registered behavioral drift paper in [notaprompt/assistant-axis-drift](https://github.com/notaprompt/assistant-axis-drift) ([DOI: 10.5281/zenodo.25028742](https://doi.org/10.5281/zenodo.25028742)).

## Core mechanisms in this repository

1. **11-harness sovereign exporter (`packages/server/src/harness-export.ts`):** Generates non-destructive local configs (`forgeframe export --harness <target|all>`) across the 7 December 2026 Google AI Ultra pilot harnesses (`hermes`, `amp`, Vercel `fx`, `omp`, `openclaw`, `opencode`, `pi`) plus `claude-code`, `codex`, `gemini-cli`, and `cursor`. Exports enforce sensitivity boundaries (`local-only` dropped, `sensitive` redacted for cloud or unpaid-terms destinations) and optionally wire `FORGEFRAME_PROXY_URL` via `--include-proxy`.
2. **Two-stage NREM/REM offline consolidation (`dream-nrem.ts`, `dream-rem.ts`, `dream-seeding.ts`, `dream-curriculum.ts`):** When sleep pressure crosses threshold, NREM runs Hebbian LTD decay, community clustering, dedup proposals, and valence backfill (`>= 20`). REM (`>= 50`) performs anti-Hebbian seeding across disconnected graph clusters while excluding self-generated and constitutional records to mitigate recursive self-reinforcement, then emits grounded preference pairs for local LoRA fine-tuning.
3. **Epistemic drift, bounded construal, and contradictions (`drift.ts`, `construal-radius.ts`, `contradictions.ts`):** Measures belief-cluster shift across time windows, parameterizes graph neighborhood expansion via a Castanheira et al. (2026) / Ho et al. (2022) bounded-radius operator, and flags conflicting principle/voice records without auto-resolving tensions silently.
4. **Outbound sovereignty and PII scrubbing proxy (`sovereignty.ts`, `packages/proxy`):** Localhost proxy (`@forgeframe/proxy`) that inspects destination sensitivity before external inference calls, scrubs PII/secrets, rehydrates responses, and logs provenance on disk.
5. **Sub-50ms deterministic hook policy router (`loom/policy.ts`, `packages/core`):** Compiles approved routing principles stored in SQLite into single-scan `<50ms p95` hook decisions across local and frontier providers.

## Packages

| Package | Role | License |
| --- | --- | --- |
| [`@forgeframe/memory`](packages/memory) | SQLite + FTS5 graph, Hebbian decay, NREM/REM consolidation, drift, contradictions | MIT |
| [`@forgeframe/server`](packages/server) | MCP server (`@forgeframe/server` on npm), REST/SSE API, and 11-harness CLI exporter | MIT |
| [`@forgeframe/core`](packages/core) | Tier-based model router and provider registry | AGPL-3.0 |
| [`@forgeframe/proxy`](packages/proxy) | Localhost PII-scrubbing, memory-injecting, provenance-logging proxy | AGPL-3.0 |

## Export to your coding harnesses

Preview generated configs across all 11 supported harnesses without writing to disk:

```bash
npx forgeframe export --harness all --include-proxy --dry-run
```

Write a merged config for a single harness (`hermes`, `amp`, `fx`, `omp`, `openclaw`, `opencode`, `pi`, `claude-code`, `codex`, `gemini-cli`, or `cursor`):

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

- [notaprompt/creature-dreams](https://github.com/notaprompt/creature-dreams): Offline demo cockpit, 48-hour correction replay, and three local LoRA fine-tuning failure curves.
- [notaprompt/assistant-axis-drift](https://github.com/notaprompt/assistant-axis-drift): Pre-registered two-study audit showing persistent cross-chat memory and model updates drove 60.5% of longitudinal persona shifts before Turn 0.
- [notaprompt/guardian](https://github.com/notaprompt/guardian): Earlier Electron desktop prototype that originally proved the local inference control-plane workflow.

## Scope

This public repository exports the open-source workspace packages (`memory`, `server`, `core`, `proxy`). Personal runtime state (`~/.creature`), private deployment configs, and owner-only workspaces remain local.
