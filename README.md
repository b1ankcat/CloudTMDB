# CloudTMDB

一个部署在 Cloudflare Workers 上的 TMDB（The Movie Database）反向代理，让被墙或延迟高的地区也能直连 TMDB API 与图片 CDN，并利用 Cloudflare 边缘缓存降低回源、加速响应。

## 特性

- **完整路由映射** — `/3/*`、`/4/*` 透传到 `api.themoviedb.org`，`/t/p/*`、`/img/*` 透传到 `image.tmdb.org`
- **零改造接入** — 客户端只需把 `api.themoviedb.org` / `image.tmdb.org` 替换成你的 Worker 域名，其余请求方式、鉴权方式不变
- **双鉴权兼容** — v3 `api_key` 查询参数与 v4 `Authorization: Bearer` 头都原样转发
- **边缘缓存** — 图片默认缓存 30 天，公共只读 API（`/movie`、`/tv`、`/search`、`/discover` 等）缓存 5 分钟；用户态请求（账号、评分、会话）自动绕过缓存，不会串号
- **CORS 就绪** — 内置跨域头，浏览器端 SPA 可直接调用，无需额外网关
- **无状态** — 不落地任何用户数据，纯请求转发 + Cloudflare 边缘缓存

## 路由表

| 路径 | 目标 | 说明 |
|---|---|---|
| `/3/*` | `api.themoviedb.org/3/*` | TMDB API v3 |
| `/4/*` | `api.themoviedb.org/4/*` | TMDB API v4 |
| `/t/p/*` | `image.tmdb.org/t/p/*` | 图片原始路径 |
| `/image/t/p/*` | `image.tmdb.org/t/p/*` | 带 `/image` 前缀的图片路径 |
| `/img/*` | `image.tmdb.org/t/p/*` | 图片短别名，如 `/img/w500/xxx.jpg` |
| `/` | — | 说明页 / 健康检查 |

## 快速开始

### 1. 安装依赖

```bash
npm install
```

### 2. 本地开发

```bash
npm run dev
```

Worker 会在本地启动，默认监听 `http://localhost:8787`。

### 3. 部署

```bash
npm run deploy
```

首次部署需要先登录 Cloudflare（`npx wrangler login`），并在 [wrangler.toml](wrangler.toml) 中配置好你自己的自定义域名或使用 `workers.dev` 子域名。

### 4. 查看实时日志

```bash
npm run tail
```

## 使用示例

假设你的 Worker 域名是 `tmdb.example.com`：

```bash
# API v3，query 参数鉴权
curl "https://tmdb.example.com/3/movie/popular?api_key=YOUR_KEY"

# API v3，Bearer Token 鉴权（v4 token 同样适用于 v3 接口）
curl "https://tmdb.example.com/3/movie/550" \
  -H "Authorization: Bearer YOUR_V4_TOKEN"

# API v4
curl "https://tmdb.example.com/4/list/1" \
  -H "Authorization: Bearer YOUR_V4_TOKEN"

# 图片
curl "https://tmdb.example.com/t/p/w500/<poster_path>" -o poster.jpg
curl "https://tmdb.example.com/img/w500/<poster_path>" -o poster.jpg
```

在现有项目里接入时，只需把 base URL 替换掉：

```diff
- const API_BASE = "https://api.themoviedb.org";
- const IMG_BASE  = "https://image.tmdb.org";
+ const API_BASE = "https://tmdb.example.com";
+ const IMG_BASE  = "https://tmdb.example.com";
```

## 缓存策略

| 类型 | TTL | 说明 |
|---|---|---|
| 图片（`/t/p/*`、`/img/*`） | 30 天 | 图片内容不可变，长期缓存收益最大 |
| 公共只读 API（`movie`、`tv`、`search`、`discover` 等） | 5 分钟 | 平衡实时性与回源压力 |
| 用户态 API（账号、评分、会话相关） | 不缓存 | `Cache-Control: private, no-store`，避免跨用户串号 |

缓存状态可通过响应头 `X-Proxy-Cache` 观察：`HIT` / `MISS` / `BYPASS`。

## 配置

配置文件 [wrangler.toml](wrangler.toml)：

```toml
name = "tmdb"
main = "worker.js"
compatibility_date = "2025-01-01"

routes = [
  { pattern = "your-domain.com", custom_domain = true }
]
```

将 `routes` 中的 `pattern` 换成自己的域名（该域名的 zone 需托管在同一 Cloudflare 账号下），或删除该字段直接使用 `workers.dev` 子域名。

## 技术栈

- [Cloudflare Workers](https://workers.cloudflare.com/) — 边缘运行时
- [Wrangler](https://developers.cloudflare.com/workers/wrangler/) — CLI 工具链
- 零第三方依赖，纯 Fetch API 实现

## 安全说明

本项目仅做请求转发，不会拦截、记录或篡改你的 TMDB API Key / Token。但请注意：

- 该 Worker 对外公开，**不做任何鉴权**，任何人拿到你的域名都能借用它访问 TMDB（但仍需自带有效的 API Key/Token 才能获取数据）
- 若需限制访问来源，建议在 Cloudflare 侧配置 WAF 规则或在 Worker 中增加自定义鉴权逻辑
- 请勿在客户端硬编码明文 API Key，建议通过环境变量或后端代理注入

## License

[MIT](LICENSE)
