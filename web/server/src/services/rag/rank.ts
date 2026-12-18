import { Worker, workerData, parentPort } from 'node:worker_threads';
import { cosineScoreAt } from './pure.ts';

interface Input {
  vectors: Float32Array;
  offsets: Int32Array;
  query: Float32Array;
  topK: number;
  minScore: number;
}

type Match = { index: number; score: number };

// 同分时保持原始索引顺序。堆顶是当前保留项中最差的一项。
function compare(a: Match, b: Match) {
  return a.score - b.score || b.index - a.index;
}

export function rank(input: Input): Match[] {
  const { query, offsets, vectors, minScore, topK } = input;
  if (topK <= 0) return [];
  const norm = Math.sqrt(query.reduce((sum, n) => sum + n * n, 0)) || 1;
  const heap: Match[] = [];
  for (let index = 0; index < offsets.length; index++) {
    const offset = offsets[index];
    if (offset < 0 || offset + query.length > vectors.length) continue;
    const score = cosineScoreAt(vectors, offset, query, query.length, norm);
    if (score < minScore || !Number.isFinite(score)) continue;
    if (heap.length < topK) {
      let slot = heap.length;
      const item = { score, index };
      while (slot > 0) {
        const parent = (slot - 1) >> 1;
        if (compare(heap[parent], item) <= 0) break;
        heap[slot] = heap[parent];
        slot = parent;
      }
      heap[slot] = item;
    } else if (score > heap[0].score) {
      let slot = 0;
      const item = { score, index };
      while (2 * slot + 1 < heap.length) {
        let child = 2 * slot + 1;
        if (child + 1 < heap.length && compare(heap[child + 1], heap[child]) < 0) child++;
        if (compare(item, heap[child]) <= 0) break;
        heap[slot] = heap[child];
        slot = child;
      }
      heap[slot] = item;
    }
  }
  return heap.sort((a, b) => compare(b, a));
}

if (workerData?.flymdRank && parentPort) parentPort.postMessage(rank(workerData.flymdRank));

export async function rankIndex(input: Input): Promise<Match[]> {
  if (input.vectors.length < 4_000_000) return rank(input);
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: { flymdRank: input } });
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', code => { if (code !== 0) reject(new Error('向量检索线程异常退出')); });
  });
}
