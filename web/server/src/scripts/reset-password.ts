/**
 * 重置 admin 密码(命令行工具)
 *
 * 用法:
 *   npm run reset-password -- admin@flymd.local
 *   然后在提示符输入新密码(不回显)
 *
 * 安全改动(W-1.7):
 * - 新口令**从 stdin 读取**,不再用 process.argv[3]。
 *   命令行参数会出现在 shell history 与 ps 输出里,属于凭据泄漏。
 * - 未通过 TTY 时从管道读(便于脚本化),同样不回显。
 */
import { env } from "../config/env.js";
import { createApp } from "../http/app.js";
import { hashPassword } from "../utils/crypto.js";
import readline from "node:readline";

const email = process.argv[2] || env.adminEmail;

if (!email) {
  console.error("用法: reset-password <email>");
  console.error("  或:  npm run reset-password -- admin@flymd.local");
  process.exit(1);
}

/** 从 stdin 读取一行(不回显) */
function readPasswordFromStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    const rl = readline.createInterface({ input: process.stdin, terminal: false });
    let buf = "";
    rl.on("line", (line) => {
      rl.close();
      resolve(line.trim());
    });
    rl.on("close", () => {
      if (!buf) reject(new Error("未读取到新密码"));
    });
    rl.on("error", reject);
    // 管道输入时直接读到 EOF
    process.stdin.on("data", (c) => {
      buf += c.toString();
    });
    process.stdin.on("end", () => {
      if (buf.trim()) {
        rl.close();
        resolve(buf.trim());
      }
    });
  });
}

(async () => {
  process.stderr.write(`请输入 ${email} 的新密码: `);
  let newPassword: string;
  try {
    newPassword = await readPasswordFromStdin();
  } catch (e) {
    console.error(`读取新密码失败:${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
  if (!newPassword) {
    console.error("新密码不能为空");
    process.exit(1);
  }
  if (newPassword.length < 8) {
    console.error("新密码至少 8 位");
    process.exit(1);
  }

  const app = await createApp();
  const u = app.database.findUserByEmail(email);
  if (!u) {
    console.error(`用户不存在: ${email}`);
    process.exit(1);
  }
  const db = app.database["db"] as any;
  db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(
    hashPassword(newPassword),
    u.id,
  );
  // 清空该用户所有会话(access + refresh),强制重新登录
  app.database.purgeUserData(u.id);
  await app.close();
  console.log(`✅ 密码已重置: ${email} (已清空该用户所有 session)`);
  process.exit(0);
})();
