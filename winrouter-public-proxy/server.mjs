import http from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const PUBLIC_DIR = resolve(__dirname, "public");

const PORT = Number(process.env.PORT || 8767);
const HOST = process.env.HOST || "0.0.0.0";
const UPSTREAM_BASE_URL = (process.env.UPSTREAM_BASE_URL || "https://api.winrouter.ai").replace(/\/+$/, "");
const UPSTREAM_TIMEOUT_MS = Number(process.env.UPSTREAM_TIMEOUT_MS || 30000);
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || "")
  .split(",")
  .map((item) => item.trim())
  .filter(Boolean);
const RATE_LIMIT_ENABLED = process.env.RATE_LIMIT_ENABLED !== "false";
const LOGIN_RATE_LIMIT_MAX = Number(process.env.LOGIN_RATE_LIMIT_MAX || 10);
const LOGIN_RATE_LIMIT_WINDOW_MS = Number(process.env.LOGIN_RATE_LIMIT_WINDOW_MS || 60_000);

const MAX_BODY_BYTES = 128 * 1024;
const ALLOWED_METHODS = new Set(["GET", "POST"]);

// 只允许本工具需要的上游接口，避免把服务变成通用开放代理。
const ALLOWED_UPSTREAM_PATHS = new Set([
  "/api/v1/auth/login",
  "/api/v1/auth/login/2fa",
  "/api/v1/user/profile",
  "/api/v1/keys"
]);

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8"
};

const loginAttempts = new Map();

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    ...extraHeaders
  });
  res.end(body);
}

function clientIp(req) {
  // 仅在可信反向代理后使用 X-Forwarded-For；直连时使用 socket 地址。
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.trim()) {
    return forwarded.split(",")[0].trim();
  }
  return req.socket.remoteAddress || "unknown";
}

function checkLoginRateLimit(req) {
  if (!RATE_LIMIT_ENABLED) return true;

  const ip = clientIp(req);
  const now = Date.now();
  const record = loginAttempts.get(ip) || { count: 0, resetAt: now + LOGIN_RATE_LIMIT_WINDOW_MS };

  if (now > record.resetAt) {
    record.count = 0;
    record.resetAt = now + LOGIN_RATE_LIMIT_WINDOW_MS;
  }

  record.count += 1;
  loginAttempts.set(ip, record);

  if (record.count > LOGIN_RATE_LIMIT_MAX) {
    const retryAfter = Math.max(1, Math.ceil((record.resetAt - now) / 1000));
    return { allowed: false, retryAfter };
  }

  return { allowed: true, retryAfter: 0 };
}

function isAllowedOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // 同源 fetch、curl、服务器健康检查通常不带 Origin。
  if (ALLOWED_ORIGINS.length === 0) return true; // 未配置时由反代/同源部署使用。
  return ALLOWED_ORIGINS.includes(origin);
}

function readRequestBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    let size = 0;
    const chunks = [];

    req.on("data", (chunk) => {
      if (size > MAX_BODY_BYTES) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        rejectBody(new Error("REQUEST_BODY_TOO_LARGE"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => resolveBody(Buffer.concat(chunks)));
    req.on("error", rejectBody);
  });
}

function normalizeUpstreamPath(pathname, search) {
  if (!pathname.startsWith("/api-proxy/")) return null;

  let upstreamPath = pathname.slice("/api-proxy".length);
  if (!upstreamPath.startsWith("/")) upstreamPath = `/${upstreamPath}`;

  // 兼容前端直接写 /user/profile 的形式。
  if (!upstreamPath.startsWith("/api/v1/")) {
    upstreamPath = `/api/v1${upstreamPath}`;
  }

  if (!ALLOWED_UPSTREAM_PATHS.has(upstreamPath)) return null;
  return `${upstreamPath}${search || ""}`;
}

async function proxyToWinRouter(req, res, upstreamPath, body) {
  const upstreamUrl = new URL(UPSTREAM_BASE_URL + upstreamPath);
  const headers = {
    Accept: req.headers.accept || "application/json",
    "User-Agent": "WinRouter-Public-Proxy/1.0"
  };

  if (req.headers.authorization) headers.Authorization = req.headers.authorization;
  if (req.headers["content-type"]) headers["Content-Type"] = req.headers["content-type"];
  if (req.headers["x-user-ui-request"]) headers["X-User-UI-Request"] = req.headers["x-user-ui-request"];

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);

  try {
    const upstreamResponse = await fetch(upstreamUrl, {
      method: req.method,
      headers,
      body: req.method === "POST" ? body : undefined,
      signal: controller.signal,
      redirect: "manual"
    });

    const responseBody = await upstreamResponse.arrayBuffer();
    const responseHeaders = {
      "Content-Type": upstreamResponse.headers.get("content-type") || "application/json; charset=utf-8",
      "Cache-Control": "no-store"
    };

    res.writeHead(upstreamResponse.status, responseHeaders);
    res.end(Buffer.from(responseBody));
  } catch (error) {
    const status = error.name === "AbortError" ? 504 : 502;
    sendJson(res, status, {
      code: status,
      message: error.name === "AbortError" ? "上游请求超时" : "无法连接 WinRouter"
    });
  } finally {
    clearTimeout(timeout);
  }
}

async function serveStatic(req, res, pathname) {
  let relativePath = decodeURIComponent(pathname);
  if (relativePath === "/") relativePath = "/index.html";

  const safePath = normalize(relativePath).replace(/^[/\\]+/, "").replace(/^(\.\.[/\\])+/, "");
  const filePath = resolve(PUBLIC_DIR, safePath);
  const publicRoot = resolve(PUBLIC_DIR) + sep();

  if (filePath !== resolve(PUBLIC_DIR) && !filePath.startsWith(publicRoot)) {
    sendJson(res, 403, { code: 403, message: "Forbidden" });
    return;
  }

  try {
    const data = await readFile(filePath);
    const contentType = MIME_TYPES[extname(filePath).toLowerCase()] || "application/octet-stream";
    res.writeHead(200, {
      "Content-Type": contentType,
      "Content-Length": data.length,
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer"
    });
    res.end(data);
  } catch {
    sendJson(res, 404, { code: 404, message: "Not found" });
  }
}

function sep() {
  return process.platform === "win32" ? "\\" : "/";
}

const server = http.createServer(async (req, res) => {
  const requestOrigin = req.headers.origin;

  if (!isAllowedOrigin(req)) {
    sendJson(res, 403, { code: 403, message: "Origin not allowed" });
    return;
  }

  if (requestOrigin) {
    res.setHeader("Access-Control-Allow-Origin", requestOrigin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-User-UI-Request, Accept");
    res.setHeader("Access-Control-Max-Age", "600");
  }

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  if (!ALLOWED_METHODS.has(req.method)) {
    sendJson(res, 405, { code: 405, message: "Method not allowed" });
    return;
  }

  const parsedUrl = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const pathname = parsedUrl.pathname;

  if (pathname === "/health") {
    sendJson(res, 200, {
      ok: true,
      service: "winrouter-public-proxy",
      upstream: UPSTREAM_BASE_URL,
      time: new Date().toISOString()
    });
    return;
  }

  const upstreamPath = normalizeUpstreamPath(pathname, parsedUrl.search);
  if (upstreamPath) {
    let body = Buffer.alloc(0);

    if (req.method === "POST") {
      if (upstreamPath.endsWith("/auth/login") || upstreamPath.endsWith("/auth/login/2fa")) {
        const limit = checkLoginRateLimit(req);
        if (!limit.allowed) {
          res.setHeader("Retry-After", String(limit.retryAfter));
          sendJson(res, 429, { code: 429, message: "登录尝试过于频繁，请稍后再试" });
          return;
        }
      }

      try {
        body = await readRequestBody(req);
      } catch (error) {
        const status = error.message === "REQUEST_BODY_TOO_LARGE" ? 413 : 400;
        sendJson(res, status, { code: status, message: status === 413 ? "请求体过大" : "请求体读取失败" });
        return;
      }

      const contentType = req.headers["content-type"] || "";
      if (!contentType.includes("application/json")) {
        sendJson(res, 415, { code: 415, message: "仅支持 application/json" });
        return;
      }
    }

    await proxyToWinRouter(req, res, upstreamPath, body);
    return;
  }

  if (req.method === "GET") {
    await serveStatic(req, res, pathname);
    return;
  }

  sendJson(res, 404, { code: 404, message: "Not found" });
});

server.listen(PORT, HOST, () => {
  console.log(`WinRouter public proxy listening on http://${HOST}:${PORT}`);
  console.log(`Upstream: ${UPSTREAM_BASE_URL}`);
  console.log(`Allowed origins: ${ALLOWED_ORIGINS.length ? ALLOWED_ORIGINS.join(", ") : "same-origin only"}`);
});
