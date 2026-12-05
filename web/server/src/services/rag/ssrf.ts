/**
 * SSRF 防护 — baseUrl 校验 + DNS 解析锁定
 *
 * 拒绝(即使 allowPrivate=true 也硬拒):
 *   - 169.254.0.0/16 (link-local,含 cloud metadata 169.254.169.254)
 *   - 0.0.0.0/8      (Windows 会路由到 127.0.0.1)
 *   - IPv4-mapped IPv6 [::ffff:127.0.0.1] 等
 *   - "::" (unspecified)
 *
 * 默认拒绝(allowPrivate=true 时放行):
 *   - IPv4 loopback (127.0.0.0/8)
 *   - IPv4 private (10/8, 172.16/12, 192.168/16)
 *   - IPv6 loopback (::1)
 *   - IPv6 private (fc00::/7)
 *   - IPv6 link-local (fe80::/10)
 *   - 主机名 localhost, *.localhost
 *   - 非 http(s) 协议 (file, gopher, dict, ldap...)
 *
 * 放行:
 *   - 公网 IP / 公网主机名
 *   - 白名单:flymd 官方代理
 *
 * DNS 解析锁定(W-1.3):
 *   - 仅做字符串层校验不够:`http://127.0.0.1.nip.io` 这类域名字符串完全合法,
 *     但 fetch 会解析到 127.0.0.1 → SSRF。
 *   - 因此这里对 host 做 dns.lookup({all:true}),对**每一个**返回的 IP
 *     跑同样的黑名单校验;只要有一个 IP 命中黑名单就整体拒绝
 *     (否则攻击者可用多 A 记录让负载均衡随机命中内网)。
 *   - 校验通过的 IP 会被"锁定"到实际请求上(见 makePinnedLookup / safeFetch),
 *     消除 DNS rebinding 的 TOCTOU 窗口(校验时解析到公网 IP,发请求时
 *     重新解析到内网 IP)。
 */

import dns from "node:dns/promises";

export type ValidateOptions = {
  /** 允许私网 / loopback IP(自托管 LLM 场景),默认 false */
  allowPrivate?: boolean;
  /** 额外白名单主机名(默认含 flymd 官方代理) */
  additionalAllowlist?: string[];
  /**
   * 跳过 DNS 解析校验。
   * 仅用于**已经**通过 safeFetch 做过解析+锁定的调用方(内部复用),
   * 外部调用方不要设置。
   */
  skipDnsCheck?: boolean;
};

export type ValidateResult =
  | { ok: true; url: URL }
  | { ok: false; reason: string };

/** 解析+校验成功时,额外带上已校验的 IP 列表(供请求锁定使用) */
export type ResolvedValidateResult =
  | { ok: true; url: URL; ips: string[] }
  | { ok: false; reason: string };

/** 默认白名单(与浏览器端插件 flymd-bge-free 保持一致) */
export const DEFAULT_ALLOWLIST: ReadonlyArray<string> = [
  "flymd.llingfei.com",
];

/** IPv4 私网/loopback/link-local 范围(可被 allowPrivate 绕过) */
const IPV4_PRIVATE_RANGES: Array<{ test: (n: number) => boolean; name: string }> = [
  { test: (n) => (n & 0xff000000) >>> 0 === 0x7f000000, name: "127.0.0.0/8 loopback" },
  { test: (n) => (n & 0xff000000) >>> 0 === 0x0a000000, name: "10.0.0.0/8 private" },
  {
    test: (n) => {
      const b1 = (n >>> 24) & 0xff;
      const b2 = (n >>> 16) & 0xff;
      return b1 === 172 && b2 >= 16 && b2 <= 31;
    },
    name: "172.16.0.0/12 private",
  },
  {
    test: (n) => (n & 0xffff0000) >>> 0 === 0xc0a80000,
    name: "192.168.0.0/16 private",
  },
];

/**
 * 硬拒 IPv4 范围(allowPrivate=true 也无法绕过)
 *   - 169.254.0.0/16  cloud metadata(IMDS)
 *   - 0.0.0.0/8       Windows 路由到 127.0.0.1
 *   - 100.64.0.0/10   CGNAT(运营商级 NAT,不应出现在公网出站目标)
 *   - 192.0.0.0/24    IETF 协议保留
 *   - 198.18.0.0/15   基准测试保留(RFC 2544);很多 DNS 拦截/测试网会用这一段做 sinkhole
 */
const IPV4_HARD_BLOCKED_RANGES: Array<{ test: (n: number) => boolean; name: string }> = [
  { test: (n) => (n & 0xffff0000) >>> 0 === 0xa9fe0000, name: "169.254.0.0/16 link-local (cloud metadata)" },
  { test: (n) => (n >>> 24) === 0, name: "0.0.0.0/8" },
  { test: (n) => (n & 0xffc00000) >>> 0 === 0x64400000, name: "100.64.0.0/10 CGNAT" },
  { test: (n) => (n & 0xffffff00) >>> 0 === 0xc0000000, name: "192.0.0.0/24 protocol reserved" },
  { test: (n) => (n & 0xfffe0000) >>> 0 === 0xc6120000, name: "198.18.0.0/15 benchmarking reserved" },
];

/** 仅检查硬拒 IPv4 范围(allowPrivate 也无法绕过) */
export function isHardBlockedIPv4(host: string): string | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const octets = [m[1], m[2], m[3], m[4]].map((s) => parseInt(s, 10));
  if (octets.some((n) => !Number.isFinite(n) || n < 0 || n > 255)) {
    return "malformed IPv4";
  }
  const n = ((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0;
  for (const r of IPV4_HARD_BLOCKED_RANGES) {
    if (r.test(n)) return r.name;
  }
  return null;
}

/** 检查 IPv4 字符串是否命中黑名单(包含硬拒 + 私网/loopback) */
export function isPrivateOrLoopbackIPv4(host: string): string | null {
  // 先查硬拒
  const hard = isHardBlockedIPv4(host);
  if (hard) return hard;
  // 再查私网/loopback
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const octets = [m[1], m[2], m[3], m[4]].map((s) => parseInt(s, 10));
  if (octets.some((n) => !Number.isFinite(n) || n < 0 || n > 255)) {
    return "malformed IPv4";
  }
  const n = ((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0;
  for (const r of IPV4_PRIVATE_RANGES) {
    if (r.test(n)) return r.name;
  }
  return null;
}

/**
 * 从 IPv6 host 中提取 IPv4-mapped 的 IPv4 部分,否则 null
 * 处理两种形式:
 *   - 明文 ::ffff:127.0.0.1 或 ::127.0.0.1(罕见,部分解析器保留)
 *   - 十六进制 ::ffff:7f00:1(标准 URL 解析器会规范化成这种)
 * 把最后 32 位按 16-bit group 拆成 4 个字节,拼成 "a.b.c.d"
 */
function extractMappedIPv4(h: string): string | null {
  // 形式 1:decimal  ::ffff:127.0.0.1  /  ::127.0.0.1
  const m1 = /^::(ffff:)?((?:\d{1,3}\.){3}\d{1,3})$/.exec(h);
  if (m1) return m1[2];

  // 形式 2:hex  ::ffff:HHHH:HHHH  /  ::HHHH:HHHH(最后两段 32-bit)
  // WHATWG URL 解析器会把 [::ffff:127.0.0.1] 转成 ::ffff:7f00:1
  const m2 = /^::(ffff:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(h);
  if (m2) {
    const hi = parseInt(m2[2], 16);
    const lo = parseInt(m2[3], 16);
    if (!Number.isFinite(hi) || !Number.isFinite(lo)) return null;
    return `${(hi >>> 8) & 0xff}.${hi & 0xff}.${(lo >>> 8) & 0xff}.${lo & 0xff}`;
  }

  return null;
}

/** 仅检查硬拒 IPv6 范围(allowPrivate 也无法绕过)
 *  - "::" unspecified
 *  - IPv4-mapped IPv6 中的内嵌 IPv4 命中硬拒
 */
export function isHardBlockedIPv6(host: string): string | null {
  const h = String(host || "").toLowerCase().split("%")[0];
  if (!h) return null;
  if (h === "::" || h === "0:0:0:0:0:0:0:0") return ":: unspecified";
  // 提取 IPv4-mapped 的内嵌 IPv4,递归查硬拒
  const mapped4 = extractMappedIPv4(h);
  if (mapped4) {
    const reason = isHardBlockedIPv4(mapped4);
    if (reason) return `IPv4-mapped [${h}] → ${reason}`;
    return null;
  }
  return null;
}

/** 检查 IPv6 字符串是否命中黑名单(简化:仅识别常见 block) */
export function isPrivateOrLoopbackIPv6(host: string): string | null {
  // 规范化:小写 + 去掉 zone id
  const h = String(host || "").toLowerCase().split("%")[0];
  if (!h) return null;

  // 先查硬拒("::" / mapped-IPv4 in hard list)
  const hard = isHardBlockedIPv6(h);
  if (hard) return hard;

  // ::1 (loopback) — 含 "::1" 但排除 "::1xx" 这种
  if (h === "::1" || h === "0:0:0:0:0:0:0:1") return "::1 loopback";

  // IPv4-mapped IPv6: ::ffff:127.0.0.1 → 拆出 IPv4 递归判断
  // (内嵌 IPv4 不在硬拒时,这里会走私网检查)
  const mapped4 = extractMappedIPv4(h);
  if (mapped4) {
    const reason = isPrivateOrLoopbackIPv4(mapped4);
    if (reason) return `IPv4-mapped [${h}] → ${reason}`;
    return null;
  }

  // fc00::/7 (ULA) — 首字节 0xfc 或 0xfd
  // 注意:取首组的**前 8 位**(一个字节),不是整个 16 位 group
  //   fc00::1  → 0xfc ✓
  //   fd12::1  → 0xfd ✓
  //   2001::1  → 0x20 ✗ (公网)
  const first2 = (h.split(":")[0] || "").substring(0, 2);
  if (first2 === "fc" || first2 === "fd") {
    return "fc00::/7 private (ULA)";
  }

  // fe80::/10 (link-local)
  if (h.startsWith("fe8") || h.startsWith("fe9") || h.startsWith("fea") || h.startsWith("feb")) {
    return "fe80::/10 link-local";
  }

  return null;
}

/** 检查主机名是否是 loopback(`localhost` / `*.localhost` / 数字 IP) */
export function checkHost(host: string, opts: { allowPrivate?: boolean }): string | null {
  if (!host) return "empty host";
  const h = host.toLowerCase();

  // 主机名 loopback
  if (h === "localhost" || h.endsWith(".localhost")) return "localhost hostname";
  if (h === "ip6-localhost" || h === "ip6-loopback") return "ip6 localhost hostname";

  // IPv4 字面量
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) {
    if (opts.allowPrivate) return null;
    const reason = isPrivateOrLoopbackIPv4(h);
    if (reason) return reason;
    return null;
  }

  // IPv6 字面量(用 [] 包裹的 host)
  if (h.startsWith("[") && h.endsWith("]")) {
    const inner = h.slice(1, -1);
    if (opts.allowPrivate) return null;
    const reason = isPrivateOrLoopbackIPv6(inner);
    if (reason) return reason;
    return null;
  }

  // 裸 IPv6
  if (h.includes(":")) {
    if (opts.allowPrivate) return null;
    const reason = isPrivateOrLoopbackIPv6(h);
    if (reason) return reason;
    return null;
  }

  // 公网主机名 → 放行(假设域名解析后是公网)
  return null;
}

/** 检查协议(http/https only) */
export function isAllowedScheme(url: URL): boolean {
  return url.protocol === "http:" || url.protocol === "https:";
}

/** 硬拒检查 — 忽略 allowPrivate(只查 169.254/16, 0/8, "::", mapped-IP-in-hard) */
function checkHostHard(host: string): string | null {
  if (!host) return "empty host";
  const h = host.toLowerCase();
  if (h.startsWith("[") && h.endsWith("]")) {
    const inner = h.slice(1, -1);
    if (/^\d+\.\d+\.\d+\.\d+$/.test(inner)) {
      return isHardBlockedIPv4(inner);
    }
    return isHardBlockedIPv6(inner);
  }
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) {
    return isHardBlockedIPv4(h);
  }
  if (h.includes(":")) {
    return isHardBlockedIPv6(h);
  }
  return null;
}

/**
 * 对单个 IP 做黑名单判定。
 * 返回 null 表示放行,否则返回原因字符串。
 */
export function checkIpAddress(ip: string, opts: { allowPrivate?: boolean }): string | null {
  const addr = String(ip || "").trim();
  if (!addr) return "empty ip";
  // IPv6 字面量(dns.lookup 返回不带方括号)
  if (addr.includes(":")) {
    const hard = isHardBlockedIPv6(addr);
    if (hard) return hard;
    if (opts.allowPrivate) return null;
    return isPrivateOrLoopbackIPv6(addr);
  }
  if (/^\d+\.\d+\.\d+\.\d+$/.test(addr)) {
    const hard = isHardBlockedIPv4(addr);
    if (hard) return hard;
    if (opts.allowPrivate) return null;
    return isPrivateOrLoopbackIPv4(addr);
  }
  // 不是 IP 字面量:无法判定 → 保守拒绝
  return `无法解析的地址:${addr}`;
}

/**
 * 解析主机名的所有 A/AAAA 记录并逐个校验。
 *
 * 返回 { ips, reason }:reason 非空表示应拒绝。
 * 解析失败(ENOTFOUND 等)也视为拒绝(fail-closed)。
 */
export async function resolveAndCheckHost(
  host: string,
  opts: { allowPrivate?: boolean } = {},
): Promise<{ ips: string[]; reason: string | null }> {
  const h = String(host || "").trim().replace(/^\[|\]$/g, "");
  if (!h) return { ips: [], reason: "host 为空" };

  // 已经是 IP 字面量:直接判定,无需 DNS
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h) || h.includes(":")) {
    const reason = checkIpAddress(h, opts);
    return { ips: reason ? [] : [h], reason };
  }

  let records: Array<{ address: string }>;
  try {
    records = await dns.lookup(h, { all: true, verbatim: true });
  } catch (e) {
    // 解析失败 → fail-closed 拒绝(否则攻击者可以用"解析失败"绕过)
    return { ips: [], reason: `DNS 解析失败:${(e as Error)?.message || String(e)}` };
  }
  if (!records || records.length === 0) {
    return { ips: [], reason: "DNS 解析结果为空" };
  }
  const ips: string[] = [];
  for (const r of records) {
    const reason = checkIpAddress(r.address, opts);
    // 任一 IP 命中黑名单 → 整体拒绝(多 A 记录轮询命中内网的攻击)
    if (reason) {
      return { ips: [], reason: `DNS 解析到受限地址(${r.address}):${reason}` };
    }
    ips.push(r.address);
  }
  return { ips, reason: null };
}

/**
 * 校验 baseUrl 是否可用作 embedding 服务地址（**同步**，只做字符串层校验）。
 *
 * 注意：同步版本**不**做 DNS 解析。真正的出站请求请用
 * validateBaseUrlWithDns / safeFetch（会解析 DNS 并锁定 IP）。
 */
export function validateBaseUrl(
  rawUrl: string,
  opts: ValidateOptions = {},
): ValidateResult {
  // 1) 必填
  if (!rawUrl || typeof rawUrl !== "string") {
    return { ok: false, reason: "baseUrl 为空" };
  }
  const urlStr = String(rawUrl).trim();
  if (!urlStr) {
    return { ok: false, reason: "baseUrl 为空" };
  }

  // 2) 协议白名单
  let url: URL;
  try {
    url = new URL(urlStr);
  } catch {
    return { ok: false, reason: "URL 解析失败" };
  }
  if (!isAllowedScheme(url)) {
    return { ok: false, reason: `协议被拒绝:${url.protocol}(只允许 http/https)` };
  }

  // 3) 白名单优先(flymd 官方代理永远放行)
  const allowlist = [...DEFAULT_ALLOWLIST, ...(opts.additionalAllowlist || [])];
  const hostLower = url.hostname.toLowerCase();
  if (allowlist.some((d) => hostLower === d || hostLower.endsWith("." + d))) {
    return { ok: true, url };
  }

  // 4) 硬拒黑名单(allowPrivate 也无法绕过)
  //    包括 IPv4 169.254/16 + 0/8,以及 IPv6 中提取的 mapped IPv4
  //    这些在 isPrivateOrLoopback* 函数内已强制 hard-block
  const hardCheck = checkHostHard(url.hostname);
  if (hardCheck) {
    return { ok: false, reason: `host 硬拒:${hardCheck}` };
  }

  // 5) 主机名 / IP 黑名单(allowPrivate 可绕过)
  if (!opts.allowPrivate) {
    const hostReason = checkHost(url.hostname, { allowPrivate: false });
    if (hostReason) {
      return { ok: false, reason: `host 命中黑名单:${hostReason}` };
    }
  }

  return { ok: true, url };
}

/**
 * 校验 baseUrl **并**做 DNS 解析检查（异步）。
 *
 * 这是出站请求前的**权威**校验入口:
 * - 字符串层校验(协议/白名单/字面量 IP)
 * - DNS 解析 → 每个 IP 跑黑名单
 * 返回已校验的 IP 列表,供 safeFetch 锁定到实际请求上。
 */
export async function validateBaseUrlWithDns(
  rawUrl: string,
  opts: ValidateOptions = {},
): Promise<ResolvedValidateResult> {
  const base = validateBaseUrl(rawUrl, opts);
  if (!base.ok) return { ok: false, reason: base.reason };
  const url = base.url;

  // 白名单主机不做 DNS 解析(官方代理,信任)
  const allowlist = [...DEFAULT_ALLOWLIST, ...(opts.additionalAllowlist || [])];
  const hostLower = url.hostname.toLowerCase();
  if (allowlist.some((d) => hostLower === d || hostLower.endsWith("." + d))) {
    return { ok: true, url, ips: [] };
  }

  if (opts.skipDnsCheck) {
    return { ok: true, url, ips: [] };
  }

  const { ips, reason } = await resolveAndCheckHost(url.hostname, {
    allowPrivate: opts.allowPrivate,
  });
  if (reason) {
    return { ok: false, reason };
  }
  return { ok: true, url, ips };
}

/**
 * 生成一个"锁定"的 DNS lookup 函数。
 *
 * 返回的 lookup 只返回已校验的 IP(忽略真实 DNS),
 * 因此即使攻击者在校验之后把域名解析改成内网 IP,
 * 实际连接仍然会连到校验时那个公网 IP(消除 rebinding TOCTOU)。
 *
 * 用法(undici Agent):
 *   const agent = new Agent({ connect: { lookup: makePinnedLookup(ips) } });
 */
export function makePinnedLookup(ips: string[]): (
  hostname: string,
  options: unknown,
  callback: (err: NodeJS.ErrnoException | null, address?: string, family?: number) => void,
) => void {
  const list = ips.filter(Boolean);
  let i = 0;
  return (_hostname, _options, callback) => {
    if (!list.length) {
      callback(new Error("没有已校验的 IP 可用(SSRF 锁定失败)"), undefined, undefined);
      return;
    }
    const addr = list[i % list.length]!;
    i = (i + 1) % list.length;
    const family = addr.includes(":") ? 6 : 4;
    callback(null, addr, family);
  };
}
