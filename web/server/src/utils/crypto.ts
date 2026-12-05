/**
 * 密码 / token / 凭据加密工具
 *
 * 口令哈希已从「SHA-256(JWT_SECRET::password)」升级为 scrypt（随机盐 + 可调参数）。
 * verifyPassword 仍兼容旧的 SHA-256 格式，登录不需要强制重置；
 * main.ts 的 ensureAdmin 会在检测到旧格式且密码仍为环境变量值时自动升级。
 *
 * 关键点(W-1.6):
 * - scrypt 走**异步** API（crypto.scrypt → libuv 线程池），不再阻塞事件循环。
 *   仅把同步版 promisify 是不行的——同步版仍然会阻塞，必须换成异步 API。
 * - 哈希并发用信号量限制（默认 4），避免线程池被打满导致其它 IO 饥饿。
 *
 * 关键点(W-1.4):
 * - 凭据密文使用 FLYMD_MASTER_KEY 派生的主密钥，格式 `enc:v1:<base64>`。
 * - 解密失败**不**静默回退明文：调用方必须显式处理（见 decryptSecret）。
 */
import crypto from "node:crypto";
import { env } from "../config/env.js";

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 32;
const SCRYPT_MAXMEM = 128 * 1024 * 1024;

/**
 * 轻量信号量：限制并发 scrypt 数量。
 * libuv 线程池默认 4 个线程；并发哈希超过该值只会排队并占住请求，
 * 这里显式限流，保证登录/注册高峰时事件循环仍然可响应。
 */
class HashSemaphore {
  private active = 0;
  private waiters: Array<() => void> = [];

  constructor(private readonly limit: number) {}

  async acquire(): Promise<() => void> {
    if (this.active >= this.limit) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    this.active++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active--;
      const next = this.waiters.shift();
      if (next) next();
    };
  }
}

const hashSemaphore = new HashSemaphore(env.hashConcurrency);

/** 异步 scrypt（走 libuv 线程池，不阻塞事件循环） */
function scryptAsync(
  password: string,
  salt: Buffer,
  n: number,
  r: number,
  p: number,
  keylen: number,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(
      String(password),
      salt,
      keylen,
      { N: n, r, p, maxmem: SCRYPT_MAXMEM },
      (err, derived) => {
        if (err) reject(err);
        else resolve(derived);
      },
    );
  });
}

/**
 * 同步 scrypt（仅用于启动期一次性操作，如 ensureAdmin）。
 * 请求路径一律用异步版。
 */
function scryptSync(
  password: string,
  salt: Buffer,
  n: number,
  r: number,
  p: number,
  keylen: number,
): Buffer {
  return crypto.scryptSync(String(password), salt, keylen, { N: n, r, p, maxmem: SCRYPT_MAXMEM });
}

/** scrypt 哈希，格式：scrypt$N$r$p$saltHex$hashHex */
export function hashPassword(plain: string): string {
  const salt = crypto.randomBytes(16);
  const hash = scryptSync(plain, salt, SCRYPT_N, SCRYPT_R, SCRYPT_P, SCRYPT_KEYLEN);
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString("hex")}$${hash.toString("hex")}`;
}

/** 异步 scrypt 哈希（请求路径使用） */
export async function hashPasswordAsync(plain: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  const release = await hashSemaphore.acquire();
  try {
    const hash = await scryptAsync(plain, salt, SCRYPT_N, SCRYPT_R, SCRYPT_P, SCRYPT_KEYLEN);
    return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString("hex")}$${hash.toString("hex")}`;
  } finally {
    release();
  }
}

/** 旧格式：SHA-256(pepper::password)，仅用于兼容验证 */
function legacyHash(plain: string): string {
  return crypto
    .createHash("sha256")
    .update(`${env.passwordPepper}::${String(plain)}`)
    .digest("hex");
}

/** 解析 scrypt 记录参数并做上限约束（防篡改记录造成 CPU/内存 DoS） */
function parseScryptRecord(h: string): { n: number; r: number; p: number; salt: Buffer; expected: Buffer } | null {
  const parts = h.split("$");
  if (parts.length !== 6) return null;
  const n = Number.parseInt(parts[1]!, 10);
  const r = Number.parseInt(parts[2]!, 10);
  const p = Number.parseInt(parts[3]!, 10);
  // 参数来自数据库：做上限约束，避免被篡改的记录造成 CPU/内存 DoS
  if (!Number.isFinite(n) || n < 2 || n > 1 << 20) return null;
  if (!Number.isFinite(r) || r < 1 || r > 16) return null;
  if (!Number.isFinite(p) || p < 1 || p > 4) return null;
  const salt = Buffer.from(parts[4]!, "hex");
  const expected = Buffer.from(parts[5]!, "hex");
  if (salt.length === 0 || expected.length === 0) return null;
  return { n, r, p, salt, expected };
}

/** 校验密码（支持 scrypt 与旧 SHA-256 两种格式） */
export function verifyPassword(plain: string, hash: string): boolean {
  const h = String(hash || "");
  try {
    if (h.startsWith("scrypt$")) {
      const rec = parseScryptRecord(h);
      if (!rec) return false;
      const got = scryptSync(plain, rec.salt, rec.n, rec.r, rec.p, rec.expected.length);
      return got.length === rec.expected.length && crypto.timingSafeEqual(got, rec.expected);
    }
    const a = Buffer.from(legacyHash(plain), "hex");
    const b = Buffer.from(h, "hex");
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

/** 异步校验密码（请求路径使用；不阻塞事件循环） */
export async function verifyPasswordAsync(plain: string, hash: string): Promise<boolean> {
  const h = String(hash || "");
  try {
    if (h.startsWith("scrypt$")) {
      const rec = parseScryptRecord(h);
      if (!rec) return false;
      const release = await hashSemaphore.acquire();
      try {
        const got = await scryptAsync(plain, rec.salt, rec.n, rec.r, rec.p, rec.expected.length);
        return got.length === rec.expected.length && crypto.timingSafeEqual(got, rec.expected);
      } finally {
        release();
      }
    }
    const a = Buffer.from(legacyHash(plain), "hex");
    const b = Buffer.from(h, "hex");
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

/**
 * 固定 dummy scrypt 哈希（账号枚举防护）。
 *
 * 用户不存在时也必须跑一次等价开销的 scrypt，否则"用户存在 ~26ms / 不存在 ~0.01ms"
 * 的时序差可直接枚举已注册邮箱。参数必须与真实哈希完全一致（N/r/p/keylen），
 * 盐与哈希固定内联（一次性生成，不影响安全性：这里只是抹平时序，不是真实口令）。
 */
/**
 * 固定 dummy scrypt 哈希（账号枚举防护）。
 *
 * 用户不存在时也必须跑一次等价开销的 scrypt，否则"用户存在 ~26ms / 不存在 ~0.01ms"
 * 的时序差可直接枚举已注册邮箱。
 *
 * 这里用**固定盐 + 固定口令**现场派生，而不是内联一段密文串：
 * 1) 参数（N/r/p/keylen）与真实哈希保证完全一致（同一段代码路径）；
 * 2) 避免把一段"看起来像凭据"的常量硬编码在源码里被密钥扫描器误报。
 */
const DUMMY_SALT = Buffer.from("flymd-dummy-salt", "utf8");

export const DUMMY_PASSWORD_HASH: string = (() => {
  const h = scryptSync("flymd-dummy-password-not-a-real-secret", DUMMY_SALT, SCRYPT_N, SCRYPT_R, SCRYPT_P, SCRYPT_KEYLEN);
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${DUMMY_SALT.toString("hex")}$${h.toString("hex")}`;
})();

/** 生成随机 token */
export function newToken(prefix = "tok"): string {
  return `${prefix}_${crypto.randomBytes(18).toString("hex")}`;
}

/** token 的 SHA-256(用于 session 表存 hash 而非原文) */
export function hashToken(token: string): string {
  return crypto.createHash("sha256").update(String(token)).digest("hex");
}

/** 计算 token 过期时间(默认 30 天) */
export function tokenExpiresAt(days = 30): number {
  return Math.floor(Date.now() / 1000) + days * 86400;
}

// ============================================================
// AES-256-GCM 加解密(API key / 敏感字段)
// ============================================================

/** 密文前缀：标识该值是密文而非明文 */
export const ENC_PREFIX = "enc:v1:";

/**
 * 主密钥派生：从 FLYMD_MASTER_KEY 派生 32 bytes AES key。
 * 用 HKDF 风格的一次性 SHA-256 派生（与旧 getCipherKey 兼容做法一致）。
 */
function getCipherKey(): Buffer {
  return crypto.createHash("sha256").update(String(env.masterKey)).digest();
}

/**
 * 旧密钥派生：DATA_ENCRYPTION_KEY（历史默认 = JWT_SECRET）。
 * 仅用于解密**旧版本写入**的 enc:v1: 密文，保证升级后存量密文仍可读。
 */
function getLegacyCipherKey(): Buffer {
  return crypto.createHash("sha256").update(String(env.dataEncryptionKey)).digest();
}

/** 用指定 key 解密（不带前缀的 base64） */
function decryptWithKey(b64: string, key: Buffer): string {
  try {
    const buf = Buffer.from(String(b64), "base64");
    if (buf.length < 12 + 16) return "";
    const nonce = buf.subarray(0, 12);
    const tag = buf.subarray(buf.length - 16);
    const ct = buf.subarray(12, buf.length - 16);
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, nonce);
    decipher.setAuthTag(tag);
    const pt = Buffer.concat([decipher.update(ct), decipher.final()]);
    return pt.toString("utf8");
  } catch {
    return "";
  }
}

/**
 * 加密 API key（返回 base64 字符串: nonce[12] + ciphertext + tag[16]）。
 * 注意：不含 `enc:v1:` 前缀，前缀由 encryptSecret 统一添加。
 */
export function encryptApiKey(plain: string): string {
  if (!plain) return "";
  try {
    const key = getCipherKey();
    const nonce = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, nonce);
    const ct = Buffer.concat([cipher.update(String(plain), "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([nonce, ct, tag]).toString("base64");
  } catch {
    return "";
  }
}

/**
 * 解密 API key（失败返回空串）。
 * 注意：静默返回空串会掩盖损坏，因此新代码请用 decryptSecret（会抛错）。
 */
export function decryptApiKey(b64: string): string {
  if (!b64) return "";
  const plain = decryptWithKey(b64, getCipherKey());
  if (plain) return plain;
  // 回退：旧版本用 DATA_ENCRYPTION_KEY 加密的密文（升级兼容）
  return decryptWithKey(b64, getLegacyCipherKey());
}

/** 把明文包装成 `enc:v1:<base64>` 密文字符串 */
export function encryptSecret(plain: string): string {
  const cipher = encryptApiKey(plain);
  if (!cipher) throw new Error("凭据加密失败");
  return ENC_PREFIX + cipher;
}

/** 判断一个存储值是否为密文 */
export function isEncrypted(value: unknown): value is string {
  return typeof value === "string" && value.startsWith(ENC_PREFIX);
}

/**
 * 解密 `enc:v1:` 值。
 *
 * **解密失败必须抛错**：静默回退明文（或回退空串）会掩盖数据损坏，
 * 让上层以为"凭据为空"而不是"密文无法解密"。
 */
export function decryptSecret(value: string): string {
  if (!isEncrypted(value)) {
    throw new Error("值不是 enc:v1: 密文");
  }
  const plain = decryptApiKey(value.slice(ENC_PREFIX.length));
  if (!plain) {
    throw new Error("凭据解密失败：主密钥不匹配或密文损坏");
  }
  return plain;
}

/**
 * 读路径兼容：明文原样返回，密文解密返回。
 * 密文损坏时抛错（不静默回退）。
 */
export function readSecret(value: unknown): string {
  if (typeof value !== "string") return "";
  if (!isEncrypted(value)) return value;
  return decryptSecret(value);
}

/** 短哈希(用于 cache key):SHA-256(input) 前 16 bytes hex(32 字符) */
export function shortHash(input: string): string {
  return crypto.createHash("sha256").update(String(input)).digest("hex").slice(0, 32);
}
