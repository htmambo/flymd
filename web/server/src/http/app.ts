/**
 * Fastify 应用工厂
 */
import cors from "@fastify/cors";
import fastifyStatic from "@fastify/static";
import Fastify from "fastify";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import fs from "node:fs";
import path from "node:path";
import { env } from "../config/env.js";
import { DatabaseClient, API_CALL_LOG_MAX_ROWS, API_CALL_LOG_MAX_AGE_SECONDS, API_CALL_LOG_PRUNE_INTERVAL_MS } from "../db/database.js";
import { AuthService } from "../services/auth.js";
import { SettingsService } from "../services/settings.js";
import { UsageService } from "../services/ai/usage.js";
import { CacheService } from "../services/ai/cache.js";
import { NotifyService } from "../services/notify/index.js";
import { setRouterDeps, setNotifyService } from "../services/ai/router.js";
import { RagService, FileIndexReader } from "../services/rag/index.js";
import { AiGatewayLlm, AiGatewayEmbedder } from "../services/rag/llm.js";
import { authPlugin } from "./plugins/auth.js";
import { registerAuthRoutes } from "./routes/auth.js";
import { registerAdminRoutes, registerSettingsUserRoutes } from "./routes/settings.js";
import { registerAiAdminRoutes } from "./routes/ai-admin.js";
import { registerNotifyAdminRoutes } from "./routes/notify-admin.js";
import { registerRagRoutes } from "./routes/rag.js";
import { registerHealthRoutes } from "./routes/health.js";
import { registerLegacyMockRoutes } from "./routes/legacy-mock.js";
import { assertMasterKeyPresent } from "../services/secrets.js";

declare module "fastify" {
  interface FastifyInstance {
    database: DatabaseClient;
    authService: AuthService;
    settingsService: SettingsService;
    usageService: UsageService;
    cacheService: CacheService;
    notifyService: NotifyService;
    ragService: RagService | null;
  }
}

function isBackendRequest(url: string): boolean {
  return (
    url.startsWith("/api/") ||
    url === "/health" ||
    url.startsWith("/asr/") ||
    url.startsWith("/ai/") ||
    url.startsWith("/xiaoshuo/") ||
    url.startsWith("/pdf/") ||
    url === "/" ||
    url === "/extensions.html" ||
    url === "/announcements.json" ||
    url === "/plugins/index.json" ||
    url === "/update-extra.json" ||
    url === "/favicon.ico" ||
    url === "/pdf/shop.png" ||
    url === "/Flymdnew.png"
  );
}

export async function createApp(): Promise<FastifyInstance> {
  const app = Fastify({
    logger: {
      transport: {
        target: "pino-pretty",
        options: { colorize: true, translateTime: "HH:MM:ss" },
      },
    },
  });

  // CORS：通配来源与 credentials 互斥。origin=* 时不允许携带凭据，
  // 避免浏览器端出现“任意站点携带 cookie 调用”的配置误用。
  await app.register(cors, {
    origin: env.corsOrigin,
    credentials: env.corsOrigin !== "*",
  });

  // DB + 服务
  const database = new DatabaseClient();
  // 主密钥校验:DB 里有 enc:v1: 密文但没有 FLYMD_MASTER_KEY → 拒绝启动(fail-closed)
  assertMasterKeyPresent(database);
  const authService = new AuthService(database);
  const settingsService = new SettingsService(database);
  const usageService = new UsageService(database);
  const cacheService = new CacheService(database);
  const notifyService = new NotifyService(database, settingsService);
  // 注入 router 依赖(usage + cache + notify),让 router 在每次 chat 时自动记录 + 命中缓存 + 错误告警
  setRouterDeps({ usage: usageService, cache: cacheService });
  setNotifyService(notifyService);
  app.decorate("database", database);
  app.decorate("authService", authService);
  app.decorate("settingsService", settingsService);
  app.decorate("usageService", usageService);
  app.decorate("cacheService", cacheService);
  app.decorate("notifyService", notifyService);

  // RAG 服务 — 构造失败不阻塞启动(比如没有 AI provider)
  let ragService: RagService | null = null;
  try {
    const ragLlm = new AiGatewayLlm({
      settings: settingsService,
      userId: null,
      requestId: "rag-service",
    });
    const ragEmbedder = new AiGatewayEmbedder({
      settings: settingsService,
    });
    ragService = new RagService({
      indexReader: new FileIndexReader(),
      embedder: ragEmbedder,
      llm: ragLlm,
    });
    app.log.info("RAG 服务已初始化");
  } catch (e) {
    app.log.warn({ err: e }, "RAG 服务初始化失败,/api/v1/rag/* 将返 503");
  }
  app.decorate("ragService", ragService);

  // 启动时清理过期 cache(可忽略失败)
  try {
    const purged = cacheService.purgeExpired();
    app.log.info(`AI 缓存启动清理: ${purged} 条过期记录`);
  } catch (e) {
    app.log.warn({ err: e }, "AI 缓存启动清理失败");
  }
  // 启动时清理超量告警历史
  try {
    const pruned = database.pruneAlerts(1000);
    if (pruned > 0) app.log.info(`告警历史清理: 删除 ${pruned} 条`);
  } catch (e) {
    app.log.warn({ err: e }, "告警历史清理失败");
  }

  // Auth 插件(全局 preHandler 注入 authUser)
  await app.register(authPlugin);

  // 路由
  await app.register(registerHealthRoutes);
  await app.register(registerAuthRoutes);
  await app.register(registerAdminRoutes);
  await app.register(registerSettingsUserRoutes);
  // legacy mock 端点默认不注册：含无鉴权 AI 代理与内置明文账号。
  // 需要兼容 mdeditor 旧引用时显式设置 ENABLE_LEGACY_MOCK=true。
  if (env.enableLegacyMock) {
    app.log.warn("legacy mock 端点已启用(ENABLE_LEGACY_MOCK=true)，请勿暴露到公网");
    await app.register(registerLegacyMockRoutes);
  } else {
    app.log.info("legacy mock 端点未启用(/asr/* /ai/* /xiaoshuo/* /pdf/* 返回 404)");
  }
  await app.register(registerAiAdminRoutes);
  await app.register(registerNotifyAdminRoutes);
  await app.register(registerRagRoutes);

  // 静态资源 + Vite dev middleware
  if (env.enableVite && env.nodeEnv === "development") {
    await registerViteWebMiddleware(app);
  } else {
    await registerProdWebStatic(app);
  }

  // ============================================================
  // 安全响应头(W-1.7)
  //
  // 手工设置而非引入 helmet:依赖面最小,且只需要这几条。
  // - X-Frame-Options: DENY  → 禁止被 iframe 嵌套(点击劫持)
  // - X-Content-Type-Options: nosniff → 禁止 MIME 嗅探
  // - Referrer-Policy: no-referrer → 不外泄 URL(含 token 的路径)
  // - HSTS:仅在 TLS 场景下发(http 明文下发 HSTS 会把浏览器锁死在 https)
  // ============================================================
  app.addHook("onSend", async (request, reply) => {
    reply.header("X-Frame-Options", "DENY");
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Referrer-Policy", "no-referrer");
    reply.header("X-Permitted-Cross-Domain-Policies", "none");
    // request.protocol 为 https 时才下发 HSTS
    if (env.enableHsts && request.protocol === "https") {
      reply.header("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    }
  });

  // ============================================================
  // 后台清理任务(W-1.7)
  //
  // - sessions 之前只在被访问时惰性删除,长期不登录的会话会一直留在库里
  // - AI 响应缓存之前没有周期清理
  // - api_call_logs 之前**全库无任何清理路径**,长跑服务下无限增长
  // 所有定时器都 .unref(),不阻止进程退出;app.close() 时统一清理。
  // ============================================================
  const timers: Array<ReturnType<typeof setInterval>> = [];
  timers.push(
    setInterval(() => {
      try {
        const n = database.purgeExpiredSessions();
        if (n > 0) app.log.info(`过期会话清理:${n} 条`);
      } catch (e) {
        app.log.warn({ err: e }, "会话清理失败");
      }
    }, env.sessionPurgeIntervalMs).unref?.() as unknown as ReturnType<typeof setInterval>,
  );
  timers.push(
    setInterval(() => {
      try {
        const n = cacheService.purgeExpired();
        if (n > 0) app.log.info(`AI 缓存清理:${n} 条`);
      } catch (e) {
        app.log.warn({ err: e }, "AI 缓存清理失败");
      }
    }, env.cachePurgeIntervalMs).unref?.() as unknown as ReturnType<typeof setInterval>,
  );
  // 用量日志保留策略:每日清理(30 天 / 最多 100,000 行)
  timers.push(
    setInterval(() => {
      try {
        const n = database.pruneApiCallLogs(
          API_CALL_LOG_MAX_ROWS,
          API_CALL_LOG_MAX_AGE_SECONDS,
        );
        if (n > 0) app.log.info(`API 用量日志清理:${n} 条`);
      } catch (e) {
        app.log.warn({ err: e }, "API 用量日志清理失败");
      }
    }, API_CALL_LOG_PRUNE_INTERVAL_MS).unref?.() as unknown as ReturnType<typeof setInterval>,
  );

  // 关闭时:停定时器 + 停 notify 定时器 + 关数据库
  app.addHook("onClose", async () => {
    for (const t of timers) clearInterval(t);
    notifyService.stop();
    database.close();
  });

  // 全局错误处理
  app.setErrorHandler((error, request, reply) => {
    app.log.error({ err: error, url: request.url }, "请求处理失败");
    if (reply.sent) return;
    return reply.code(500).send({ error: { message: "服务器内部错误" } });
  });

  return app;
}

// ============================================================
// 静态资源(Vite dev middleware 或 生产 dist)
// ============================================================

async function registerViteWebMiddleware(app: FastifyInstance) {
  const [{ createServer }, vuePlugin, tailwindPlugin] = await Promise.all([
    import("vite"),
    import("@vitejs/plugin-vue"),
    import("@tailwindcss/vite"),
  ]);
  // 手动配置(与 web-client/vite.config.ts 保持一致)。
  // 为什么不用 configFile: env.webViteConfigPath:
  //   - vite.config.ts 会在 ESM 项目里被 esbuild 编译成 .js + 用 exports.X 格式
  //     (在 "type":"module" 包下报 exports is not defined)
  //   - vite.config.mts 在 Vite 7 dev esbuild 加载时报 Could not resolve
  // 必须同时手动加 @vitejs/plugin-vue + @tailwindcss/vite,
  // 否则 .vue 文件报 "Install @vitejs/plugin-vue to handle .vue files"
  const webRoot = env.webDistPath.replace(/\/dist$/, "");
  const srcDir = (await import("node:url")).fileURLToPath(
    new URL("./src/", (await import("node:url")).pathToFileURL(webRoot + "/")),
  );
  const vite = await createServer({
    root: webRoot,
    configFile: false,
    plugins: [vuePlugin.default(), tailwindPlugin.default()],
    resolve: {
      alias: { "@": srcDir },
    },
    server: { middlewareMode: true },
    appType: "spa",
  });
  app.log.info("Vite dev middleware 已启用 (开发模式)");

  app.addHook("onRequest", async (request, reply) => {
    const url = request.raw.url || "/";
    if (isBackendRequest(url)) return;
    reply.hijack();
    try {
      await new Promise<void>((resolve, reject) => {
        vite.middlewares(request.raw, reply.raw, (err?: Error) => (err ? reject(err) : resolve()));
      });
    } catch (err) {
      app.log.error({ err }, "Vite 中间件错误");
      if (!reply.raw.headersSent) {
        reply.raw.statusCode = 500;
        reply.raw.setHeader("content-type", "text/plain; charset=utf-8");
      }
      if (!reply.raw.writableEnded) {
        reply.raw.end("前端开发中间件处理失败");
      }
    }
  });
}

async function registerProdWebStatic(app: FastifyInstance) {
  const dist = env.webDistPath;
  if (!fs.existsSync(dist)) {
    app.log.warn({ dist }, "web-client dist 不存在,跳过静态资源 serve(仅 API 可用)");
    return;
  }
  await app.register(fastifyStatic, { root: dist, prefix: "/", decorateReply: false });
  // SPA fallback:非 API 请求 → /app/index.html
  app.setNotFoundHandler(async (request: FastifyRequest, reply: FastifyReply) => {
    if (isBackendRequest(request.url)) {
      return reply.code(404).send({ error: { message: "Not Found" } });
    }
    const indexPath = path.join(dist, "index.html");
    if (!fs.existsSync(indexPath)) {
      return reply.code(404).send({ error: { message: "index.html not found" } });
    }
    return reply.type("text/html").send(fs.createReadStream(indexPath));
  });
  app.log.info({ dist }, "生产静态资源已注册");
}
