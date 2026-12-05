/**
 * SSRF 安全的出站请求(SSRF-safe fetch)
 *
 * 为什么不用原生 fetch:
 * - 原生 fetch 的 redirect 默认是 'follow'，会把请求带到**未经校验**的地址；
 * - 原生 fetch 不暴露 DNS lookup 钩子，无法把"已校验的 IP"锁定到实际连接上，
 *   于是存在 DNS rebinding 的 TOCTOU 窗口(校验时解析到公网,发请求时解析到内网)。
 *
 * 因此这里用 node:http / node:https 手写请求:
 * - `lookup` 钩子只返回**校验时解析到的 IP**(IP 锁定),彻底消除 rebinding;
 * - `redirect: 'manual'` 等价语义:自己处理 3xx,**每一跳都重新走完整校验**;
 * - TLS 仍走正常证书校验(servername = 原 host),不降低安全性。
 */
import http from "node:http";
import https from "node:https";
import { Readable } from "node:stream";
import { validateBaseUrlWithDns, makePinnedLookup, type ValidateOptions } from "../services/rag/ssrf.js";

export type SafeFetchOptions = ValidateOptions & {
  /** 最多跟随的重定向跳数(默认 3) */
  maxRedirects?: number;
  /** 单跳超时(ms,默认 60s) */
  timeoutMs?: number;
  /**
   * 流式模式:响应头一到就返回,body 是**活的** ReadableStream(SSE 用)。
   *
   * 默认 false = 整体缓冲成 Buffer 后再返回(与普通 fetch 的行为一致,
   * 但会失去渐进式输出)。流式场景必须显式开启,否则上游 SSE 会被
   * 一次性读完才吐给客户端。
   */
  stream?: boolean;
};

const DEFAULT_MAX_REDIRECTS = 3;
const DEFAULT_TIMEOUT_MS = 60_000;

/**
 * 构造一个"只返回指定 IP"的 lookup 回调。
 *
 * Node 20+ 默认开启 autoSelectFamily，会以 `all: true` 调用 lookup 并期望
 * 返回**数组**;两种形态都要支持，否则连接会直接失败。
 *
 * 注意:all:true 分支必须返回数组(每个元素是 {address, family}),
 * 返回单个对象会让 Node 在 emitLookup 里解构 addresses[0] 时抛
 * TypeError(表现为 "Cannot destructure property 'address' of 'addresses[0]'"。
 */
function makeLockedLookup(ips: string[]) {
  const base = makePinnedLookup(ips);
  return (
    hostname: string,
    options: any,
    callback: (err: NodeJS.ErrnoException | null, address?: any, family?: number) => void,
  ) => {
    if (options && options.all) {
      // all:true → 返回数组(Node 期望 addresses 数组)
      const list = ips.map((addr) => ({
        address: addr,
        family: addr.includes(":") ? 6 : 4,
      }));
      return callback(null, list as any);
    }
    return base(hostname, options, callback);
  };
}

/** 发一次请求(不跟随重定向) */
function requestOnce(
  url: URL,
  init: RequestInit,
  ips: string[],
  timeoutMs: number,
  stream: boolean,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body?: Buffer; bodyStream?: ReadableStream<Uint8Array> }> {
  return new Promise((resolve, reject) => {
    const isHttps = url.protocol === "https:";
    const lib = isHttps ? https : http;
    const headers: Record<string, string> = {};
    const rawHeaders = init.headers as Record<string, string> | undefined;
    if (rawHeaders) {
      for (const [k, v] of Object.entries(rawHeaders)) {
        if (typeof v === "string") headers[k] = v;
      }
    }
    // Host 头保持原始主机名(即使实际连的是锁定 IP)
    headers["host"] = url.host;

    const body =
      typeof init.body === "string" ? Buffer.from(init.body, "utf8") : undefined;

    const req = lib.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || (isHttps ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: init.method || "GET",
        headers,
        // IP 锁定:只连校验时解析到的 IP(消除 DNS rebinding TOCTOU)
        ...(ips.length ? { lookup: makeLockedLookup(ips) as any } : {}),
        ...(isHttps ? { servername: url.hostname } : {}),
        rejectUnauthorized: true,
      },
      (res) => {
        if (stream) {
          // 流式:响应头一到就交出 body,不整体缓冲(SSE 渐进输出)
          // 必须挂 error 监听,否则 socket 中途出错会变成未捕获异常;
          // 错误通过 web stream 传给消费方(Readable.toWeb 会转发)。
          res.on("error", () => {
            /* 由 web stream 的 error 事件传递给读取方 */
          });
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            bodyStream: Readable.toWeb(res) as ReadableStream<Uint8Array>,
          });
          return;
        }
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks) });
        });
        res.on("error", reject);
      },
    );

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`请求超时(${timeoutMs}ms)`));
    });
    req.on("error", reject);

    const signal = init.signal as AbortSignal | undefined;
    if (signal) {
      if (signal.aborted) {
        req.destroy(new Error("请求已中止"));
      } else {
        signal.addEventListener("abort", () => req.destroy(new Error("请求已中止")), { once: true });
      }
    }

    if (body) req.write(body);
    req.end();
  });
}

/**
 * SSRF 安全的 fetch:
 * - 请求前做完整校验(协议 + 白名单 + DNS 解析 + 逐 IP 黑名单)
 * - 把已校验的 IP 锁定到实际连接
 * - 3xx 手动处理,每一跳重新校验(redirect 目标可能指向内网)
 */
export async function safeFetch(
  rawUrl: string,
  init: RequestInit = {},
  opts: SafeFetchOptions = {},
): Promise<Response> {
  const maxRedirects = opts.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const streaming = opts.stream === true;
  let current = String(rawUrl || "");
  let redirects = 0;

  for (;;) {
    const check = await validateBaseUrlWithDns(current, opts);
    if (!check.ok) {
      throw new Error(`SSRF 校验失败:${check.reason}`);
    }
    const { url, ips } = check;

    const { status, headers, body, bodyStream } = await requestOnce(url, init, ips, timeoutMs, streaming);

    const location = headers.location;
    const isRedirect = status >= 300 && status < 400 && typeof location === "string" && location.length > 0;
    if (!isRedirect) {
      const h = new Headers();
      for (const [k, v] of Object.entries(headers)) {
        if (v === undefined) continue;
        if (Array.isArray(v)) for (const item of v) h.append(k, item);
        else h.set(k, String(v));
      }
      if (bodyStream) {
        // 流式:body 保持活的流(渐进输出)
        return new Response(bodyStream, { status, headers: h });
      }
      // 204 / 304 等"无 body"状态码不允许携带 body,
      // 否则 Response 构造函数会抛(TypeError),把正常的空响应变成异常。
      const nullBodyStatus = status === 204 || status === 205 || status === 304;
      if (nullBodyStatus) {
        return new Response(null, { status, headers: h });
      }
      return new Response(new Uint8Array(body!), { status, headers: h });
    }

    // 重定向:丢弃这一跳的 body(流式下必须 drain,否则连接不释放)
    if (bodyStream) {
      await bodyStream.cancel().catch(() => {});
    }

    if (redirects >= maxRedirects) {
      throw new Error(`重定向次数超过上限(${maxRedirects})`);
    }
    redirects++;
    let next: URL;
    try {
      next = new URL(location, url);
    } catch {
      throw new Error("重定向目标 URL 非法");
    }
    // 下一跳回到循环顶部 → 重新走完整校验(含 DNS 解析)
    current = next.toString();
  }
}
