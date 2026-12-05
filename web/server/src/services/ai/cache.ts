/**
 * AI 响应缓存服务
 *
 * - key 派生:短哈希(model + temperature + top_p + max_tokens + stop + n + user + messages)
 * - 存到 ai_response_cache 表(TTL 1h,可在 settings 覆盖)
 * - 只对**非流式**响应启用(流式 chunk 不能 cache)
 * - 启动时 registerDatabase 时关联 db,使用前必须 inject
 */
import type { DatabaseClient } from "../../db/database.js";
import { shortHash } from "../../utils/crypto.js";
import { env } from "../../config/env.js";
import type { ChatRequest, ChatResponse } from "./types.js";

const DEFAULT_TTL_SECONDS = 60 * 60; // 1h

export type CacheEntry = {
  responseJson: string;
  model: string;
  promptTokens: number;
  completionTokens: number;
};

/**
 * 派生 cache key:sha256(model|temp|top_p|max_tokens|stop|n|user|messages),取前 32 hex
 *
 * 影响输出的参数**全部**入键:
 *  - max_tokens:不同上限 → 输出长度不同,共享键会返回长度不符的结果
 *  - stop:不同停止序列 → 本应被截断的内容会被返回
 *  - n:候选数量不同 → 返回的 choices 数量不同
 *  - user:OpenAI 侧的端点标识,不同 user 的结果不应互串
 *
 * 序列化稳定性:
 *  - stop 可能是 string | string[]:数组**按元素 join**(保持原顺序,
 *    不排序 → ["A","B"] 与 ["B","A"] 不同键),分隔符用 \u0001,
 *    避免元素本身含分隔符造成歧义;
 *  - stop / user 加类型前缀("s:" 字符串 / "a:" 数组),使
 *    stop:"END" 与 stop:["END"] 不撞键(两者语义相近但形态不同,
 *    分开只是多一次未命中,共享则可能返回错误结果);
 *  - stop / user 为 undefined 时用固定占位串 "\u0000undef",
 *    与空字符串区分开(否则 stop:undefined 会与 stop:"" 同键);
 *  - user 的占位串同样避免与真实 user id "undefined" 撞键。
 */
export function makeCacheKey(req: ChatRequest): string {
  const m = String(req.model || "");
  const t = String(req.temperature ?? "");
  const p = String(req.top_p ?? "");
  const mt = String(req.max_tokens ?? "");
  const st =
    req.stop === undefined
      ? "\u0000undef"
      : Array.isArray(req.stop)
        ? `a:${req.stop.join("\u0001")}`
        : `s:${req.stop}`;
  const n = String(req.n ?? "");
  const u = req.user === undefined ? "\u0000undef" : `s:${req.user}`;
  const msgs = JSON.stringify(req.messages || []);
  return shortHash(`chat|${m}|${t}|${p}|${mt}|${st}|${n}|${u}|${msgs}`);
}

export class CacheService {
  private ttlSeconds: number;
  constructor(private db: DatabaseClient, opts: { ttlSeconds?: number } = {}) {
    this.ttlSeconds = opts.ttlSeconds || DEFAULT_TTL_SECONDS;
  }

  /** 读 cache(命中返回;未命中 / 过期返 null) */
  get(key: string): CacheEntry | null {
    return this.db.getCachedResponse(key);
  }

  /** 写 cache */
  set(key: string, req: ChatRequest, resp: ChatResponse): void {
    const usage = resp.usage;
    const promptTokens = usage?.prompt_tokens ?? 0;
    const completionTokens = usage?.completion_tokens ?? 0;
    const responseJson = JSON.stringify(resp);
    // 单条大小上限:超限不缓存(写进去也没人读,只会浪费磁盘)
    if (responseJson.length > env.cacheMaxResponseBytes) {
      return;
    }
    try {
      this.db.setCachedResponse(key, {
        model: resp.model || req.model,
        promptHash: key,
        responseJson,
        promptTokens,
        completionTokens,
        ttlSeconds: this.ttlSeconds,
      });
      // 条数上限:超过就淘汰最早的(按 expires_at)
      this.db.pruneCacheToLimit(env.cacheMaxEntries);
    } catch (e) {
      // 写 cache 失败不影响主流程
      console.error("[CacheService.set] failed:", e);
    }
  }

  /** 清理过期 entry(返回清理数) */
  purgeExpired(): number {
    return this.db.purgeExpiredCache();
  }
}
