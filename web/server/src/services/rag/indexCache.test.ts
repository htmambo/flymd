import { mkdtemp, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, expect } from 'vitest';
import { FileIndexReader, getIndexDir } from './service.js';
import { rank } from './rank.js';

it('并发请求复用同一索引，替换等长向量文件和元数据均会刷新缓存', async () => {
  const root = await mkdtemp(join(tmpdir(), 'flymd-rag-test-'));
  try {
    const dir = getIndexDir(root);
    await mkdir(dir, { recursive: true });
    const meta = { schemaVersion: 1, dims: 2, chunks: { a: { vectorOffset: 0 } } };
    const vecPath = join(dir, 'vectors.f32');
    const metaPath = join(dir, 'meta.json');
    await writeFile(metaPath, JSON.stringify(meta));
    await writeFile(vecPath, Float32Array.of(1, 0));
    const reader = new FileIndexReader();
    const [first, second] = await Promise.all([reader.load(root), reader.load(root)]);
    expect(first).toBeTruthy();
    expect(second).toBe(first);
    expect(await reader.load(root)).toBe(first);
    await writeFile(vecPath + '.next', Float32Array.of(0, 1));
    await rename(vecPath + '.next', vecPath);
    const updated = await reader.load(root);
    expect(updated?.vectors[1]).toBe(1);
    expect(first?.vectors[1]).toBe(0);
    await writeFile(metaPath, JSON.stringify({ ...meta, embeddingModel: 'new' }));
    expect((await reader.load(root))?.meta.embeddingModel).toBe('new');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('TopK 过滤无效偏移并按原顺序保留同分结果', () => {
  const input = {
    query: Float32Array.of(1, 0), vectors: Float32Array.of(0, 1, 1, 1, 1, 0),
    offsets: Int32Array.of(-1, 0, 2, 2, 4, 2, 5), topK: 3, minScore: 0,
  };
  expect(rank(input).map(item => item.index)).toEqual([4, 2, 3]);
  expect(rank({ ...input, minScore: 0.8 }).map(item => item.index)).toEqual([4]);
});
