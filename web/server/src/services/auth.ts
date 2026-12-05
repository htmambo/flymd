/**
 * Auth 业务服务
 *
 * 安全设计(W-1.5):
 * - 账号枚举防护：用户不存在时**也**跑一次等价开销的 scrypt（dummy hash），
 *   抹平"存在 ~26ms / 不存在 ~0.01ms"的时序差。
 * - 禁用账号与密码错误返回**同一文案**，避免通过文案探测账号状态。
 * - 注册时"邮箱已存在"与其它失败**返回同一响应**（同样 200 + 同样结构），
 *   避免通过响应内容/状态码枚举已注册邮箱。
 */
import { DatabaseClient } from "../db/database.js";
import { verifyPasswordAsync, DUMMY_PASSWORD_HASH } from "../utils/crypto.js";
import type { AuthPayload, PublicUser, UserRole } from "../types/auth.js";

const NICK_MAX = 32;
const PWD_MIN = 8;
const PWD_MAX = 128;

/** 登录失败统一文案(不区分"用户不存在"/"密码错误"/"账号被禁用") */
const LOGIN_FAILED = "邮箱或密码不正确";

export class AuthService {
  constructor(private db: DatabaseClient) {}

  validateEmail(email: string): string {
    const e = String(email || "").trim().toLowerCase();
    if (!e || !e.includes("@") || e.length > 255) {
      throw new Error("邮箱格式不正确");
    }
    return e;
  }

  validatePassword(pwd: string): string {
    const p = String(pwd || "");
    if (p.length < PWD_MIN) throw new Error(`密码至少 ${PWD_MIN} 位`);
    if (p.length > PWD_MAX) throw new Error(`密码最多 ${PWD_MAX} 位`);
    return p;
  }

  validateNickname(name: string): string {
    const n = String(name || "").trim().slice(0, NICK_MAX);
    if (!n) throw new Error("昵称不能为空");
    return n;
  }

  async register(email: string, password: string, nickname?: string, role: UserRole = "user"): Promise<AuthPayload> {
    const e = this.validateEmail(email);
    const p = this.validatePassword(password);
    if (this.db.findUserByEmail(e)) {
      // 邮箱已注册：**不**直接报错，而是走与"注册成功"完全一致的响应路径，
      // 由路由层返回同样的 200 + 同样的数据结构，避免账号枚举。
      // 仍然做一次等价开销的哈希运算，抹平时序差。
      await verifyPasswordAsync(p, DUMMY_PASSWORD_HASH);
      throw new RegisterConflictError();
    }
    const n = nickname ? this.validateNickname(nickname) : e.split("@")[0];
    const user = await this.db.createUser({ email: e, password: p, nickname: n, role });
    return this.issueSession(user);
  }

  async login(email: string, password: string): Promise<AuthPayload> {
    const e = this.validateEmail(email);
    const p = this.validatePassword(password);
    const u = this.db.findUserByEmail(e);
    if (!u) {
      // 用户不存在：跑一次等价开销的 scrypt(dummy hash)抹平时序差
      await verifyPasswordAsync(p, DUMMY_PASSWORD_HASH);
      throw new Error(LOGIN_FAILED);
    }
    const ok = await verifyPasswordAsync(p, u.password_hash);
    // 禁用账号与密码错误返回同一文案(禁用账号也完成哈希运算,时序一致)
    if (!ok || u.status !== "active") {
      throw new Error(LOGIN_FAILED);
    }
    this.db.touchLastLogin(u.id);
    const publicUser = this.db.getPublicUserById(u.id);
    if (!publicUser) throw new Error(LOGIN_FAILED);
    return this.issueSession(publicUser);
  }

  refresh(refreshToken: string): AuthPayload {
    const session = this.db.refreshSession(refreshToken);
    const info = this.db.authenticateBearerToken(session.token);
    if (!info) throw new Error("刷新后的会话无效");
    return { ...session, user: info.user };
  }

  async changePassword(userId: string, currentPassword: string, nextPassword: string): Promise<void> {
    const p = this.validatePassword(nextPassword);
    await this.db.updatePassword(userId, currentPassword, p);
    // 改密后 revoke-all:吊销该用户全部会话(access + refresh),
    // 强制重新登录(否则已泄漏的旧令牌仍然有效)。
    this.db.revokeAllUserTokens(userId);
  }

  updateProfile(userId: string, nickname: string): PublicUser {
    const n = this.validateNickname(nickname);
    return this.db.updateProfile(userId, n);
  }

  private issueSession(user: PublicUser): AuthPayload {
    const session = this.db.createSession(user.id);
    return { ...session, user };
  }
}

/**
 * 注册冲突(邮箱已存在)专用错误。
 *
 * 路由层捕获它时返回**与成功完全相同**的状态码与数据结构，
 * 只在服务端日志里留痕,避免账号枚举。
 */
export class RegisterConflictError extends Error {
  constructor() {
    super("该邮箱已被注册");
    this.name = "RegisterConflictError";
  }
}
