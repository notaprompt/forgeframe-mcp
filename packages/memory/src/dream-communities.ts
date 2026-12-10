/**
 * dream-communities — the GraphRAG move inside NREM (2026-08-05).
 *
 * Label propagation over the Hebbian graph finds communities; the local
 * generator NAMES each new one; members are tagged `community:<slug>`; a
 * community-summary memory is written and edged to central members. This is
 * how the giant component becomes a map instead of a blob: hierarchy inside
 * it, never splitting it. Fail-silent everywhere — a dream must not die of
 * its own ambition. Flag: FORGEFRAME_DREAM_COMMUNITIES=0 disables.
 */
import type { MemoryStore } from './store.js';
import type { Generator } from './generator.js';
import type { Memory } from './types.js';

export interface CommunityPassResult {
  communitiesFound: number;
  named: number;
  tagged: number;
  summariesWritten: number;
  errors: string[];
}

const MIN_COMMUNITY = 10;
const MAX_COMMUNITIES = 12;
const MAX_NAMINGS_PER_PASS = 3;
const MAX_TAG_UPDATES = 1500;
const STOP = new Set(
  ('the a an and or of to in for with on is are was were be been this that it its as by from at ' +
   'user assistant alex creature also has have had not but they their you your was what when').split(' '),
);

function topTerms(mems: Memory[], k = 8): string[] {
  const tf = new Map<string, number>();
  for (const m of mems.slice(0, 120)) {
    const seen = new Set<string>();
    for (const w of (m.content || '').toLowerCase().slice(0, 900).match(/[a-z]{4,}/g) ?? []) {
      if (STOP.has(w) || seen.has(w)) continue;
      seen.add(w);
      tf.set(w, (tf.get(w) ?? 0) + 1);
    }
  }
  return [...tf.entries()].sort((x, y) => y[1] - x[1]).slice(0, k).map(([w]) => w);
}

function slugify(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 28);
}

export async function runCommunityPass(
  store: MemoryStore,
  generator: Generator | null,
): Promise<CommunityPassResult> {
  const result: CommunityPassResult = { communitiesFound: 0, named: 0, tagged: 0, summariesWritten: 0, errors: [] };
  try {
    const mems = store.getRecent(10000);
    const byId = new Map(mems.map((m) => [m.id, m]));
    // adjacency (undirected, weighted) via per-node edges
    const adj = new Map<string, Array<{ id: string; w: number }>>();
    for (const m of mems) {
      const edges = store.getEdges(m.id);
      if (!edges.length) continue;
      const mine = adj.get(m.id) ?? [];
      for (const e of edges) {
        const other = e.sourceId === m.id ? e.targetId : e.sourceId;
        if (!byId.has(other)) continue;
        mine.push({ id: other, w: e.weight ?? 1 });
      }
      adj.set(m.id, mine);
    }
    // label propagation, deterministic tie-break
    const label = new Map<string, string>();
    for (const id of adj.keys()) label.set(id, id);
    const nodes = [...adj.keys()].sort();
    for (let it = 0; it < 8; it++) {
      let moved = 0;
      for (const id of nodes) {
        const tally = new Map<string, number>();
        for (const nb of adj.get(id) ?? []) {
          const l = label.get(nb.id);
          if (!l) continue;
          tally.set(l, (tally.get(l) ?? 0) + nb.w);
        }
        if (!tally.size) continue;
        const best = [...tally.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0][0];
        if (best !== label.get(id)) { label.set(id, best); moved++; }
      }
      if (!moved) break;
    }
    const groups = new Map<string, string[]>();
    for (const [id, l] of label) {
      const g = groups.get(l) ?? [];
      g.push(id);
      groups.set(l, g);
    }
    const communities = [...groups.values()]
      .filter((g) => g.length >= MIN_COMMUNITY)
      .sort((a, b) => b.length - a.length)
      .slice(0, MAX_COMMUNITIES);
    result.communitiesFound = communities.length;

    let namings = 0;
    let tagUpdates = 0;
    for (const g of communities) {
      const members = g.map((id) => byId.get(id)!).filter(Boolean);
      // existing name? majority community: tag wins — stable across nights
      const counts = new Map<string, number>();
      for (const m of members) {
        for (const t of m.tags ?? []) if (t.startsWith('community:')) counts.set(t, (counts.get(t) ?? 0) + 1);
      }
      let tag = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
      const dominant = tag && (counts.get(tag)! / members.length) >= 0.5;
      if ((!tag || !dominant) && generator && namings < MAX_NAMINGS_PER_PASS) {
        const terms = topTerms(members);
        const samples = members.slice(0, 3).map((m) => (m.content || '').slice(0, 100).replace(/\n/g, ' '));
        const raw = await generator.generate(
          'Name this memory community in 2-4 concrete words (JSON only: {"name":"...","slug":"kebab-case"}).' +
          ' Never generic.\nTERMS: ' + terms.join(', ') + '\nSAMPLES:\n- ' + samples.join('\n- '),
        );
        namings++;
        try {
          const j = JSON.parse((raw ?? '').slice((raw ?? '').indexOf('{'), (raw ?? '').lastIndexOf('}') + 1));
          const slug = slugify(j.slug || j.name || '');
          if (slug) {
            tag = 'community:' + slug;
            result.named++;
            // the community-summary memory — a first-class node
            const sum = await generator.generate(
              'Two sentences summarizing what this memory community holds, plain voice, no preamble:\n' +
              'TERMS: ' + terms.join(', ') + '\nSAMPLES:\n- ' + samples.join('\n- '),
            );
            if (sum) {
              const mem = store.create({
                content: `[community] ${j.name || slug} — ${sum.trim().slice(0, 500)}`,
                tags: ['community-summary', tag, 'source:dream'],
                metadata: { title: j.name || slug, communitySize: members.length },
                sensitivity: 'sensitive',
              });
              for (const m of members.slice(0, 5)) {
                try { store.createEdge({ sourceId: mem.id, targetId: m.id, relationType: 'related', weight: 1.5 }); } catch { /* dup */ }
              }
              result.summariesWritten++;
            }
          }
        } catch { result.errors.push('community naming parse failed'); }
      }
      if (!tag) continue;
      for (const m of members) {
        if (tagUpdates >= MAX_TAG_UPDATES) break;
        const tags = m.tags ?? [];
        if (tags.includes(tag)) continue;
        const next = tags.filter((t) => !t.startsWith('community:')).concat(tag);
        try { store.update(m.id, { tags: next }); tagUpdates++; } catch { /* skip */ }
      }
    }
    result.tagged = tagUpdates;
  } catch (e) {
    result.errors.push((e as Error).message ?? String(e));
  }
  return result;
}
