# WinRouter 公网服务端代理版

这是一个可部署到公网服务器的 Node.js 服务端代理项目。浏览器只访问本服务的同源接口，由服务端转发到 WinRouter，从而避开浏览器直接跨域请求的限制。

## 架构

```text
浏览器 HTTPS 页面
        ↓
Node.js 服务（本项目）
        ↓
https://api.winrouter.ai/api/v1/...
```

开放的代理路径仅包括：

```text
POST /api-proxy/auth/login
POST /api-proxy/auth/login/2fa
GET  /api-proxy/user/profile
GET  /api-proxy/keys
```

静态页面由 Node.js 服务直接托管：

```text
GET /
```

健康检查：

```text
GET /health
```

## 本地运行

要求 Node.js 18 或更高版本，无需安装第三方依赖。

```powershell
cd winrouter-public-proxy
copy .env.example .env
npm start
```

然后打开：

```text
http://127.0.0.1:8767
```

如果需要修改端口，可设置环境变量：

```powershell
$env:PORT="8767"
npm start
```

## 环境变量

复制 `.env.example` 为 `.env`，按实际部署环境修改。

| 变量 | 说明 |
|---|---|
| `PORT` | 服务监听端口，默认 `8767` |
| `HOST` | 监听地址，默认 `0.0.0.0`，供容器或反向代理访问 |
| `UPSTREAM_BASE_URL` | WinRouter 上游地址，默认 `https://api.winrouter.ai` |
| `ALLOWED_ORIGINS` | 允许的浏览器来源，多个来源用逗号分隔；同源部署可留空 |
| `UPSTREAM_TIMEOUT_MS` | 上游请求超时时间，默认 `30000` |
| `RATE_LIMIT_ENABLED` | 是否启用登录频率限制，默认 `true` |
| `LOGIN_RATE_LIMIT_MAX` | 每个 IP 在窗口内最多登录尝试次数，默认 `10` |
| `LOGIN_RATE_LIMIT_WINDOW_MS` | 登录频率窗口，默认 `60000` 毫秒 |

生产环境示例：

```env
PORT=8767
HOST=0.0.0.0
UPSTREAM_BASE_URL=https://api.winrouter.ai
ALLOWED_ORIGINS=https://viewer.example.com
UPSTREAM_TIMEOUT_MS=30000
RATE_LIMIT_ENABLED=true
```

## 公网部署要求

### 必须使用 HTTPS

不要直接把 `http://服务器IP:8767` 暴露给普通用户。推荐使用 Nginx、Caddy、云负载均衡或平台自带 HTTPS 反向代理。

Nginx 示例：

```nginx
server {
    listen 443 ssl http2;
    server_name viewer.example.com;

    ssl_certificate /path/to/fullchain.pem;
    ssl_certificate_key /path/to/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:8767;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 60s;
    }
}
```

### 启动服务

Linux 服务器示例：

```bash
cd /opt/winrouter-public-proxy
npm install --omit=dev
npm start
```

建议使用 PM2 或 systemd 常驻运行。

PM2 示例：

```bash
npm install -g pm2
pm2 start server.mjs --name winrouter-viewer
pm2 save
pm2 startup
```

systemd 示例：

```ini
[Unit]
Description=WinRouter Public Proxy
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/winrouter-public-proxy
Environment=NODE_ENV=production
Environment=PORT=8767
Environment=ALLOWED_ORIGINS=https://viewer.example.com
ExecStart=/usr/bin/node server.mjs
Restart=always
User=www-data

[Install]
WantedBy=multi-user.target
```

## Docker 部署

项目根目录包含 `Dockerfile` 和 `.dockerignore`。

```bash
docker build -t winrouter-public-proxy .
docker run -d \
  --name winrouter-viewer \
  -p 127.0.0.1:8767:8767 \
  -e ALLOWED_ORIGINS=https://viewer.example.com \
  winrouter-public-proxy
```

容器内服务监听 `0.0.0.0:8767`，前面仍建议放置 HTTPS 反向代理。

## 安全边界

- 服务端不保存账号、密码、JWT、refresh token 到数据库或日志。
- 前端不会把密码写入 `localStorage` 或 `sessionStorage`。
- 代理只允许访问登录、2FA、用户资料和令牌列表这几个必要接口，不是通用开放代理。
- 生产环境必须启用 HTTPS，并配置 `ALLOWED_ORIGINS`。
- 建议只给本人或可信人员使用；如果面向公众，还需要增加访问密码、登录鉴权、审计日志和更严格的速率限制。
- 不要在公开代码仓库提交 `.env`、证书、密钥或真实域名配置。
- 如果 WinRouter 登录启用 Turnstile、腾讯验证码、阿里云验证码、滑块或其他人机校验，当前服务端代理不会自动完成这些浏览器验证；需要接入对应校验服务或要求用户先在官方页面完成验证。

## 已实现功能

- 邮箱和密码登录；
- TOTP 二次验证；
- 登录后读取账户资料；
- 分页读取 API 令牌列表；
- 账户信息、令牌表格、原始 JSON 三个视图；
- 服务端来源校验、请求体大小限制、登录频率限制；
- 静态页面托管和健康检查；
- 无第三方 npm 依赖，Node.js 18+ 可直接运行。

## 常见问题

### 打开页面但登录请求失败

先检查服务健康检查：

```bash
curl https://viewer.example.com/health
```

再检查 Nginx 或平台是否把 `/api-proxy/` 路径转发到 Node 服务。

### 页面能打开，但上游返回 401

说明 WinRouter 拒绝了登录凭证、验证码或后续 JWT。请先在官方网页确认账号密码和二次验证是否正常。

### 登录返回 429

触发了服务端登录频率限制。等待窗口结束，或调整：

```env
LOGIN_RATE_LIMIT_MAX=10
LOGIN_RATE_LIMIT_WINDOW_MS=60000
```

### 部署后出现 CORS 错误

本方案设计为同源部署，前端请求 `/api-proxy/...`，不应出现浏览器 CORS 错误。若前端和 API 不在同一个域名或端口，需要配置 `ALLOWED_ORIGINS`，并确保反向代理正确传递 `Origin` 和 `X-Forwarded-*` 请求头。
