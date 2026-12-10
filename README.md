# forgeframe-mcp

Local-first memory, model routing, and inference-boundary provenance for AI agents.

Built over two years of trying to keep long-running coding and research agents from resetting on every session, losing provenance, or shipping raw local context to cloud APIs uninspected. Read the project log and empirical failure analysis on [campos.works/projects/forgeframe](https://campos.works/projects/forgeframe).

## Packages

| Package | Role | License |
| --- | --- | --- |
| [`@forgeframe/memory`](packages/memory) | Weighted SQLite + FTS5 semantic memory store with decay, Hebbian co-access edges, and provenance links | MIT |
| [`@forgeframe/server`](packages/server) | MCP server (`@forgeframe/server` on npm) exposing persistent recall, session extraction, and REST/SSE endpoints | MIT |
| [`@forgeframe/core`](packages/core) | Tier-based model router and provider registry for local and frontier backends | AGPL-3.0 |
| [`@forgeframe/proxy`](packages/proxy) | Localhost proxy that scrubs PII/secrets, injects memory context, rehydrates responses, and logs interactions | AGPL-3.0 |

## Why these four layers sit together

Memory stored in an external SQLite ledger can drift out of sync with what an upstream model sees, or poison later runs when stale state is injected unexamined. Placing persistence (`memory` + `server`), dispatch (`core`), and inspection (`proxy`) on the local machine keeps every recall trace inspectable on disk.

Companion empirical audit:
- [notaprompt/assistant-axis-drift](https://github.com/notaprompt/assistant-axis-drift): multi-turn persona and sycophancy drift across 2,398 longitudinal transcripts and controlled local-MLX interventions on Qwen3-8B, Qwen3-32B, Qwen3.6-35B-A3B, and Qwen3.8-27B.
- [notaprompt/guardian](https://github.com/notaprompt/guardian): earlier desktop Electron prototype that first proved out the local control-plane workflow before the proxy and memory packages were split out.

## Build and test

Requires Node 24 (`>=24 <25`).

```bash
npm install
npm run build
npm test
```

Run the MCP server directly from npm:

```bash
npx @forgeframe/server
```

## Scope

This public repository exports the open-source workspace packages (`memory`, `server`, `core`, `proxy`). Personal runtime state (`~/.creature`), private deployment configs, and owner-only workspaces stay local.
