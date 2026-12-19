import { describe, expect, it } from 'vitest';
import { validatorFor } from '../src/index.js';

/** Memory contracts (M2c). Vector payloads are generated here; the shared fixtures cover the vector-free ones. */
const vec = (n = 1024) => Array.from({ length: n }, (_, i) => (i === 0 ? 1 : 0));
const DOC = '0193f2c1-7b2a-7cc0-8f00-0000000000d1';
const SHA = 'a'.repeat(64);

describe('memory contracts', () => {
  const search = { query: 'how do we name branches', queryEmbedding: vec(), embeddingModel: 'BAAI/bge-large-en-v1.5', kinds: ['convention'], k: 10 };

  it('accepts a search request and rejects a crafted scope field (Review Focus 1)', () => {
    const v = validatorFor('MemorySearchRequest');
    expect(v(search), JSON.stringify(v.errors)).toBe(true);
    expect(v({ ...search, projectId: DOC })).toBe(false);
    expect(v({ ...search, scope: 'project' })).toBe(false);
  });

  it('rejects embeddings that are not exactly 1024-dimensional (Review Focus 4)', () => {
    const v = validatorFor('MemorySearchRequest');
    expect(v({ ...search, queryEmbedding: vec(1023) })).toBe(false);
    expect(v({ ...search, queryEmbedding: vec(1025) })).toBe(false);
    expect(v({ ...search, k: 51 })).toBe(false);
    expect(v({ ...search, query: '' })).toBe(false);
  });

  it('accepts a chunk upsert; rejects a wrong-dimension chunk and an empty chunk list', () => {
    const v = validatorFor('MemoryChunksUpsert');
    const chunk = { ordinal: 0, content: '# Branches\nfeature/AE-n-slug', tokenCount: 9, embedding: vec() };
    const body = { documentId: DOC, contentSha256: SHA, embeddingModel: 'BAAI/bge-large-en-v1.5', chunks: [chunk] };
    expect(v(body), JSON.stringify(v.errors)).toBe(true);
    expect(v({ ...body, chunks: [{ ...chunk, embedding: vec(512) }] })).toBe(false);
    expect(v({ ...body, chunks: [] })).toBe(false);
    expect(v({ ...body, contentSha256: 'xyz' })).toBe(false);
  });

  it('accepts a search response with hits and pinned documents', () => {
    const v = validatorFor('MemorySearchResponse');
    const res = {
      hits: [{ chunkId: DOC, documentId: DOC, scope: 'project', kind: 'adr', title: 'ADR-1', content: 'Use Postgres', score: 0.03 }],
      pinned: [{ documentId: DOC, scope: 'organization', kind: 'standard', title: 'Standards', bodyMd: '# Standards' }],
    };
    expect(v(res), JSON.stringify(v.errors)).toBe(true);
    expect(v({ ...res, hits: [{ ...res.hits[0], scope: 'galaxy' }] })).toBe(false);
  });
});
