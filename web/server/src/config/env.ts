/**
 * 服务端环境变量配置
 *
 * 安全策略（fail-closed）：
 * - 未显式设置 NODE_ENV 时按 production 处理；只有 NODE_ENV=development（以及
 *   vitest 自动设置的 test）才允许使用开发默认值。
 * - 生产环境缺少 ADMIN_PASSWORD / JWT_SECRET / FLYMD_MASTER_KEY 时直接拒绝启动，
 *   避免带着公开的默认管理员口令与可预测的签名密钥上线。
 * - 已有部署升级时，把 JWT_SECRET 显式设置为原先使用的值即可保持既有口令哈希
 *   可验证（它们都由该密钥派生）。
 */
import { config as loadEnv } from "dotenv";
import path from "node:path";
import { fileURLToPath } from "node:url";

loadEnv();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/** 根 web/ 目录(本文件在 web/server/src/config/ → 上溯 3 层) */
const ROOT_DIR = path.resolve(__dirname, "..", "..", "..");

function intEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : fallback;
}

function strEnv(name: string, fallback: string): string {
  const raw = process.env[name];
  return raw && raw.length > 0 ? raw : fallback;
}

/** 布尔环境变量：只认 1/true/yes/on 与 0/false/no/off，其余取值按 fallback 处理。 */
function boolEnv(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (!raw || raw.length === 0) return fallback;
  const v = raw.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(v)) return true;
  if (["0", "false", "no", "off"].includes(v)) return false;
  return fallback;
}

/** 强制 1~max 的正整数环境变量(越界回落 fallback) */
function posIntEnv(name: string, fallback: number, max: number): number {
  const n = intEnv(name, fallback);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(n, max);
}

// 未设置时按 production 处理（fail closed）。vitest 会自动设置 test。
const nodeEnv = strEnv("NODE_ENV", "production");
// 只有明确的开发/测试环境才允许弱默认值；staging 等其它取值一律按生产处理。
const isProduction = !["development", "test"].includes(nodeEnv);

function secretEnv(name: string, devDefault: string): string {
  const raw = process.env[name];
  if (raw && raw.length > 0) return raw;
  if (isProduction) {
    throw new Error(
      `${name} 必须在生产环境显式配置（NODE_ENV=production 时不允许使用开发默认值）`,
    );
  }
  return devDefault;
}

// 先取 JWT_SECRET：它同时是旧口令哈希与旧 API Key 密文的兼容密钥。
const jwtSecret = secretEnv("JWT_SECRET", "flymd-dev-secret-please-change-in-prod");

/**
 * 凭据加密主密钥（API key / token / secret 落库密文）。
 *
 * 硬要求：主密钥**只**从 FLYMD_MASTER_KEY 读取。
 * - 生产环境缺失 → 直接拒绝启动（与 JWT_SECRET / ADMIN_PASSWORD 同一 fail-closed 策略）。
 * - 开发/测试环境可用显式的 FLYMD_MASTER_KEY，或使用仅限测试的固定常量。
 *   该常量是**弱密钥**，仅在非生产环境生效，且一旦 DB 中出现 enc:v1: 密文，
 *   就必须改用真正的 FLYMD_MASTER_KEY 才能解密（见 assertMasterKeyPresent）。
 */
const masterKeyRaw = process.env.FLYMD_MASTER_KEY;
const masterKeyConfigured = !!(masterKeyRaw && masterKeyRaw.length > 0);
if (isProduction && !masterKeyConfigured) {
  throw new Error(
    "FLYMD_MASTER_KEY 必须在生产环境显式配置（NODE_ENV=production 时不允许使用开发默认值）",
  );
}
// 开发/测试回退常量：仅用于本地开发/单测，禁止用于生产（生产已在上面 fail-closed）。
const DEV_MASTER_KEY = "flymd-dev-master-key-please-change-in-prod";

export const env = {
  host: strEnv("HOST", "127.0.0.1"),
  port: intEnv("PORT", 8787),
  nodeEnv,
  /** 管理员初始化账号(可选,启动时如不存在则创建) */
  adminEmail: strEnv("ADMIN_EMAIL", "admin@flymd.local"),
  /**
   * 生产环境**不提供**默认管理员口令：未设置时不创建 admin 账号（用
   * `npm run reset-password` 走恢复流程）。开发环境保留一个明显的弱默认值。
   */
  adminPassword: isProduction ? strEnv("ADMIN_PASSWORD", "") : strEnv("ADMIN_PASSWORD", "flymd-dev-admin"),
  /** 持久化目录 */
  dataDir: strEnv("DATA_DIR", path.join(ROOT_DIR, "data")),
  /** web-client 静态资源目录(生产模式下 serve) */
  webDistPath: strEnv("WEB_DIST_PATH", path.join(ROOT_DIR, "web-client", "dist")),
  /** 是否在 dev 模式跑(Vite dev middleware) */
  enableVite: strEnv("ENABLE_VITE", "true") === "true",
  /** Vite config 路径(dev middleware 加载以获取 alias) */
  webViteConfigPath: strEnv("WEB_VITE_CONFIG_PATH", path.join(ROOT_DIR, "web-client", "vite.config.mts")),
  /** CORS 允许来源(* 表示全开；此时 app.ts 会关闭 credentials) */
  corsOrigin: strEnv("CORS_ORIGIN", "*"),
  /**
   * 是否注册 legacy mock 端点(/asr/* /ai/* /xiaoshuo/* /pdf/* 等 27 个)。
   * 默认关闭：其中包含无鉴权的 AI 代理、内置明文账号与硬编码 `*` 的 SSE CORS，
   * 仅在确实需要兼容 mdeditor 旧引用时显式开启（ENABLE_LEGACY_MOCK=true）。
   */
  enableLegacyMock: boolEnv("ENABLE_LEGACY_MOCK", false),
  /** 旧口令哈希 / 静态资源 token 签名密钥 */
  jwtSecret,
  /**
   * 口令专用密钥。默认沿用 JWT_SECRET，保证旧哈希可验证；
   * 新部署建议单独设置并保持稳定（修改会导致旧口令全部失效）。
   */
  passwordPepper: strEnv("PASSWORD_PEPPER", jwtSecret),
  /**
   * API Key 密文的 AES 派生密钥。默认沿用 JWT_SECRET 以兼容旧密文；
   * 新部署建议单独设置。
   */
  dataEncryptionKey: strEnv("DATA_ENCRYPTION_KEY", jwtSecret),
  /**
   * 凭据加密主密钥。**只**来自 FLYMD_MASTER_KEY；生产环境缺失时上面已 fail-closed。
   * masterKeyConfigured 标记是否由运维显式提供（用于启动时校验 DB 内既有密文）。
   */
  masterKey: masterKeyConfigured ? masterKeyRaw! : DEV_MASTER_KEY,
  masterKeyConfigured,
  /** RAG 路由 per-user 限流(次/分钟) */
  ragRateLimitPerMin: posIntEnv("RAG_RATE_LIMIT_PER_MIN", 20, 1000),
  /** RAG 全局并发 in-flight 上限 */
  ragMaxConcurrent: posIntEnv("RAG_MAX_CONCURRENT", 8, 256),
  /** RAG 并发等待队列上限(超出直接 429) */
  ragMaxQueue: posIntEnv("RAG_MAX_QUEUE", 64, 4096),
  /** RAG 搜索/问答请求体上限(bytes) */
  ragBodyLimit: posIntEnv("RAG_BODY_LIMIT", 256 * 1024, 8 * 1024 * 1024),
  /** RAG embedding 输入总字符上限 */
  ragEmbedMaxChars: posIntEnv("RAG_EMBED_MAX_CHARS", 64 * 1024, 4 * 1024 * 1024),
  /** RAG embedding inputs 条数上限 */
  ragEmbedMaxInputs: posIntEnv("RAG_EMBED_MAX_INPUTS", 256, 2048),
  /** scrypt 并发哈希数上限(避免打满 libuv 线程池) */
  hashConcurrency: posIntEnv("HASH_CONCURRENCY", 4, 32),
  /** 会话过期清理周期(ms) */
  sessionPurgeIntervalMs: posIntEnv("SESSION_PURGE_INTERVAL_MS", 15 * 60 * 1000, 24 * 3600 * 1000),
  /** AI 响应缓存最大条数 */
  cacheMaxEntries: posIntEnv("CACHE_MAX_ENTRIES", 2000, 100000),
  /** AI 响应缓存单条 responseJson 长度上限(bytes) */
  cacheMaxResponseBytes: posIntEnv("CACHE_MAX_RESPONSE_BYTES", 512 * 1024, 16 * 1024 * 1024),
  /** AI 响应缓存清理周期(ms) */
  cachePurgeIntervalMs: posIntEnv("CACHE_PURGE_INTERVAL_MS", 10 * 60 * 1000, 24 * 3600 * 1000),
  /** 通知去重 Map 清理周期(ms) */
  notifyDedupPurgeIntervalMs: posIntEnv("NOTIFY_DEDUP_PURGE_INTERVAL_MS", 60 * 1000, 3600 * 1000),
  /** 是否发送 HSTS 头(仅在 TLS 场景有意义) */
  enableHsts: boolEnv("ENABLE_HSTS", true),
} as const;

export type Env = typeof env;
