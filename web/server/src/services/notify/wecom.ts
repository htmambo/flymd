/**
 * 企业微信 自定义机器人 webhook
 *
 * 协议:
 *  - URL:https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=<key>
 *  - POST JSON:{ msgtype: "text", text: { content: "..." } }
 *  - 也支持 markdown / text 类型
 *  - 成功返 {errcode:0, errmsg:"ok"}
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
 * allowPrivate=true:内网 webhook 是常见用法(既有 urlGuard 也明确保留私网/回环);
 * 但 safeFetch 内部的**硬拒网段**(169.254/0.0.0.0/100.64/192.0.0/198.18)
 * 仍然拒绝 —— 这正是要拦的(云元数据等)。
 */
async function outboundFetch(url: string, init: RequestInit): Promise<Response> {
  return await safeFetch(url, init, { allowPrivate: true, timeoutMs: TIMEOUT_MS });
}

export async function sendWecom(
  cfg: NotifyChannelConfig,
  text: string,
): Promise<ChannelSendResult> {
  const start = Date.now();
  if (!cfg.webhook) {
    return {
      channelId: cfg.id, channelType: cfg.type, success: false,
      error: "webhook 为空", latencyMs: 0,
    };
  }
  const target = validateOutboundUrl(cfg.webhook);
  if (!target.ok) {
    return {
      channelId: cfg.id, channelType: cfg.type, success: false,
      error: target.reason, latencyMs: 0,
    };
  }
  const body = { msgtype: "text", text: { content: text } };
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
        if (j.errcode !== undefined && j.errcode !== 0) {
          success = false;
          errMsg = `errcode=${j.errcode}: ${j.errmsg || ""}`;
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
    }
  }
}
