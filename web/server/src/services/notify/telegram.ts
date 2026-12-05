/**
 * Telegram Bot 通知
 *
 * 协议:
 *  - URL: https://api.telegram.org/bot<botToken>/sendMessage
 *  - POST JSON:{ chat_id, text, parse_mode: "HTML" | "Markdown" | undefined }
 *  - 成功返 {ok:true, result:{...}}
 *  - parse_mode 默认不用(Markdown 易踩坑)
 */
import type { ChannelSendResult, NotifyChannelConfig } from "./types.js";
import { validateOutboundUrl } from "../../utils/urlGuard.js";
import { safeFetch } from "../../utils/safeFetch.js";

const TIMEOUT_MS = 5_000;

/**
 * 出站请求(SSRF 安全)
 *
 * 两层校验:
 *  1) validateOutboundUrl —— 字符串层(协议/内嵌凭据/元数据主机字面量)
 *  2) safeFetch —— DNS 解析 + 逐 IP 黑名单 + IP 锁定 + 重定向逐跳复验
 *
 * allowPrivate=true:与其它通知渠道一致(内网 webhook 是常见用法);
 * 但 safeFetch 内部的**硬拒网段**(169.254/0.0.0.0/100.64/192.0.0/198.18)
 * 仍然拒绝 —— 这正是要拦的(云元数据等)。
 */
async function outboundFetch(url: string, init: RequestInit): Promise<Response> {
  return await safeFetch(url, init, { allowPrivate: true, timeoutMs: TIMEOUT_MS });
}

export async function sendTelegram(
  cfg: NotifyChannelConfig,
  text: string,
): Promise<ChannelSendResult> {
  const start = Date.now();
  if (!cfg.botToken || !cfg.chatId) {
    return {
      channelId: cfg.id, channelType: cfg.type, success: false,
      error: "botToken 或 chatId 为空", latencyMs: 0,
    };
  }
  const url = `https://api.telegram.org/bot${encodeURIComponent(cfg.botToken)}/sendMessage`;
  // 字符串层校验(协议/内嵌凭据)—— botToken 已 URL 编码,无法改写 host,
  // 但仍统一走同一套出站校验口径,避免将来改动引入旁路。
  const target = validateOutboundUrl(url);
  if (!target.ok) {
    return {
      channelId: cfg.id, channelType: cfg.type, success: false,
      error: target.reason, latencyMs: 0,
    };
  }
  const body = { chat_id: cfg.chatId, text };
  try {
    const resp = await outboundFetch(target.url.toString(), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const txt = await resp.text().catch(() => "");
    let success = resp.ok;
    let errMsg: string | undefined;
    if (success) {
      try {
        const j = JSON.parse(txt);
        if (j.ok === false) {
          success = false;
          errMsg = j.description || `telegram ok=false`;
        }
      } catch {
        // 非 JSON 不算失败
      }
    } else {
      errMsg = `HTTP ${resp.status}: ${txt.slice(0, 200)}`;
    }
    return {
      channelId: cfg.id, channelType: cfg.type, success,
      statusCode: resp.status, latencyMs: Date.now() - start,
      error: errMsg,
    };
  } catch (e: any) {
    return {
      channelId: cfg.id, channelType: cfg.type, success: false,
      error: e?.message || String(e), latencyMs: Date.now() - start,
    };
  }
}
