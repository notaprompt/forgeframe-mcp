/**
 * Sensitivity seam — enforcement of sovereignty tiers at the MCP serving boundary.
 *
 * The store keeps full content for every memory; the daemon's internal
 * machinery (dreams, consolidation, contradiction analysis) always sees
 * everything. This module filters what leaves the process through MCP
 * responses, based on the seam tier of the CALLER'S session:
 *
 * - `sovereign`: local-inference callers (resident daemon). Full access.
 * - `frontier`:  cloud-model callers. `local-only` memories are invisible,
 *                `sensitive` memories are served as their locally-authored
 *                shape (`frontierGist`) if one exists, else content withheld;
 *                `public` passes through.
 *
 * The tier is read from the FORGEFRAME_SEAM environment variable. FAIL
 * CLOSED: any value other than the exact string 'sovereign' — including
 * unset, empty, or garbage — resolves to 'frontier'.
 *
 * SHAPE, NOT TEXTURE. A frontier caller may be shown a loose gist of a
 * `sensitive` memory — the topic, domain, valence, status — but never its
 * specifics (names, numbers, quotes). Two invariants keep this sovereign:
 *   1. The gist is NEVER derived from content at serve time. It must be
 *      pre-authored locally (by the resident daemon / local model) and stored
 *      on the row as `frontierGist`. The seam only *relays* a gist that
 *      already exists; it never generates one, so raw content never has to
 *      cross the boundary to be summarized.
 *   2. No gist ⇒ full withhold. A sensitive row without a `frontierGist`
 *      falls back to SEAM_WITHHELD exactly as before. Loosening is opt-in per
 *      memory, never automatic.
 * `local-only` and any future cognitive/constitutional tiers are unaffected —
 * they never cross regardless of gist.
 */

export type SeamTier = 'sovereign' | 'frontier';

/** Literal served in place of content for 'sensitive' memories with no shape. */
export const SEAM_WITHHELD = '[withheld at frontier seam: sensitive]';

/** Prefix marking served content as a loose locally-authored shape, not the real texture. */
export const SEAM_SHAPE_PREFIX = '[shape] ';

/**
 * Resolve the seam tier for this process. Read dynamically on every call so
 * tests (and long-lived processes with corrected env) see the live value.
 * Fail closed: only the exact string 'sovereign' unlocks full serving.
 */
export function getSeam(): SeamTier {
  return process.env.FORGEFRAME_SEAM === 'sovereign' ? 'sovereign' : 'frontier';
}

/**
 * Apply the seam to a list of memory-shaped objects immediately before they
 * are serialized into an MCP response.
 *
 * sovereign  → returned unchanged.
 * frontier   → 'local-only' rows are removed entirely (invisible — no stub),
 *              'sensitive' rows keep id/tags/score/metadata but content is
 *              replaced with the locally-authored shape (SEAM_SHAPE_PREFIX +
 *              frontierGist) when one is present, else SEAM_WITHHELD; either
 *              way any embedding is stripped and the raw `frontierGist` field
 *              is removed so only the served projection crosses,
 *              'public' (or missing/null sensitivity, treated as public for
 *              read purposes) passes through unchanged.
 *
 * The tier may be passed explicitly (per-connection sessions on the
 * Streamable HTTP transport). When omitted it resolves from the process
 * environment via getSeam() — the stdio path — which fails closed.
 */
export function applySeam<
  T extends { sensitivity?: string | null; content: string; frontierGist?: string | null },
>(
  memories: T[],
  tier?: SeamTier,
): T[] {
  if ((tier ?? getSeam()) === 'sovereign') return memories;

  const visible: T[] = [];
  for (const m of memories) {
    const sensitivity = m.sensitivity ?? 'public';
    if (sensitivity === 'local-only') continue;
    if (sensitivity === 'sensitive') {
      // Shape, not texture: relay a pre-authored local gist if one exists,
      // otherwise fail closed to full withhold. Never derive from content.
      const gist = typeof m.frontierGist === 'string' ? m.frontierGist.trim() : '';
      const content = gist ? SEAM_SHAPE_PREFIX + gist : SEAM_WITHHELD;
      const redacted = { ...m, content };
      if ('embedding' in redacted) {
        delete (redacted as { embedding?: unknown }).embedding;
      }
      // Drop the raw gist field from the wire — the projection is now in content.
      if ('frontierGist' in redacted) {
        delete (redacted as { frontierGist?: unknown }).frontierGist;
      }
      visible.push(redacted);
      continue;
    }
    visible.push(m);
  }
  return visible;
}
