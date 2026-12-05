import { env } from "./config/env.js";
import { createApp } from "./http/app.js";
import { hashPassword } from "./utils/crypto.js";

/**
 * 优雅关闭(W-1.8)
 *
 * 收到 SIGTERM / SIGINT 时:
 * 1. 停止接收新连接(app.close() 会等待 in-flight 请求结束)
 * 2. 触发 onClose 钩子(停定时器 + 关数据库)
 * 3. 退出进程
 *
 * 超时兜底:若某些连接迟迟不结束,10s 后强制退出,避免容器停不下来被 SIGKILL。
 */
const SHUTDOWN_TIMEOUT_MS = 10_000;

async function main() {
  const app = await createApp();

  // 初始化 admin 账号(从 env 读)
  // 启动期的一次性操作,用同步版 hashPassword 即可(不在请求路径上)。
  if (env.adminEmail && env.adminPassword) {
    app.database.ensureAdmin(
      env.adminEmail,
      hashPassword(env.adminPassword),
      env.adminPassword,
    );
    app.log.info(`管理员账号已就绪: ${env.adminEmail}`);
  }

  await app.listen({ host: env.host, port: env.port });
  app.log.info(`flymd web server 已启动: http://${env.host}:${env.port}`);

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info(`收到 ${signal},开始优雅关闭…`);
    // 兜底定时器:避免连接不释放导致进程挂死
    const timer = setTimeout(() => {
      app.log.error("优雅关闭超时,强制退出");
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    timer.unref?.();
    try {
      await app.close();
      app.log.info("已关闭");
      process.exit(0);
    } catch (e) {
      app.log.error({ err: e }, "关闭过程中出错");
      process.exit(1);
    }
  };

  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((error) => {
  console.error("flymd web server 启动失败", error);
  process.exit(1);
});
