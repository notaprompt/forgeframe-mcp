import { describe, expect, test } from 'vitest';
import {
  defaultsForMode,
  hopsForZoom,
  topKForZoom,
  computeNeighborhood,
  type ConstrualMode,
  type GraphEdge,
} from './construal-radius.js';

describe('defaultsForMode', () => {
  test('acting mode returns sharp defaults (topK=5, hops=1)', () => {
    expect(defaultsForMode('acting')).toEqual({ topK: 5, hops: 1 });
  });

  test('reflecting mode returns diffuse defaults (topK=20, hops=2)', () => {
    expect(defaultsForMode('reflecting')).toEqual({ topK: 20, hops: 2 });
  });
});

describe('hopsForZoom', () => {
  test('zoomed out (zoom < 1.0) returns hops=2', () => {
    expect(hopsForZoom(0.5)).toBe(2);
  });

  test('zoomed out at exactly 0.99 returns hops=2', () => {
    expect(hopsForZoom(0.99)).toBe(2);
  });

  test('mid zoom (1.0 ≤ zoom < 2.5) returns hops=1', () => {
    expect(hopsForZoom(1.0)).toBe(1);
    expect(hopsForZoom(1.5)).toBe(1);
    expect(hopsForZoom(2.49)).toBe(1);
  });

  test('zoomed in (zoom ≥ 2.5) returns hops=1', () => {
    expect(hopsForZoom(2.5)).toBe(1);
    expect(hopsForZoom(3.0)).toBe(1);
  });
});

describe('topKForZoom', () => {
  test('zoomed in (zoom ≥ 2.5) clamps topK to 3', () => {
    expect(topKForZoom(3.0, 10)).toBe(3);
    expect(topKForZoom(2.5, 20)).toBe(3);
  });

  test('zoomed in does not raise topK below the clamp', () => {
    expect(topKForZoom(3.0, 2)).toBe(2);
  });

  test('not zoomed in returns configured topK unchanged', () => {
    expect(topKForZoom(1.5, 10)).toBe(10);
    expect(topKForZoom(0.5, 20)).toBe(20);
  });
});

describe('computeNeighborhood', () => {
  test('empty graph returns empty set', () => {
    const result = computeNeighborhood([], 'a', 5, 1);
    expect(result.size).toBe(0);
  });

  test('focus with no edges returns empty set', () => {
    const edges: GraphEdge[] = [
      { source: 'b', target: 'c', weight: 0.9 },
    ];
    const result = computeNeighborhood(edges, 'a', 5, 1);
    expect(result.size).toBe(0);
  });

  test('top-K=2 selects the two highest-weight neighbors at hops=1', () => {
    const edges: GraphEdge[] = [
      { source: 'focus', target: 'low', weight: 0.1 },
      { source: 'focus', target: 'mid', weight: 0.5 },
      { source: 'focus', target: 'high1', weight: 0.9 },
      { source: 'focus', target: 'high2', weight: 0.8 },
    ];
    const result = computeNeighborhood(edges, 'focus', 2, 1);
    expect(result).toEqual(new Set(['high1', 'high2']));
  });

  test('treats edges as undirected (target-side edges count too)', () => {
    const edges: GraphEdge[] = [
      { source: 'other', target: 'focus', weight: 0.7 },
    ];
    const result = computeNeighborhood(edges, 'focus', 5, 1);
    expect(result).toEqual(new Set(['other']));
  });

  test('does not include the focus node itself in the result', () => {
    const edges: GraphEdge[] = [
      { source: 'focus', target: 'a', weight: 0.5 },
    ];
    const result = computeNeighborhood(edges, 'focus', 5, 2);
    expect(result.has('focus')).toBe(false);
  });

  test('hops=2 expands top-K from each hop-1 neighbor', () => {
    const edges: GraphEdge[] = [
      { source: 'focus', target: 'a', weight: 0.9 },
      { source: 'a', target: 'b', weight: 0.8 },
      { source: 'b', target: 'c', weight: 0.7 },
    ];
    const result = computeNeighborhood(edges, 'focus', 5, 2);
    expect(result).toEqual(new Set(['a', 'b']));
  });

  test('hops=2 deduplicates neighbors reachable via multiple paths', () => {
    const edges: GraphEdge[] = [
      { source: 'focus', target: 'a', weight: 0.9 },
      { source: 'focus', target: 'b', weight: 0.8 },
      { source: 'a', target: 'shared', weight: 0.7 },
      { source: 'b', target: 'shared', weight: 0.6 },
    ];
    const result = computeNeighborhood(edges, 'focus', 5, 2);
    expect(result).toEqual(new Set(['a', 'b', 'shared']));
  });

  test('respects topK at each hop level (does not over-expand)', () => {
    const edges: GraphEdge[] = [
      { source: 'focus', target: 'a', weight: 0.9 },
      { source: 'a', target: 'a1', weight: 0.9 },
      { source: 'a', target: 'a2', weight: 0.8 },
      { source: 'a', target: 'a3', weight: 0.7 },
      { source: 'a', target: 'a4', weight: 0.6 },
    ];
    const result = computeNeighborhood(edges, 'focus', 2, 2);
    expect(result.has('a')).toBe(true);
    expect(result.has('a1')).toBe(true);
    expect(result.has('a2')).toBe(true);
    expect(result.has('a3')).toBe(false);
    expect(result.has('a4')).toBe(false);
  });
});

describe('integration: mode + zoom binding', () => {
  test('reflecting defaults flow through topK clamp under zoomed-in conditions', () => {
    const { topK, hops } = defaultsForMode('reflecting');
    const effectiveTopK = topKForZoom(3.0, topK);
    const effectiveHops = hopsForZoom(3.0);
    expect(effectiveTopK).toBe(3);
    expect(effectiveHops).toBe(1);
  });

  test('acting defaults at mid zoom remain at the mode defaults', () => {
    const { topK, hops } = defaultsForMode('acting');
    expect(topKForZoom(1.5, topK)).toBe(5);
    expect(hopsForZoom(1.5)).toBe(1);
    expect(hops).toBe(1);
  });
});
