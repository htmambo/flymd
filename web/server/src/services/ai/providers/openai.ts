/**
 * OpenAI provider
 *
 * - 调 https://api.openai.com/v1/chat/completions
 * - 流式调 https://api.openai.com/v1/chat/completions (stream=true) 用 SSE
 * - 也支持 Azure OpenAI(改 baseUrl)
 *
 * 出站安全(已知残余):
 * 本 provider 走 openai SDK,SDK 内部自带 fetch 实现,**无法**整体换成
 * safeFetch(IP 锁定 + 逐跳复验)。这里采取的收口方式是:
 *   每次调用前用 validateBaseUrlWithDns 对 baseUrl **重新**做一次完整校验
 *   (协议 + DNS 解析 + 逐 IP 黑名单),校验失败直接抛错、请求不发出。
 * 这样覆盖了"配置写入时校验 → 实际调用"之间的 DNS rebinding 窗口:
 *   写入时的校验只证明"写的那一刻"解析结果合法,调用前的复验才证明
 *   "请求发出的那一刻"解析结果仍然合法。
 *
 * 残余(明确记录,不在本轮收口):
 *   1. SDK 内部仍走原生 fetch,重定向由 SDK 控制(默认 follow),
 *      因此 **重定向目标没有做逐跳复验** —— 若上游返回 302 指向
 *      169.254.169.254,SDK 会跟随。这是本链路与 generic-openai /
 *      anthropic(走 safeFetch,逐跳复验)的差异。
 *   2. 复验通过后到 SDK 实际建连之间仍存在极窄的 TOCTOU 窗口
 *      (DNS 可能在复验后被改写),因为 IP 没有被锁定到连接上。
 *   收口方向:待 SDK 层支持注入自定义 fetch / dispatcher(undici Agent
 *   + makePinnedLookup)后,即可把 openai.ts 与其它 provider 统一到
 *   safeFetch 口径。在那之前,以上两条残余按"已知风险"处理。
 */
import OpenAI from "openai";
import { validateBaseUrlWithDns } from "../../rag/ssrf.js";
import type { ChatRequest, ChatResponse, ChatChunk, CompletionRequest, CompletionResponse, EmbeddingRequest, EmbeddingResponse, ProviderConfig } from "../types.js";

const DEFAULT_BASE_URL = "https://api.openai.com/v1";

/**
 * 调用前复验 baseUrl(含 DNS 解析)。
 *
 * allowPrivate=false:OpenAI / Azure 端点应为公网 https。
 * 校验失败 → 抛错,请求不发出(fail-closed)。
 */
async function assertSafeBaseUrl(cfg: ProviderConfig): Promise<void> {
  const baseUrl = cfg.baseUrl || DEFAULT_BASE_URL;
  const v = await validateBaseUrlWithDns(baseUrl, { allowPrivate: false });
  if (!v.ok) {
    throw new Error(`openai baseUrl 校验失败:${v.reason}`);
  }
}

async function makeClient(cfg: ProviderConfig): Promise<OpenAI> {
  // 复验通过后才建客户端 / 发请求
  await assertSafeBaseUrl(cfg);
  return new OpenAI({
    apiKey: cfg.apiKey,
    baseURL: cfg.baseUrl || DEFAULT_BASE_URL,
    timeout: 60_000,
    maxRetries: 0, // 我们自己做重试
  });
}

export async function openaiChat(cfg: ProviderConfig, req: ChatRequest): Promise<ChatResponse> {
  const client = await makeClient(cfg);
  const params: any = {
    model: req.model,
    messages: req.messages as any,
    temperature: req.temperature,
    top_p: req.top_p,
    n: req.n,
    stop: req.stop,
    max_tokens: req.max_tokens,
    presence_penalty: req.presence_penalty,
    frequency_penalty: req.frequency_penalty,
    user: req.user,
  };
  // 去掉 undefined
  for (const k of Object.keys(params)) if (params[k] === undefined) delete params[k];
  const resp = await client.chat.completions.create(params);
  return resp as unknown as ChatResponse;
}

export async function openaiChatStream(cfg: ProviderConfig, req: ChatRequest): Promise<AsyncIterable<ChatChunk>> {
  const client = await makeClient(cfg);
  const stream = await client.chat.completions.create({
    model: req.model,
    messages: req.messages as any,
    temperature: req.temperature,
    top_p: req.top_p,
    n: req.n,
    stop: req.stop,
    max_tokens: req.max_tokens,
    presence_penalty: req.presence_penalty,
    frequency_penalty: req.frequency_penalty,
    user: req.user,
    stream: true,
  } as any);
  return stream as unknown as AsyncIterable<ChatChunk>;
}

export async function openaiCompletion(cfg: ProviderConfig, req: CompletionRequest): Promise<CompletionResponse> {
  const client = await makeClient(cfg);
  const resp = await client.completions.create({
    model: req.model,
    prompt: req.prompt as any,
    temperature: req.temperature,
    top_p: req.top_p,
    n: req.n,
    stream: false,
    stop: req.stop,
    max_tokens: req.max_tokens,
    user: req.user,
  } as any);
  return resp as unknown as CompletionResponse;
}

export async function openaiEmbedding(cfg: ProviderConfig, req: EmbeddingRequest): Promise<EmbeddingResponse> {
  const client = await makeClient(cfg);
  const resp = await client.embeddings.create({
    model: req.model,
    input: req.input as any,
    user: req.user,
  } as any);
  return resp as unknown as EmbeddingResponse;
}
