/**
 * Construal radius — bounded-radius neighbor-averaging operator.
 *
 * Theoretical anchor: Castanheira et al. (2026) sVGC, extending Ho et al.
 * (2022) value-guided construal with a spotlight-attention kernel of fixed
 * Manhattan radius. Here, the radius is parameterized: top-K direct
 * neighbors by edge weight, expanded N hops out.
 *
 * Used at multiple surfaces (Memory Space slider, Cockpit Wave B Task 2b UI,
 * forgeframe handoff CLI --neighbor-hops, future Loom widen action). Pure
 * functions only — no I/O, no DOM, no Cytoscape coupling. Server-side and
 * client-side mirrors share the same operator.
 */

export type ConstrualMode = 'acting' | 'reflecting';

export interface GraphEdge {
  source: string;
  target: string;
  weight: number;
}

export function defaultsForMode(mode: ConstrualMode): { topK: number; hops: number } {
  if (mode === 'reflecting') return { topK: 20, hops: 2 };
  return { topK: 5, hops: 1 };
}

export function hopsForZoom(zoom: number): number {
  if (zoom < 1.0) return 2;
  return 1;
}

export function topKForZoom(zoom: number, configuredTopK: number): number {
  if (zoom >= 2.5) return Math.min(configuredTopK, 3);
  return configuredTopK;
}

export function computeNeighborhood(
  edges: GraphEdge[],
  focusId: string,
  topK: number,
  hops: number,
): Set<string> {
  const result = new Set<string>();
  const visited = new Set<string>([focusId]);
  let frontier = new Set<string>([focusId]);

  for (let h = 0; h < hops; h++) {
    const nextFrontier = new Set<string>();
    for (const nodeId of frontier) {
      const adjacent: { neighbor: string; weight: number }[] = [];
      for (const edge of edges) {
        let neighbor: string | null = null;
        if (edge.source === nodeId) neighbor = edge.target;
        else if (edge.target === nodeId) neighbor = edge.source;
        if (neighbor !== null && !visited.has(neighbor)) {
          adjacent.push({ neighbor, weight: edge.weight });
        }
      }
      adjacent.sort((a, b) => b.weight - a.weight);
      const take = Math.min(topK, adjacent.length);
      for (let i = 0; i < take; i++) {
        const n = adjacent[i].neighbor;
        if (!visited.has(n)) {
          result.add(n);
          visited.add(n);
          nextFrontier.add(n);
        }
      }
    }
    frontier = nextFrontier;
    if (frontier.size === 0) break;
  }
  return result;
}
