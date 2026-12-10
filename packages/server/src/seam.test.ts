import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { getSeam, applySeam, SEAM_WITHHELD, SEAM_SHAPE_PREFIX } from './seam.js';

const ORIGINAL_SEAM = process.env.FORGEFRAME_SEAM;

function setSeam(value: string | undefined): void {
  if (value === undefined) {
    delete process.env.FORGEFRAME_SEAM;
  } else {
    process.env.FORGEFRAME_SEAM = value;
  }
}

beforeEach(() => setSeam(undefined));
afterAll(() => setSeam(ORIGINAL_SEAM));

describe('getSeam', () => {
  it('fails closed to frontier when FORGEFRAME_SEAM is unset', () => {
    expect(getSeam()).toBe('frontier');
  });

  it('fails closed to frontier on empty string', () => {
    setSeam('');
    expect(getSeam()).toBe('frontier');
  });

  it('fails closed to frontier on garbage values', () => {
    for (const garbage of ['SOVEREIGN', 'Sovereign', 'sovereign ', 'local', 'true', '1']) {
      setSeam(garbage);
      expect(getSeam()).toBe('frontier');
    }
  });

  it('returns sovereign only for the exact string', () => {
    setSeam('sovereign');
    expect(getSeam()).toBe('sovereign');
  });

  it('returns frontier when explicitly set', () => {
    setSeam('frontier');
    expect(getSeam()).toBe('frontier');
  });
});

describe('applySeam', () => {
  const fixtures = () => [
    { id: 'pub', content: 'public content', tags: ['a'], sensitivity: 'public' },
    { id: 'sen', content: 'sensitive content', tags: ['b'], sensitivity: 'sensitive' },
    { id: 'loc', content: 'local-only content', tags: ['c'], sensitivity: 'local-only' },
    { id: 'nul', content: 'untagged content', tags: ['d'], sensitivity: null as string | null },
  ];

  it('sovereign: returns everything unchanged, including local-only', () => {
    setSeam('sovereign');
    const input = fixtures();
    const out = applySeam(input);
    expect(out).toEqual(input);
    expect(out.map((m) => m.id)).toEqual(['pub', 'sen', 'loc', 'nul']);
  });

  it('frontier: removes local-only entirely — no stub', () => {
    setSeam('frontier');
    const out = applySeam(fixtures());
    expect(out.map((m) => m.id)).toEqual(['pub', 'sen', 'nul']);
    expect(JSON.stringify(out)).not.toContain('local-only content');
  });

  it('frontier: unset env behaves identically (fail closed)', () => {
    const out = applySeam(fixtures());
    expect(out.map((m) => m.id)).toEqual(['pub', 'sen', 'nul']);
  });

  it('frontier: redacts sensitive content but keeps id/tags/score/metadata', () => {
    setSeam('frontier');
    const input = [{
      id: 'sen',
      content: 'the secret',
      tags: ['x', 'y'],
      score: 0.9,
      metadata: { k: 'v' },
      sensitivity: 'sensitive',
    }];
    const [out] = applySeam(input);
    expect(out.content).toBe(SEAM_WITHHELD);
    expect(out.content).toBe('[withheld at frontier seam: sensitive]');
    expect(out.id).toBe('sen');
    expect(out.tags).toEqual(['x', 'y']);
    expect(out.score).toBe(0.9);
    expect(out.metadata).toEqual({ k: 'v' });
  });

  it('frontier: strips embedding from sensitive rows', () => {
    setSeam('frontier');
    const input = [{
      id: 'sen',
      content: 'the secret',
      sensitivity: 'sensitive',
      embedding: [0.1, 0.2, 0.3],
    }];
    const [out] = applySeam(input);
    expect('embedding' in out).toBe(false);
  });

  it('frontier: does not mutate the caller\'s sensitive row', () => {
    setSeam('frontier');
    const row = { id: 'sen', content: 'the secret', sensitivity: 'sensitive' };
    applySeam([row]);
    expect(row.content).toBe('the secret');
  });

  it('frontier: public passes through unchanged', () => {
    setSeam('frontier');
    const row = { id: 'pub', content: 'hello', sensitivity: 'public', embedding: [1, 2] };
    const [out] = applySeam([row]);
    expect(out).toBe(row);
    expect(out.content).toBe('hello');
  });

  it('frontier: null/undefined sensitivity is treated as public for reads', () => {
    setSeam('frontier');
    const rows = [
      { id: 'n', content: 'no tier', sensitivity: null },
      { id: 'u', content: 'no field' } as { id: string; content: string; sensitivity?: string },
    ];
    const out = applySeam(rows);
    expect(out.map((m) => m.content)).toEqual(['no tier', 'no field']);
  });

  it('frontier: empty input stays empty', () => {
    setSeam('frontier');
    expect(applySeam([])).toEqual([]);
  });

  // --- shape, not texture: locally-authored frontierGist ---

  it('frontier: serves the shape when a sensitive row has a frontierGist', () => {
    setSeam('frontier');
    const input = [{
      id: 'sen',
      content: 'salary was $187,432 and the recruiter is Jane Doe',
      tags: ['career'],
      sensitivity: 'sensitive',
      frontierGist: 'a compensation detail on an active pipeline role',
    }];
    const [out] = applySeam(input);
    expect(out.content).toBe(`${SEAM_SHAPE_PREFIX}a compensation detail on an active pipeline role`);
    // texture never crosses
    expect(out.content).not.toContain('187,432');
    expect(out.content).not.toContain('Jane Doe');
    // raw gist field is dropped from the wire (only the projection remains)
    expect('frontierGist' in out).toBe(false);
    expect(out.tags).toEqual(['career']);
  });

  it('frontier: fails closed to withhold when sensitive row has no gist', () => {
    setSeam('frontier');
    for (const gist of [undefined, null, '', '   ']) {
      const [out] = applySeam([{
        id: 'sen',
        content: 'the secret',
        sensitivity: 'sensitive',
        frontierGist: gist as string | null | undefined,
      }]);
      expect(out.content).toBe(SEAM_WITHHELD);
      expect('frontierGist' in out).toBe(false);
    }
  });

  it('frontier: strips embedding even when a shape is served', () => {
    setSeam('frontier');
    const [out] = applySeam([{
      id: 'sen',
      content: 'the secret',
      sensitivity: 'sensitive',
      frontierGist: 'a loose shape',
      embedding: [0.1, 0.2],
    }]);
    expect(out.content).toBe(`${SEAM_SHAPE_PREFIX}a loose shape`);
    expect('embedding' in out).toBe(false);
  });

  it('frontier: a gist on a local-only row never crosses — still invisible', () => {
    setSeam('frontier');
    const out = applySeam([{
      id: 'loc',
      content: 'local secret',
      sensitivity: 'local-only',
      frontierGist: 'tempting shape that must not leak',
    }]);
    expect(out).toEqual([]);
    expect(JSON.stringify(out)).not.toContain('tempting shape');
  });

  it('sovereign: passes frontierGist rows through untouched', () => {
    setSeam('sovereign');
    const input = [{
      id: 'sen',
      content: 'full texture',
      sensitivity: 'sensitive',
      frontierGist: 'the shape',
    }];
    expect(applySeam(input)).toEqual(input);
  });

  it('frontier: does not mutate the caller\'s row when serving a shape', () => {
    setSeam('frontier');
    const row = {
      id: 'sen',
      content: 'full texture',
      sensitivity: 'sensitive',
      frontierGist: 'the shape',
    };
    applySeam([row]);
    expect(row.content).toBe('full texture');
    expect(row.frontierGist).toBe('the shape');
  });
});
