/**
 * @forgeframe/memory — NREM Dream Phase
 *
 * Cheap compression pass that runs when sleep pressure >= 20.
 * Orchestrates: Hebbian LTD maintenance, decay, cluster scan + dedup
 * proposals, emotional triage, and valence backfill.
 *
 * Each step is wrapped in try/catch so one failure cannot abort the cycle.
 */

import type { MemoryStore } from './store.js';
import type { HebbianEngine } from './hebbian.js';
import type { ConsolidationEngine } from './consolidation.js';
import type { Generator } from './generator.js';
import type { Memory } from './types.js';
import { findDuplicate } from './dedup.js';
import { runCommunityPass } from './dream-communities.js';
import { classifyValence } from './valence.js';
import { findGoneQuiet, type SilenceEntry } from './silence.js';
import { detectDrift, type DriftEntry } from './drift.js';

const PRUNE_THRESHOLD = 0.05;
const CALIBRATION_AGE_DAYS = 7;
const DECAY_FLOOR = 0.1;

/**
 * Per-node synaptic-scaling cap. When a node's total incident
 * non-constitutional edge weight exceeds this, its edges are multiplicatively
 * downscaled back to the cap. A small multiple of typical node degree —
 * lets structure grow up to the cap and only rescales hubs.
 */
const TARGET_NODE_TOTAL = 3.0;

export interface SourceCalibrationEntry {
  source: string;
  total: number;
  survived: number;
  survivalRate: number;
  flag: 'low' | 'high' | 'ok' | null;
}

export interface NremResult {
  duration: number;
  edgesPruned: number;
  nodesRescaled: number;
  decayApplied: boolean;
  clustersFound: number;
  communitiesFound?: number;
  communitiesNamed?: number;
  communityTagged?: number;
  dedupProposals: number;
  valenceBackfilled: number;
  sourceCalibration: SourceCalibrationEntry[];
  silence: SilenceEntry[];
  drift: DriftEntry[];
  errors: string[];
}

export class NremPhase {
  constructor(
    private store: MemoryStore,
    private hebbian: HebbianEngine,
    private consolidation: ConsolidationEngine,
    private generator: Generator | null = null,
  ) {}

  async run(): Promise<NremResult> {
    const start = Date.now();
    const result: NremResult = {
      duration: 0,
      edgesPruned: 0,
      nodesRescaled: 0,
      decayApplied: false,
      clustersFound: 0,
      dedupProposals: 0,
      valenceBackfilled: 0,
      sourceCalibration: [],
      silence: [],
      drift: [],
      errors: [],
    };

    // Step 1: Hebbian maintenance — LTD pass + prune weak edges
    try {
      const pruned = this._runLtdMaintenance();
      result.edgesPruned = pruned;
    } catch (e) {
      result.errors.push(`hebbian: ${(e as Error).message}`);
    }

    // Step 2: Synaptic scaling — per-node edge normalization (homeostatic
    // plasticity). Runs after LTD, before cluster scan. Caps per-node total
    // incident non-constitutional edge weight so no node hoards edge mass.
    try {
      result.nodesRescaled = this._runSynapticScaling();
    } catch (e) {
      result.errors.push(`synaptic: ${(e as Error).message}`);
    }

    // Step 3: Decay pass
    try {
      this.store.applyDecay();
      result.decayApplied = true;
    } catch (e) {
      result.errors.push(`decay: ${(e as Error).message}`);
    }

    // Step 4: Cluster scan + dedup proposals
    try {
      const clusters = this.consolidation.findCandidateClusters();
      result.clustersFound = clusters.length;

      let dedupCount = 0;
      for (const cluster of clusters) {
        // Emotional triage: bump priority if any member is charged
        // (reflected in dedupProposals count — charged clusters processed first)
        const hasCharged = cluster.memoryIds.some((id) => {
          const mem = this.store.get(id);
          return mem?.valence === 'charged';
        });

        // Scan within cluster for near-duplicates
        const seen = new Set<string>();
        for (const id of cluster.memoryIds) {
          if (seen.has(id)) continue;
          const mem = this.store.get(id);
          if (!mem) continue;

          const dup = findDuplicate(this.store, mem.content);
          if (dup && dup.id !== mem.id && cluster.memoryIds.includes(dup.id)) {
            seen.add(id);
            seen.add(dup.id);
            dedupCount++;
          }
        }

        // If cluster has charged memories, add an extra proposal slot
        // (priority signal — logged but actual scheduling is external)
        if (hasCharged) {
          dedupCount++;
        }
      }
      result.dedupProposals = dedupCount;
    } catch (e) {
      result.errors.push(`clusters: ${(e as Error).message}`);
    }

    // Step: communities — the GraphRAG move. Hierarchy inside the giant
    // component: label-prop communities, generator-named, members tagged,
    // summaries written as first-class memories. FORGEFRAME_DREAM_COMMUNITIES=0 disables.
    if (process.env.FORGEFRAME_DREAM_COMMUNITIES !== '0') {
      try {
        const cp = await runCommunityPass(this.store, this.generator ?? null);
        result.communitiesFound = cp.communitiesFound;
        result.communitiesNamed = cp.named;
        result.communityTagged = cp.tagged;
        for (const er of cp.errors) result.errors.push(`communities: ${er}`);
      } catch (e) {
        result.errors.push(`communities: ${(e as Error).message}`);
      }
    }

    // Step 5: Valence backfill
    try {
      const backfilled = await this._backfillValence();
      result.valenceBackfilled = backfilled;
    } catch (e) {
      result.errors.push(`valence: ${(e as Error).message}`);
    }

    // Step 6: Source calibration — survival audit for external source organs
    try {
      result.sourceCalibration = this._computeSourceCalibration();
    } catch (e) {
      result.errors.push(`calibration: ${(e as Error).message}`);
    }

    // Step 7: Silence detection — tag domains that went dark
    try {
      result.silence = findGoneQuiet(this.store);
    } catch (e) {
      result.errors.push(`silence: ${(e as Error).message}`);
    }

    // Step 8: Drift detection — belief structure shifting over time
    try {
      result.drift = detectDrift(this.store);
    } catch (e) {
      result.errors.push(`drift: ${(e as Error).message}`);
    }

    result.duration = Date.now() - start;
    return result;
  }

  /**
   * Standalone LTD maintenance pass.
   * Weakens all non-constitutional edges by the LTD decrement and prunes
   * those that fall below the threshold.
   * Returns the count of pruned edges.
   */
  private _runLtdMaintenance(): number {
    // Access all edges via internal DB — consistent with consolidation.ts pattern
    const db = (this.store as any)['_db'];
    const rows = db.prepare(
      'SELECT * FROM memory_edges',
    ).all() as Array<{
      id: string;
      source_id: string;
      target_id: string;
      weight: number;
      relation_type: string;
      last_hebbian_at: number | null;
    }>;

    let pruned = 0;
    // Time-based LTD (2026-08-06): decrement scales with DAYS since the edge
    // was last touched (hebbian bump, recall traversal, or prior LTD pass —
    // self-stamping is correct: the next pass sees ~minutes elapsed and
    // applies ~nothing). The 2026-08-05 dream storm ran a flat 0.02/pass 85
    // times in 36h and massacred 12k edges; never again.
    const LTD_RATE_PER_DAY = 0.03;
    const nowMs = Date.now();

    for (const row of rows) {
      // Skip constitutional edges (principle/voice on either end)
      const source = this.store.get(row.source_id);
      const target = this.store.get(row.target_id);
      if (!source || !target) continue;

      const isConstitutional =
        source.tags.some((t) => t === 'principle' || t === 'voice') ||
        target.tags.some((t) => t === 'principle' || t === 'voice');
      if (isConstitutional) continue;

      const lastTouch = row.last_hebbian_at ?? (row as any).created_at ?? nowMs - 86400000;
      const days = Math.min(14, Math.max(0, (nowMs - lastTouch) / 86400000));
      if (days < 0.05) continue;  // touched within ~an hour — leave it
      const newWeight = row.weight - LTD_RATE_PER_DAY * days;
      if (newWeight < PRUNE_THRESHOLD) {
        this.store.deleteEdge(row.id);
        pruned++;
      } else {
        this.store.updateEdgeWeight(row.id, newWeight);
      }
    }

    return pruned;
  }

  /**
   * Per-node synaptic scaling (homeostatic plasticity), complementary to LTD.
   * LTD is temporal ("unused fades"); this is spatial ("no node hoards").
   *
   * For each node, sum the weights of its incident NON-constitutional edges.
   * If that total exceeds TARGET_NODE_TOTAL, multiply every one of those edges
   * by (TARGET_NODE_TOTAL / total) — downscale-only-over-cap. This caps a hub's
   * absolute edge mass while preserving the RELATIVE ordering of its edges
   * (multiplicative), and never renormalizes to a constant (so the LTD decay
   * signal survives). Constitutional edges (principle/voice on either endpoint,
   * mirroring the LTD exemption) are never scaled and never counted.
   *
   * "Incident" means all edges touching the node (both as source and target) —
   * edges are undirected for weight purposes here, consistent with LTD.
   * Returns the count of nodes whose edges were rescaled.
   */
  private _runSynapticScaling(): number {
    // Access all edges via internal DB — consistent with _runLtdMaintenance.
    const db = (this.store as any)['_db'];
    const rows = db.prepare(
      'SELECT id, source_id, target_id, weight FROM memory_edges',
    ).all() as Array<{
      id: string;
      source_id: string;
      target_id: string;
      weight: number;
    }>;

    // Shared mutable edge state so both endpoints see the same live weight
    // (an edge scaled while processing one node is up-to-date for the other).
    type EdgeState = { id: string; weight: number };
    const incident = new Map<string, EdgeState[]>();

    for (const row of rows) {
      const source = this.store.get(row.source_id);
      const target = this.store.get(row.target_id);
      if (!source || !target) continue;

      // Skip constitutional edges: principle/voice on either endpoint.
      const isConstitutional =
        source.tags.some((t) => t === 'principle' || t === 'voice') ||
        target.tags.some((t) => t === 'principle' || t === 'voice');
      if (isConstitutional) continue;

      const state: EdgeState = { id: row.id, weight: row.weight };
      const forSource = incident.get(row.source_id);
      if (forSource) forSource.push(state);
      else incident.set(row.source_id, [state]);
      const forTarget = incident.get(row.target_id);
      if (forTarget) forTarget.push(state);
      else incident.set(row.target_id, [state]);
    }

    let rescaled = 0;
    for (const edges of incident.values()) {
      let total = 0;
      for (const e of edges) total += e.weight;
      if (total <= TARGET_NODE_TOTAL) continue;

      const factor = TARGET_NODE_TOTAL / total;
      for (const e of edges) {
        e.weight *= factor;
        this.store.updateEdgeWeight(e.id, e.weight);
      }
      rescaled++;
    }

    return rescaled;
  }

  /**
   * Reclassify memories that were saved with the default 'neutral' valence
   * and may actually carry emotional weight.
   * Only runs when a generator is available.
   * Returns the count of memories reclassified.
   */
  private async _backfillValence(): Promise<number> {
    if (!this.generator) return 0;

    const db = (this.store as any)['_db'];
    const rows = db.prepare(`
      SELECT * FROM memories
      WHERE valence = 'neutral'
      AND tags NOT LIKE '%"principle"%'
      AND tags NOT LIKE '%"voice"%'
      ORDER BY created_at DESC
      LIMIT 50
    `).all() as any[];

    if (rows.length === 0) return 0;

    const rowToMemory = (this.store as any)['_rowToMemory'].bind(this.store) as (row: any) => Memory;

    let backfilled = 0;
    for (const row of rows) {
      try {
        const mem = rowToMemory(row);
        const valence = await classifyValence(mem.content, this.generator, mem.tags);
        if (valence !== 'neutral') {
          db.prepare('UPDATE memories SET valence = ? WHERE id = ?').run(valence, mem.id);
          backfilled++;
        }
      } catch {
        // Skip individual failures — don't abort the batch
      }
    }

    return backfilled;
  }

  /**
   * Compute survival rates for memories from external sources.
   * Queries memories older than 7 days that have a source-identifying tag
   * (e.g. 'source:distillery', 'source:hermes'). A memory "survived" if
   * its strength is above the decay floor AND it has been accessed at least once.
   *
   * Flags:
   *   - 'low' if survival < 30% (source threshold may be too permissive)
   *   - 'high' if survival > 80% (source threshold may be too conservative)
   *   - 'ok' otherwise
   *   - null if sample too small (< 5 memories)
   */
  private _computeSourceCalibration(): SourceCalibrationEntry[] {
    const db = (this.store as any)['_db'];
    const ageCutoff = Date.now() - CALIBRATION_AGE_DAYS * 86_400_000;

    // Find all distinct source:* tags in the database
    const tagRows = db.prepare(`
      SELECT DISTINCT tags FROM memories
      WHERE created_at < ?
      AND tags LIKE '%"source:%'
    `).all(ageCutoff) as Array<{ tags: string }>;

    // Extract unique source tags
    const sourceTags = new Set<string>();
    for (const row of tagRows) {
      const tags: string[] = JSON.parse(row.tags);
      for (const tag of tags) {
        if (tag.startsWith('source:')) sourceTags.add(tag);
      }
    }

    const entries: SourceCalibrationEntry[] = [];

    for (const sourceTag of sourceTags) {
      const pattern = `%${JSON.stringify(sourceTag).slice(1, -1)}%`;

      const total = (db.prepare(`
        SELECT COUNT(*) as cnt FROM memories
        WHERE created_at < ? AND tags LIKE ?
      `).get(ageCutoff, pattern) as { cnt: number }).cnt;

      if (total === 0) continue;

      const survived = (db.prepare(`
        SELECT COUNT(*) as cnt FROM memories
        WHERE created_at < ? AND tags LIKE ?
        AND strength > ? AND access_count > 0
      `).get(ageCutoff, pattern, DECAY_FLOOR) as { cnt: number }).cnt;

      const survivalRate = Math.round((survived / total) * 100) / 100;

      let flag: SourceCalibrationEntry['flag'] = null;
      if (total >= 5) {
        if (survivalRate < 0.3) flag = 'low';
        else if (survivalRate > 0.8) flag = 'high';
        else flag = 'ok';
      }

      entries.push({
        source: sourceTag,
        total,
        survived,
        survivalRate,
        flag,
      });
    }

    return entries;
  }
}
