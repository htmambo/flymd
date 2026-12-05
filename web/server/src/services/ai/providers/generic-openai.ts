/**
 * 通用 OpenAI 兼容 provider
 *
 * 用于:
 *  - OneAPI / API2D / OpenAI-Azure 等国内/聚合代理
 *  - 自部署 vLLM / Ollama / LM Studio / LocalAI 等
 *  - 任何 /v1/chat/completions 端点
 *
 * 与 openai.ts 的区别:openai.ts 用 openai SDK,本 provider 用裸 fetch,
 * 因为有些"OpenAI 兼容"端点在 SDK 严格校验下会失败。
 *
 * 出站安全:裸 fetch 已换成 safeFetch(utils/safeFetch.ts):
 *  - 请求前重新校验 baseUrl(协议 + DNS 解析 + 逐 IP 黑名单);
 *  - 校验通过的 IP 锁定到实际连接(消除 DNS rebinding TOCTOU);
 *  - 手动处理重定向,每一跳重新走完整校验(重定向目标不能是内网/元数据)。
 * 校验口径:allowPrivate=false(AI provider 出站目标应为公网 https),
 * 与 RAG embedding 链路(OpenAIEmbedder)保持一致。
 *
 * 已知残余(自托管内网 LLM):
 *   ollama provider 的默认 baseUrl 是 http://localhost:11434(自托管常见形态),
 *   在 allowPrivate=false 下会被拒。同样的 baseUrl 在 ai-admin.ts 的**写入时**
 *   校验就已经被拒(该路由同样使用 allowPrivate=false 的 DNS 校验),
 *   因此这不是本次改动引入的新限制,而是把"写入时拒绝"补齐到"调用时拒绝"。
 *   需要内网自托管 LLM 的部署,应改用受控的公网代理地址
 *   (如 DEFAULT_ALLOWLIST 中的 flymd.llingfei.com),而不是放宽本处的校验。
 */

import { safeFetch } from "../../../utils/safeFetch.js";
import type {
  ChatRequest,
  ChatResponse,
  ChatChunk,
  CompletionRequest,
  CompletionResponse,
  EmbeddingRequest,
  EmbeddingResponse,
  ProviderConfig,
} from "../types.js";

function makeUrl(cfg: ProviderConfig, path: string): string {
  const base = (cfg.baseUrl || "https://api.openai.com").replace(/\/+$/, "");
  // baseUrl 通常含 /v1 → 直接拼;否则补 /v1
  return base.endsWith("/v1") ? `${base}${path}` : `${base}/v1${path}`;
}

function newId(): string {
  return "chatcmpl-" + Math.random().toString(36).slice(2, 14);
}

function stripUndefined(o: any): any {
  const out: any = {};
  for (const k of Object.keys(o)) if (o[k] !== undefined) out[k] = o[k];
  return out;
}

/**
 * 统一的出站请求入口(SSRF 安全)
 *
 * allowPrivate=false:AI provider 的出站目标应当是**公网** https 端点。
 * 若管理员配了内网自建地址,这里会 fail-closed 拒绝(写入时的校验同样拒绝,
 * 因此不会静默失效);见 ai-admin.ts 的 baseUrl 校验。
 *
 * timeoutMs 显式放大到 5 分钟:safeFetch 的超时是**socket 空闲超时**,
 * 而非总时长。非流式请求在模型生成期间 socket 上没有任何数据流动,
 * 用默认 60s 会把正常的慢速补全误杀。
 */
const PROVIDER_TIMEOUT_MS = 300_000;

async function outboundFetch(url: string, init: RequestInit): Promise<Response> {
  return await safeFetch(url, init, { allowPrivate: false, timeoutMs: PROVIDER_TIMEOUT_MS });
}

/**
 * 流式出站请求(SSE):body 保持活的流,不整体缓冲,
 * 否则上游流式输出会被一次性读完才吐给客户端(失去渐进式体验)。
 */
async function outboundFetchStream(url: string, init: RequestInit): Promise<Response> {
  return await safeFetch(url, init, {
    allowPrivate: false,
    stream: true,
    timeoutMs: PROVIDER_TIMEOUT_MS,
  });
}

export async function genericOpenAIChat(
  cfg: ProviderConfig,
  req: ChatRequest,
  extraBody: Record<string, unknown> = {},
): Promise<ChatResponse> {
  const body = stripUndefined({
    model: req.model,
    messages: req.messages,
    temperature: req.temperature,
    top_p: req.top_p,
    n: req.n,
    stop: req.stop,
    max_tokens: req.max_tokens,
    presence_penalty: req.presence_penalty,
    frequency_penalty: req.frequency_penalty,
    user: req.user,
    stream: false,
    ...extraBody,
  });
  const resp = await outboundFetch(makeUrl(cfg, "/chat/completions"), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${cfg.apiKey}`,
    },
    body: JSON.stringify(body),
  });
  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`HTTP ${resp.status}: ${text.slice(0, 500)}`);
  }
  return (await resp.json()) as ChatResponse;
}

export async function genericOpenAIChatStream(
  cfg: ProviderConfig,
  req: ChatRequest,
  extraBody: Record<string, unknown> = {},
): Promise<AsyncIterable<ChatChunk>> {
  const body = stripUndefined({
    model: req.model,
    messages: req.messages,
    temperature: req.temperature,
    top_p: req.top_p,
    n: req.n,
    stop: req.stop,
    max_tokens: req.max_tokens,
    presence_penalty: req.presence_penalty,
    frequency_penalty: req.frequency_penalty,
    user: req.user,
    stream: true,
    ...extraBody,
  });
  const resp = await outboundFetchStream(makeUrl(cfg, "/chat/completions"), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${cfg.apiKey}`,
    },
    body: JSON.stringify(body),
  });
  if (!resp.ok || !resp.body) {
    const text = await resp.text().catch(() => "");
    throw new Error(`HTTP ${resp.status}: ${text.slice(0, 500)}`);
  }
  const id = newId();
  const created = Math.floor(Date.now() / 1000);
  const model = req.model;
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  return {
    [Symbol.asyncIterator]() {
      return {
        async next() {
          const { value, done } = await reader.read();
          if (done) return { value: undefined as any, done: true };
          buffer += decoder.decode(value, { stream: true });
          // 找完整 SSE 事件
          const events = buffer.split(/\n\n/);
          buffer = events.pop() || "";
          for (const ev of events) {
            const m = ev.match(/^data:\s*(.+)$/m);
            if (!m) continue;
            if (m[1].trim() === "[DONE]") continue;
            try {
              const obj = JSON.parse(m[1]);
              if (obj.choices?.[0]?.delta?.content !== undefined) {
                return {
                  value: {
                    id,
                    object: "chat.completion.chunk",
                    created,
                    model,
                    choices: [{
                      index: 0,
                      delta: { content: obj.choices[0].delta.content },
                      finish_reason: obj.choices[0].finish_reason || null,
                    }],
                  } as ChatChunk,
                  done: false,
                };
              }
            } catch {}
          }
          return { value: undefined as any, done: true };
        },
      };
    },
  };
}

export async function genericOpenAICompletion(cfg: ProviderConfig, req: CompletionRequest): Promise<CompletionResponse> {
  const body = stripUndefined({
    model: req.model,
    prompt: req.prompt,
    temperature: req.temperature,
    top_p: req.top_p,
    n: req.n,
    stop: req.stop,
    max_tokens: req.max_tokens,
    user: req.user,
    stream: false,
  });
  const resp = await outboundFetch(makeUrl(cfg, "/completions"), {
    method: "POST",
    headers: { "Content-Type": "application/json", "Authorization": `Bearer ${cfg.apiKey}` },
    body: JSON.stringify(body),
  });
  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`HTTP ${resp.status}: ${text.slice(0, 500)}`);
  }
  return (await resp.json()) as CompletionResponse;
}

export async function genericOpenAIEmbedding(cfg: ProviderConfig, req: EmbeddingRequest): Promise<EmbeddingResponse> {
  const resp = await outboundFetch(makeUrl(cfg, "/embeddings"), {
    method: "POST",
    headers: { "Content-Type": "application/json", "Authorization": `Bearer ${cfg.apiKey}` },
    body: JSON.stringify(stripUndefined({ model: req.model, input: req.input, user: req.user })),
  });
  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`HTTP ${resp.status}: ${text.slice(0, 500)}`);
  }
  return (await resp.json()) as EmbeddingResponse;
}
