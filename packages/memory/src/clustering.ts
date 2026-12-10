/**
 * @forgeframe/memory — Graph Clustering
 *
 * Computes cluster assignments for the Cockpit graph view.
 * Uses connected components for grouping, dominant custom tag for labeling.
 */

import type { MemoryStore } from './store.js';
import type { Memory } from './types.js';
import { TRIM_TAGS } from './types.js';

const EDGE_TYPE_WEIGHTS: Record<string, number> = {
  'led-to': 3,
  'contradicts': 2,
  'supersedes': 2,
  'implements': 2,
  'derived-from': 1.5,
  'related': 1,
  'similar': 0.5,
};

const MIN_CLUSTER_SIZE = 3;
const SYSTEM_TAGS = new Set([...TRIM_TAGS, 'dream-journal']);

export interface ClusteredNode {
  id: string;
  content: string;
  tags: string[];
  strength: number;
  valence: string;
  memoryType: string;
  createdAt: number;
  accessCount: number;
  visualWeight: number;
  parent: string | null;
}

export interface ClusterInfo {
  id: string;
  label: string;
  memberCount: number;
  avgStrength: number;
  dominantTrimTag: string;
}

export interface ClusteredGraph {
  nodes: ClusteredNode[];
  clusters: ClusterInfo[];
  edges: Array<{ id: string; source: string; target: string; relationType: string; weight: number }>;
}

function getCustomTags(tags: string[]): string[] {
  return tags.filter(t => !SYSTEM_TAGS.has(t as any));
}

function getDominantTag(memories: Memory[], custom: boolean): string {
  const counts = new Map<string, number>();
  for (const mem of memories) {
    const tags = custom ? getCustomTags(mem.tags) : mem.tags;
    for (const tag of tags) {
      counts.set(tag, (counts.get(tag) || 0) + 1);
    }
  }
  let best = '';
  let bestCount = 0;
  for (const [tag, count] of counts) {
    if (count > bestCount) { best = tag; bestCount = count; }
  }
  return best || 'uncategorized';
}

function getDominantTrimTag(memories: Memory[]): string {
  const trimSet = new Set<string>(TRIM_TAGS as readonly string[]);
  const counts = new Map<string, number>();
  for (const mem of memories) {
    for (const tag of mem.tags) {
      if (trimSet.has(tag)) counts.set(tag, (counts.get(tag) || 0) + 1);
    }
  }
  let best = 'observation';
  let bestCount = 0;
  for (const [tag, count] of counts) {
    if (count > bestCount) { best = tag; bestCount = count; }
  }
  return best;
}

function computeVisualWeight(store: MemoryStore, memoryId: string): number {
  const edges = store.getEdges(memoryId);
  let weight = 0;
  for (const edge of edges) {
    weight += EDGE_TYPE_WEIGHTS[edge.relationType] ?? 1;
  }
  return weight;
}

export function computeClusters(store: MemoryStore): ClusteredGraph {
  const components = store.getConnectedComponents();
  const allMemories = store.getRecent(10000);
  const allEdges: ClusteredGraph['edges'] = [];

  const edgeIds = new Set<string>();
  for (const mem of allMemories) {
    for (const edge of store.getEdges(mem.id)) {
      if (!edgeIds.has(edge.id)) {
        edgeIds.add(edge.id);
        allEdges.push({
          id: edge.id,
          source: edge.sourceId,
          target: edge.targetId,
          relationType: edge.relationType,
          weight: edge.weight,
        });
      }
    }
  }

  const memoryToComponent = new Map<string, number>();
  for (let i = 0; i < components.length; i++) {
    for (const id of components[i].memoryIds) {
      memoryToComponent.set(id, i);
    }
  }

  const clusters: ClusterInfo[] = [];
  const nodeParent = new Map<string, string>();

  // Cluster connected components with 3+ members
  for (let i = 0; i < components.length; i++) {
    const comp = components[i];
    if (comp.memoryIds.length < MIN_CLUSTER_SIZE) continue;

    const members = comp.memoryIds.map(id => store.get(id)).filter(Boolean) as Memory[];
    if (members.length < MIN_CLUSTER_SIZE) continue;

    const label = getDominantTag(members, true);
    const trimTag = getDominantTrimTag(members);
    const avgStrength = members.reduce((sum, m) => sum + m.strength, 0) / members.length;
    const clusterId = 'cluster-' + label.replace(/[^a-z0-9]/gi, '-').toLowerCase() + '-' + i;

    clusters.push({
      id: clusterId,
      label,
      memberCount: members.length,
      avgStrength: Math.round(avgStrength * 100) / 100,
      dominantTrimTag: trimTag,
    });

    for (const id of comp.memoryIds) {
      nodeParent.set(id, clusterId);
    }
  }

  // Orphan memories: group by custom tag if 3+ share one
  const orphans = allMemories.filter(m => !memoryToComponent.has(m.id));
  const orphansByTag = new Map<string, Memory[]>();
  for (const mem of orphans) {
    const customTags = getCustomTags(mem.tags);
    for (const tag of customTags) {
      const list = orphansByTag.get(tag) || [];
      list.push(mem);
      orphansByTag.set(tag, list);
    }
  }

  const assignedOrphans = new Set<string>();
  for (const [tag, members] of orphansByTag) {
    const unassigned = members.filter(m => !assignedOrphans.has(m.id));
    if (unassigned.length < MIN_CLUSTER_SIZE) continue;

    const trimTag = getDominantTrimTag(unassigned);
    const avgStrength = unassigned.reduce((sum, m) => sum + m.strength, 0) / unassigned.length;
    const clusterId = 'cluster-orphan-' + tag.replace(/[^a-z0-9]/gi, '-').toLowerCase();

    clusters.push({
      id: clusterId,
      label: tag,
      memberCount: unassigned.length,
      avgStrength: Math.round(avgStrength * 100) / 100,
      dominantTrimTag: trimTag,
    });

    for (const mem of unassigned) {
      nodeParent.set(mem.id, clusterId);
      assignedOrphans.add(mem.id);
    }
  }

  const nodes: ClusteredNode[] = allMemories.map(mem => ({
    id: mem.id,
    content: mem.content,
    tags: mem.tags,
    strength: mem.strength,
    valence: mem.valence,
    memoryType: mem.memoryType,
    createdAt: mem.createdAt,
    accessCount: mem.accessCount,
    visualWeight: computeVisualWeight(store, mem.id),
    parent: nodeParent.get(mem.id) || null,
  }));

  return { nodes, clusters, edges: allEdges };
}

// --- semantic clustering: spherical k-means over embeddings ---------------
// Connected-components grouping produced one 893-memory "forgeframe" blob that
// swallowed unrelated topics. This clusters by MEANING (the nomic vectors), so
// memories group by what they're actually about — forgeframe splits into real
// sub-topics; career / distillery / reframed separate cleanly.
function _topicTag(raw: string): string | null {
  let t = raw;
  if (/^source:/.test(t)) t = t.slice(7);                 // source:distillery -> distillery
  if (/^(session|email|agent|src|file|source-type):/.test(t)) return null; // id-ish, not a topic
  if (/[0-9a-f]{8,}/i.test(t) || /^\d/.test(t)) return null;               // hex/numeric ids
  if (t.length < 2) return null;
  return t.replace(/[:_]/g, '-');
}
function _topCustomTags(members: Memory[], n: number): string[] {
  const freq = new Map<string, number>();
  for (const m of members) for (const raw of getCustomTags(m.tags)) {
    const t = _topicTag(raw); if (t) freq.set(t, (freq.get(t) || 0) + 1);
  }
  return [...freq.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([t]) => t);
}

export function computeSemanticClusters(store: MemoryStore, withinIds?: string[]): ClusteredGraph {
  const idFilter = withinIds && withinIds.length ? new Set(withinIds) : null;
  let allMemories = store.getRecent(10000);
  if (idFilter) allMemories = allMemories.filter((m) => idFilter.has(m.id));
  const allEdges: ClusteredGraph['edges'] = [];
  const edgeIds = new Set<string>();
  for (const mem of allMemories) {
    for (const edge of store.getEdges(mem.id)) {
      if (!edgeIds.has(edge.id) && (!idFilter || (idFilter.has(edge.sourceId) && idFilter.has(edge.targetId)))) {
        edgeIds.add(edge.id);
        allEdges.push({ id: edge.id, source: edge.sourceId, target: edge.targetId, relationType: edge.relationType, weight: edge.weight });
      }
    }
  }

  let embs = store.getAllEmbeddings();
  if (idFilter) embs = embs.filter((e) => idFilter.has(e.id));
  // fall back to the old grouping if there isn't enough embedded data
  if (!idFilter && embs.length < 60) return computeClusters(store);
  // Recursing into a region whose members are mostly un-embedded (tag blobs):
  // sub-cluster by topic tags instead of vectors. The parent's identity tag is
  // whatever is most common across the subset — exclude it, group by the next.
  if (idFilter && embs.length < 20) {
    const freq = new Map<string, number>();
    for (const m of allMemories) for (const raw of getCustomTags(m.tags)) {
      const t = _topicTag(raw); if (t) freq.set(t, (freq.get(t) || 0) + 1);
    }
    const parentTag = [...freq.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
    const byTag = new Map<string, Memory[]>();
    for (const m of allMemories) {
      let key = 'scattered';
      for (const raw of getCustomTags(m.tags)) {
        const t = _topicTag(raw);
        if (t && t !== parentTag) { key = t; break; }
      }
      const arr = byTag.get(key) || []; arr.push(m); byTag.set(key, arr);
    }
    const clusters: ClusteredGraph['clusters'] = [];
    const parentOf = new Map<string, string>();
    const misc: Memory[] = [];
    for (const [tag, members] of byTag) {
      if (tag === 'scattered' || members.length < 3) { misc.push(...members); continue; }
      const cid = 'cluster-sub-' + tag;
      clusters.push({ id: cid, label: tag, memberCount: members.length,
        avgStrength: members.reduce((a, m) => a + m.strength, 0) / members.length,
        dominantTrimTag: getDominantTrimTag(members) });
      for (const m of members) parentOf.set(m.id, cid);
    }
    if (misc.length) {
      const cid = 'cluster-sub-misc';
      clusters.push({ id: cid, label: 'scattered', memberCount: misc.length,
        avgStrength: misc.reduce((a, m) => a + m.strength, 0) / misc.length,
        dominantTrimTag: getDominantTrimTag(misc) });
      for (const m of misc) parentOf.set(m.id, cid);
    }
    const nodes: ClusteredGraph['nodes'] = allMemories.map((mem) => ({
      id: mem.id, content: mem.content, tags: mem.tags, strength: mem.strength, valence: mem.valence,
      memoryType: mem.memoryType, createdAt: mem.createdAt, accessCount: mem.accessCount,
      visualWeight: computeVisualWeight(store, mem.id), parent: parentOf.get(mem.id) || null,
    }));
    return { nodes, clusters, edges: allEdges };
  }

  const dim = embs[0].embedding.length;
  const vecs: Array<{ id: string; v: Float32Array }> = embs.map((e) => {
    const v = new Float32Array(e.embedding.length);
    let n = 0; for (let j = 0; j < e.embedding.length; j++) n += e.embedding[j] * e.embedding[j];
    n = Math.sqrt(n) || 1; for (let j = 0; j < e.embedding.length; j++) v[j] = e.embedding[j] / n;
    return { id: e.id, v };
  });

  const k = idFilter
    ? Math.min(12, Math.max(4, Math.round(Math.sqrt(vecs.length / 3))))
    : Math.min(30, Math.max(10, Math.round(Math.sqrt(vecs.length / 2))));
  const centroids: Float32Array[] = [];
  for (let c = 0; c < k; c++) centroids.push(Float32Array.from(vecs[Math.floor((c * vecs.length) / k)].v));
  const assign = new Int32Array(vecs.length);
  for (let iter = 0; iter < 14; iter++) {
    for (let i = 0; i < vecs.length; i++) {
      let best = 0, bs = -2; const v = vecs[i].v;
      for (let c = 0; c < k; c++) { const cv = centroids[c]; let d = 0; for (let j = 0; j < dim; j++) d += cv[j] * v[j]; if (d > bs) { bs = d; best = c; } }
      assign[i] = best;
    }
    const sums: Float64Array[] = Array.from({ length: k }, () => new Float64Array(dim));
    const cnt = new Int32Array(k);
    for (let i = 0; i < vecs.length; i++) { const c = assign[i]; cnt[c]++; const s = sums[c], v = vecs[i].v; for (let j = 0; j < dim; j++) s[j] += v[j]; }
    for (let c = 0; c < k; c++) { if (!cnt[c]) continue; const s = sums[c]; let n = 0; for (let j = 0; j < dim; j++) n += s[j] * s[j]; n = Math.sqrt(n) || 1; const cv = centroids[c]; for (let j = 0; j < dim; j++) cv[j] = s[j] / n; }
  }

  const idToCluster = new Map<string, number>();
  vecs.forEach((v, i) => idToCluster.set(v.id, assign[i]));

  const clusters: ClusterInfo[] = [];
  const nodeParent = new Map<string, string>();
  const byCluster = new Map<string, Memory[]>();
  const usedLabels = new Map<string, number>();

  // embedded → k-means cluster; non-embedded → dominant-tag bucket
  for (const mem of allMemories) {
    let cid: string;
    const c = idToCluster.get(mem.id);
    if (c !== undefined) cid = 'cluster-sem-' + c;
    else cid = 'cluster-tag-' + (getDominantTag([mem], true) || 'misc').replace(/[^a-z0-9]/gi, '-').toLowerCase();
    nodeParent.set(mem.id, cid);
    (byCluster.get(cid) || byCluster.set(cid, []).get(cid)!).push(mem);
  }

  for (const [cid, members] of byCluster) {
    if (members.length < 5) { for (const m of members) nodeParent.set(m.id, 'cluster-sem-misc'); continue; }
    const top = _topCustomTags(members, 2);
    let label = top[0] || getDominantTag(members, true) || 'memories';
    // disambiguate identical primary labels with the secondary tag
    const seen = usedLabels.get(label) || 0;
    if (seen > 0 && top[1]) label = top[0] + ' · ' + top[1];
    usedLabels.set(top[0] || label, seen + 1);
    const avgStrength = members.reduce((s, m) => s + m.strength, 0) / members.length;
    clusters.push({ id: cid, label, memberCount: members.length, avgStrength: Math.round(avgStrength * 100) / 100, dominantTrimTag: getDominantTrimTag(members) });
  }
  // sweep the too-small remainder into one bucket
  const miscMembers = allMemories.filter((m) => nodeParent.get(m.id) === 'cluster-sem-misc');
  if (miscMembers.length) clusters.push({ id: 'cluster-sem-misc', label: 'scattered', memberCount: miscMembers.length, avgStrength: 0.3, dominantTrimTag: getDominantTrimTag(miscMembers) });

  const nodes: ClusteredNode[] = allMemories.map((mem) => ({
    id: mem.id, content: mem.content, tags: mem.tags, strength: mem.strength, valence: mem.valence,
    memoryType: mem.memoryType, createdAt: mem.createdAt, accessCount: mem.accessCount,
    visualWeight: computeVisualWeight(store, mem.id), parent: nodeParent.get(mem.id) || null,
  }));

  return { nodes, clusters, edges: allEdges };
}
