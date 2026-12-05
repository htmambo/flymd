/**
 * Settings 业务服务
 *
 * 关键设计:
 * - value 在 DB 里存 JSON 字符串
 * - 对外返回时,**API_KEY 类敏感字段做脱敏**(只回显后 4 位)
 * - 写入时必须由 admin role 完成(API 层 enforce)
 *
 * 凭据加密(W-1.4):
 * - 写入时:key 命中 /(key|token|secret)/i 的值用 AES-256-GCM 加密,
 *   并加 `enc:v1:` 前缀标识密文。
 * - 读取时:带 `enc:v1:` 前缀的值自动解密;不带前缀的按明文兼容处理。
 * - 解密失败**不**静默回退明文(会掩盖密文损坏/主密钥不匹配),直接抛错。
 */
import { DatabaseClient } from "../db/database.js";
import { encryptSecret, readSecret, isEncrypted } from "../utils/crypto.js";
import type { Setting, SettingCategory, SettingVisibility, ApiKeyValue, AIConfigValue } from "../types/settings.js";

const MASK_LEN = 4;

/** 敏感字段名判定:命中即视为凭据 */
const SECRET_KEY_RE = /(key|token|secret)/i;

/** 对 apiKey / token 类字段脱敏 */
function maskValue(value: unknown): unknown {
  if (value == null) return value;
  if (typeof value === "string") {
    if (value.length <= MASK_LEN + 2) return "****";
    return "****" + value.slice(-MASK_LEN);
  }
  if (typeof value === "object" && !Array.isArray(value)) {
    const obj = { ...(value as Record<string, unknown>) };
    for (const key of Object.keys(obj)) {
      const v = obj[key];
      if (typeof v === "string" && /(key|token|secret|password)/i.test(key)) {
        obj[key] = maskValue(v);
      } else if (typeof v === "object" && v !== null) {
        obj[key] = maskValue(v);
      }
    }
    return obj;
  }
  return value;
}

/**
 * 判定某个设置项的 key 是否属于凭据类。
 *
 * 取 key 的**最后一段**做判定(`ai.providers.x.apiKey` → `apiKey`)，
 * 避免 provider id 恰好含 "key/token/secret" 时误伤无关字段
 * (`ai.providers.mykey.baseUrl` 不应被加密)。
 */
export function isSecretSettingKey(key: string): boolean {
  const k = String(key || "");
  if (!k) return false;
  const last = k.includes(".") ? k.slice(k.lastIndexOf(".") + 1) : k;
  return SECRET_KEY_RE.test(last);
}

/**
 * 递归加密设置值中的凭据字段。
 *
 * - `force` 为 true 时:整个值(字符串)加密 —— 用于 key 命中 /(key|token|secret)/i 的设置项。
 * - 否则只递归处理对象内部,加密**字段名**命中规则的子值。
 * - 已经带 `enc:v1:` 前缀的值原样保留(幂等,不会二次加密)。
 */
export function encryptSettingValue(value: unknown, force = false): unknown {
  if (typeof value === "string") {
    if (!value) return value;
    if (isEncrypted(value)) return value;
    if (!force) return value;
    return encryptSecret(value);
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const obj: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (typeof v === "string" && SECRET_KEY_RE.test(k)) {
        obj[k] = v && !isEncrypted(v) ? encryptSecret(v) : v;
      } else if (v && typeof v === "object") {
        obj[k] = encryptSettingValue(v);
      } else {
        obj[k] = v;
      }
    }
    return obj;
  }
  return value;
}

/**
 * 递归解密设置值中的密文字段。
 * 解密失败会抛错(不静默回退),由调用方决定如何处理。
 */
export function decryptSettingValue(value: unknown): unknown {
  if (typeof value === "string") {
    if (!isEncrypted(value)) return value;
    return readSecret(value);
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const obj: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      obj[k] = decryptSettingValue(v);
    }
    return obj;
  }
  return value;
}

/** 脱敏后的设置 */
export type SafeSetting = Omit<Setting, "value"> & { value: unknown };

export class SettingsService {
  constructor(private db: DatabaseClient) {}

  /** 列出设置(默认脱敏) */
  list(opts: { category?: SettingCategory; visibility?: SettingVisibility; unmask?: boolean } = {}): SafeSetting[] {
    const items = this.db.listSettings(opts);
    return items.map((s) => {
      const value = decryptSettingValue(s.value);
      return {
        ...s,
        value: opts.unmask ? value : maskValue(value),
      };
    });
  }

  get(key: string, opts: { unmask?: boolean } = {}): SafeSetting | null {
    const s = this.db.getSetting(key);
    if (!s) return null;
    const value = decryptSettingValue(s.value);
    return {
      ...s,
      value: opts.unmask ? value : maskValue(value),
    };
  }

  upsert(opts: {
    key: string;
    value: unknown;
    category: SettingCategory;
    visibility?: SettingVisibility;
    description?: string;
    updatedBy: string;
  }): SafeSetting {
    if (!opts.key) throw new Error("key 不能为空");
    if (!opts.value && opts.value !== false && opts.value !== 0) {
      throw new Error("value 不能为空");
    }
    // 写入前加密:key 命中 /(key|token|secret)/i 的设置项整体加密;
    // 其它设置项若内部含凭据字段(如 ai.providers.<id> 的对象)也递归加密。
    const stored = encryptSettingValue(opts.value, isSecretSettingKey(opts.key));
    const s = this.db.upsertSetting({
      key: opts.key,
      value: stored,
      category: opts.category,
      visibility: opts.visibility,
      description: opts.description,
      updatedBy: opts.updatedBy,
    });
    return { ...s, value: maskValue(decryptSettingValue(s.value)) };
  }

  delete(key: string): boolean {
    return this.db.deleteSetting(key);
  }

  /** 按 category 分组返回 */
  listGrouped(opts: { unmask?: boolean } = {}): Record<SettingCategory, SafeSetting[]> {
    const all = this.list({ unmask: opts.unmask });
    const out: Record<SettingCategory, SafeSetting[]> = {
      ai: [],
      apikey: [],
      system: [],
      user: [],
    };
    for (const s of all) {
      out[s.category].push(s);
    }
    return out;
  }

  /** 辅助:把 AIConfigValue 类型转回 raw value(用于内部存储) */
  buildAIConfig(input: Partial<AIConfigValue>): AIConfigValue {
    return {
      provider: input.provider || "openai",
      baseUrl: input.baseUrl,
      apiKey: input.apiKey,
      defaultModel: input.defaultModel,
      enabled: input.enabled !== false,
      temperature: input.temperature,
      maxTokens: input.maxTokens,
    };
  }

  /** 辅助:把 ApiKeyValue 类型转回 raw value */
  buildApiKey(input: Partial<ApiKeyValue>): ApiKeyValue {
    return {
      service: input.service || "custom",
      label: input.label,
      apiKey: input.apiKey || "",
      baseUrl: input.baseUrl,
      enabled: input.enabled !== false,
    };
  }
}
