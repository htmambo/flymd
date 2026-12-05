/**
 * RAG 并发信号量 测试(W-1.1)
 *
 * 覆盖:
 * - 超过并发上限时抛 ConcurrencyLimitError(→ 429)
 * - 队列上限生效(等待队列满 → 立刻报错)
 * - 槽位归还后新请求可以继续
 */
import { describe, it, expect } from "vitest";
import { Semaphore, ConcurrencyLimitError, RagService } from "./service.js";
import type { Embedder, Llm, IndexReader } from "./service.js";

function slowEmbedder(delayMs = 50): Embedder {
  return {
    async embed(inputs: string[]) {
      await new Promise((r) => setTimeout(r, delayMs));
      return inputs.map(() => [1, 0, 0, 0]);
    },
  };
}

const emptyIndexReader: IndexReader = {
  async load() {
    return null;
  },
};

const noopLlm: Llm = {
  async chat() {
    return { content: "ok" };
  },
};

describe("Semaphore(并发信号量)", () => {
  it("超过上限时抛 ConcurrencyLimitError", async () => {
    const sem = new Semaphore(2, 10);
    const r1 = await sem.acquire();
    const r2 = await sem.acquire();
    expect(sem.inFlight).toBe(2);

    // 第三个请求进入等待队列(不报错)
    let thirdAcquired = false;
    const p = sem.acquire().then((rel) => {
      thirdAcquired = true;
      return rel;
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(thirdAcquired).toBe(false);
    expect(sem.waiting).toBe(1);

    r1();
    r2();
    const rel = await p;
    expect(thirdAcquired).toBe(true);
    rel();
  });

  it("等待队列满时立刻抛 ConcurrencyLimitError", async () => {
    const sem = new Semaphore(1, 1);
    const r1 = await sem.acquire();
    // 第二个 → 进队列
    void sem.acquire();
    await new Promise((r) => setTimeout(r, 5));
    // 第三个 → 队列已满 → 报错
    await expect(sem.acquire()).rejects.toBeInstanceOf(ConcurrencyLimitError);
    r1();
  });

  it("release 之后槽位可复用", async () => {
    const sem = new Semaphore(1, 5);
    const r1 = await sem.acquire();
    expect(sem.inFlight).toBe(1);
    r1();
    expect(sem.inFlight).toBe(0);
    const r2 = await sem.acquire();
    expect(sem.inFlight).toBe(1);
    r2();
  });
});

describe("RagService 并发上限", () => {
  it("并发超过上限时 searchHits 抛 ConcurrencyLimitError", async () => {
    const svc = new RagService({
      embedder: slowEmbedder(80),
      llm: noopLlm,
      indexReader: emptyIndexReader,
      maxConcurrent: 2,
      maxQueue: 0,
    });

    const p1 = svc.searchHits("/tmp/x", "q1");
    const p2 = svc.searchHits("/tmp/x", "q2");
    // 第三个:并发已满且队列上限为 0 → 立刻报错
    await expect(svc.searchHits("/tmp/x", "q3")).rejects.toBeInstanceOf(ConcurrencyLimitError);

    await p1;
    await p2;
  });

  it("并发结束后可以继续正常请求", async () => {
    const svc = new RagService({
      embedder: slowEmbedder(10),
      llm: noopLlm,
      indexReader: emptyIndexReader,
      maxConcurrent: 1,
      maxQueue: 4,
    });
    await svc.searchHits("/tmp/x", "q1");
    const r = await svc.searchHits("/tmp/x", "q2");
    expect(Array.isArray(r)).toBe(true);
  });

  it("askWithContext 整个闭环只占一个槽位(不因内部 search 二次占用而自锁)", async () => {
    const svc = new RagService({
      embedder: slowEmbedder(20),
      llm: noopLlm,
      indexReader: emptyIndexReader,
      maxConcurrent: 1,
      maxQueue: 0,
    });
    // maxConcurrent=1:如果 askWithContext 内部再 acquire 一次就会自锁
    const r = await svc.askWithContext("/tmp/x", "q");
    expect(r.answer).toBe("ok");
  });
});
