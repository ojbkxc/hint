// hint 激活服务端 HTTP 层（零第三方依赖）。
// 路由前缀 /hint/api/；除 health 外全部 POST JSON。
/* global process, console, Buffer, URL, setTimeout */
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  createActivationService,
  createRateLimiter,
  normalizeIp,
  nowSeconds,
  resolveConfig,
} from "./lib.mjs";

const API_PREFIX = "/hint/api/";
const MAX_BODY_BYTES = 64 * 1024;
const OVERRIDE_KEYS = [
  "dbFile",
  "keyFile",
  "port",
  "host",
  "ratePerMin",
  "rateBurst",
  "trialIpPerDay",
  "trustProxy",
];

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function safePathname(rawUrl) {
  try {
    return new URL(rawUrl ?? "/", "http://localhost").pathname;
  } catch {
    return "/";
  }
}

function clientIp(req, trustProxy) {
  if (trustProxy) {
    const forwarded = req.headers["x-forwarded-for"];
    if (typeof forwarded === "string" && forwarded.length > 0) {
      const first = normalizeIp(forwarded.split(",")[0]);
      if (first) return first;
    }
    const realIp = req.headers["x-real-ip"];
    if (typeof realIp === "string") {
      const value = normalizeIp(realIp);
      if (value) return value;
    }
  }
  return normalizeIp(req.socket.remoteAddress) || "unknown";
}

// 日志脱敏：激活码最多保留前 8 位。
function maskCode(value) {
  return String(value ?? "").replace(/[^A-Za-z0-9-]/g, "").slice(0, 8);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const fail = (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    };
    req.on("data", (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        const err = new Error("body too large");
        err.code = "BODY_TOO_LARGE";
        fail(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text) {
        resolve(null);
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch (err) {
        err.code = "BAD_JSON";
        reject(err);
      }
    });
    req.on("error", fail);
  });
}

export function createActivationServer(options = {}) {
  const env = options.env ?? process.env;
  const config = { ...resolveConfig(env) };
  for (const key of OVERRIDE_KEYS) {
    if (options[key] !== undefined) config[key] = options[key];
  }
  const logger = options.logger ?? console;
  const service = createActivationService({
    dbFile: config.dbFile,
    keyFile: config.keyFile,
    now: options.now,
    logger,
    trialIpPerDay: config.trialIpPerDay,
  });
  const limiter = createRateLimiter({ perMinute: config.ratePerMin, burst: config.rateBurst });

  async function handleRequest(req, res) {
    const startedAt = Date.now();
    const pathname = safePathname(req.url);
    const ip = clientIp(req, config.trustProxy);
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");

    const reply = (status, body, extra = "") => {
      logger.log(
        `[activation] ${new Date().toISOString()} ${req.method ?? "-"} ${pathname} -> ${status} code=${body && body.code}${extra} ip=${ip} ${Date.now() - startedAt}ms`,
      );
      sendJson(res, status, body);
    };

    if (!pathname.startsWith(API_PREFIX)) {
      return reply(404, { code: 4, message: "未知接口" });
    }
    const route = pathname.slice(API_PREFIX.length);

    if (route === "health") {
      if (req.method !== "GET") return reply(405, { code: 4, message: "方法不允许" });
      return reply(200, { code: 0, ok: true, time: nowSeconds() });
    }

    if (!limiter(ip)) {
      return reply(429, { code: 6, message: "请求过于频繁" });
    }
    if (req.method !== "POST") return reply(405, { code: 4, message: "方法不允许" });

    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      if (err.code === "BODY_TOO_LARGE") return reply(413, { code: 4, message: "请求体过大" });
      return reply(400, { code: 4, message: "请求体不是合法 JSON" });
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return reply(400, { code: 4, message: "请求参数无效" });
    }

    const extra =
      route === "activate_by_code" && typeof body.code === "string" ? ` act=${maskCode(body.code)}` : "";
    try {
      let result;
      switch (route) {
        case "activate_by_code":
          result = await service.activateByCode(body, { ip });
          break;
        case "trial":
          result = await service.trial(body, { ip });
          break;
        case "verify":
          result = await service.verify(body, { ip });
          break;
        case "device_status":
          result = await service.deviceStatus(body, { ip });
          break;
        default:
          return reply(404, { code: 4, message: "未知接口" });
      }
      return reply(result.status, result.body, extra);
    } catch (err) {
      logger.error(`[activation] ${pathname} 处理失败: ${err && err.stack ? err.stack : err}`);
      return reply(500, { code: -1, message: "服务内部错误" }, extra);
    }
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      logger.error(`[activation] 未捕获异常: ${err && err.stack ? err.stack : err}`);
      if (!res.headersSent) {
        sendJson(res, 500, { code: -1, message: "服务内部错误" });
      } else {
        res.destroy();
      }
    });
  });

  return { server, config, service };
}

function isMainModule() {
  try {
    const entry = process.argv[1];
    if (!entry) return false;
    return import.meta.url === pathToFileURL(path.resolve(entry)).href;
  } catch {
    return false;
  }
}

function main() {
  let app;
  try {
    app = createActivationServer();
  } catch (err) {
    console.error(`[activation] 启动失败: ${err.message}`);
    process.exit(1);
  }
  const { server, config, service } = app;
  server.on("error", (err) => {
    console.error(`[activation] 监听失败: ${err.message}`);
    process.exit(1);
  });
  server.listen(config.port, config.host, () => {
    console.log(
      `[activation] 已启动 http://${config.host}:${config.port}  数据库=${config.dbFile}  密钥=${config.keyFile}  限流=${config.ratePerMin}/min`,
    );
    console.log(`[activation] 客户端公钥(base64): ${service.publicKeyB64}`);
  });
  const shutdown = (signal) => {
    console.log(`[activation] 收到 ${signal}，正在关闭…`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

if (isMainModule()) main();
