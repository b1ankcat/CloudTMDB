/**
 * CloudTMDB — 完美代理 TMDB API 与图片 CDN 的 Cloudflare Worker
 *
 * 路由规则（全部挂在 tmdb.centron.top 下）：
 *   /3/*            -> api.themoviedb.org/3/*        (TMDB API v3)
 *   /4/*            -> api.themoviedb.org/4/*        (TMDB API v4)
 *   /t/p/*          -> image.tmdb.org/t/p/*          (TMDB 原始图片路径)
 *   /image/t/p/*    -> image.tmdb.org/t/p/*          (带 /image 前缀的图片)
 *   /img/*          -> image.tmdb.org/t/p/*          (图片短别名: /img/w500/xxx.jpg)
 *   /                -> 返回说明页 / 健康检查
 *
 * 特性：
 *   - 透传 method / query / headers / body
 *   - 注入 CORS 头，浏览器端可直接跨域调用
 *   - 图片走 Cloudflare 边缘缓存（Cache API），大幅降低回源
 *   - 保留 v4 Bearer Token 与 v3 api_key 两种鉴权方式（原样透传）
 */

const UPSTREAM = {
  api: "api.themoviedb.org",
  image: "image.tmdb.org",
};

// hop-by-hop 头，转发时剥离
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailers",
  "transfer-encoding",
  "upgrade",
  "host",
]);

const IMAGE_CACHE_TTL = 60 * 60 * 24 * 30; // 图片缓存 30 天
const API_CACHE_TTL = 60 * 5; // API 缓存 5 分钟

// 只有这些 API 前缀返回的是"对所有人一致"的公共数据，才允许进边缘缓存。
// 其余（/3/account、/3/auth、/4/auth 等）一律绕过缓存，避免把某个用户的
// 私有响应缓存后发给另一个用户。
const PUBLIC_API_PREFIXES = [
  "/3/movie/",
  "/3/tv/",
  "/3/person/",
  "/3/collection/",
  "/3/company/",
  "/3/network/",
  "/3/keyword/",
  "/3/genre/",
  "/3/search/",
  "/3/discover/",
  "/3/trending/",
  "/3/find/",
  "/3/configuration",
  "/3/certification/",
  "/3/credit/",
  "/3/review/",
  "/3/watch/providers",
];

// 即使挂在公共前缀下，这些子路径也是按用户返回的，必须绕过缓存。
const PRIVATE_API_SEGMENTS = ["/account_states", "/rating", "/session"];

function corsHeaders(origin, request) {
  // 预检里客户端会声明真实要用的头，原样回显，避免自定义头被浏览器拦掉
  const requested = request && request.headers.get("Access-Control-Request-Headers");
  return {
    "Access-Control-Allow-Origin": origin || "*",
    "Access-Control-Allow-Methods": "GET,HEAD,POST,PUT,DELETE,OPTIONS",
    "Access-Control-Allow-Headers":
      requested || "Authorization,Content-Type,Accept,User-Agent,X-Requested-With",
    "Access-Control-Expose-Headers": "*",
    "Access-Control-Max-Age": "86400",
    // 响应随 Origin 变化，不加 Vary 会让浏览器/中间缓存把 A 站的响应喂给 B 站
    Vary: "Origin",
  };
}

function withCors(resp, origin, request) {
  const headers = new Headers(resp.headers);
  const cors = corsHeaders(origin, request);
  for (const [k, v] of Object.entries(cors)) headers.set(k, v);
  return new Response(resp.body, {
    status: resp.status,
    statusText: resp.statusText,
    headers,
  });
}

/** 该请求的响应是否可以放进边缘缓存 */
function isCacheable(request, target, url) {
  if (request.method !== "GET") return false;
  // Range 请求上游会返回 206，Cache API 不接受，且缓存键里不含 Range，
  // 一旦存下来会把分片响应发给请求完整资源的客户端
  if (request.headers.has("Range")) return false;

  if (target.kind === "image") return true;

  const p = url.pathname;
  if (PRIVATE_API_SEGMENTS.some((seg) => p.includes(seg))) return false;
  // 带会话参数的请求都是用户态的
  if (url.searchParams.has("session_id") || url.searchParams.has("guest_session_id")) {
    return false;
  }
  return PUBLIC_API_PREFIXES.some((prefix) => p.startsWith(prefix));
}

/** 决定目标源站与目标路径 */
function resolveTarget(url) {
  const p = url.pathname;

  if (p.startsWith("/3/") || p.startsWith("/4/") || p === "/3" || p === "/4") {
    return { host: UPSTREAM.api, path: p, kind: "api" };
  }
  if (p.startsWith("/t/p/")) {
    return { host: UPSTREAM.image, path: p, kind: "image" };
  }
  if (p.startsWith("/image/t/p/")) {
    return { host: UPSTREAM.image, path: p.replace(/^\/image/, ""), kind: "image" };
  }
  if (p.startsWith("/img/")) {
    return { host: UPSTREAM.image, path: "/t/p/" + p.slice("/img/".length), kind: "image" };
  }
  return null;
}

function buildUpstreamRequest(request, target, url) {
  const upstreamUrl = new URL(url.toString());
  upstreamUrl.hostname = target.host;
  upstreamUrl.protocol = "https:";
  upstreamUrl.port = "";
  upstreamUrl.pathname = target.path;

  const headers = new Headers();
  for (const [k, v] of request.headers.entries()) {
    if (HOP_BY_HOP.has(k.toLowerCase())) continue;
    headers.set(k, v);
  }
  // Host 由 upstreamUrl 决定，手动 set 会被运行时忽略，这里不再设置
  // 剥离 Cloudflare 注入的客户端标识，避免源站按边缘 IP 处理
  headers.delete("cf-connecting-ip");
  headers.delete("cf-ipcountry");
  headers.delete("cf-ray");
  headers.delete("cf-visitor");
  headers.delete("x-forwarded-for");
  headers.delete("x-forwarded-proto");
  headers.delete("x-real-ip");

  const init = {
    method: request.method,
    headers,
    redirect: "follow",
  };
  if (!["GET", "HEAD"].includes(request.method)) {
    init.body = request.body;
  }
  return new Request(upstreamUrl.toString(), init);
}

function landingPage(host) {
  const body = `CloudTMDB proxy is running.

Base: https://${host}

  API v3 :  https://${host}/3/movie/popular?api_key=YOUR_KEY
  API v3 :  https://${host}/3/movie/550  (Header: Authorization: Bearer <v4 token>)
  API v4 :  https://${host}/4/list/...
  Image  :  https://${host}/t/p/w500/<poster_path>
  Image  :  https://${host}/img/w500/<poster_path>
  Config :  https://${host}/3/configuration

Replace in your app:
  api.themoviedb.org  ->  ${host}
  image.tmdb.org      ->  ${host}
`;
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin");

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(origin, request) });
    }

    if (url.pathname === "/favicon.ico") return new Response(null, { status: 204 });
    if (url.pathname === "/") return withCors(landingPage(url.host), origin, request);

    const target = resolveTarget(url);
    if (!target) {
      return withCors(
        new Response(
          JSON.stringify({
            success: false,
            status_message:
              "Unknown path. Use /3/*, /4/* for API or /t/p/*, /img/* for images.",
          }),
          { status: 404, headers: { "Content-Type": "application/json" } }
        ),
        origin,
        request
      );
    }

    const cache = caches.default;
    const cacheable = isCacheable(request, target, url);
    // 缓存键保留完整 URL（含 api_key）：不同凭据不共享缓存条目，
    // 无凭据的请求也无法命中别人用凭据换来的响应
    const cacheKey = new Request(url.toString(), { method: "GET" });

    if (cacheable) {
      const cached = await cache.match(cacheKey);
      if (cached) {
        const resp = withCors(cached, origin, request);
        resp.headers.set("X-Proxy-Cache", "HIT");
        return resp;
      }
    }

    const upstreamReq = buildUpstreamRequest(request, target, url);

    let upstreamResp;
    try {
      upstreamResp = await fetch(upstreamReq);
    } catch (err) {
      return withCors(
        new Response(
          JSON.stringify({
            success: false,
            status_message: "Upstream fetch failed: " + err.message,
          }),
          { status: 502, headers: { "Content-Type": "application/json" } }
        ),
        origin,
        request
      );
    }

    const respHeaders = new Headers(upstreamResp.headers);
    respHeaders.delete("set-cookie");

    if (cacheable && upstreamResp.ok) {
      const ttl = target.kind === "image" ? IMAGE_CACHE_TTL : API_CACHE_TTL;
      respHeaders.set("Cache-Control", `public, max-age=${ttl}`);
    } else if (target.kind === "api") {
      // 用户态响应绝不能被浏览器或中间代理留存
      respHeaders.set("Cache-Control", "private, no-store");
    }

    const finalResp = new Response(upstreamResp.body, {
      status: upstreamResp.status,
      statusText: upstreamResp.statusText,
      headers: respHeaders,
    });

    if (cacheable && upstreamResp.ok) {
      // cache.put 对某些响应（如 206 / Vary: *）会 reject，
      // 不兜住会变成 waitUntil 里的未捕获异常
      ctx.waitUntil(cache.put(cacheKey, finalResp.clone()).catch(() => {}));
    }

    const out = withCors(finalResp, origin, request);
    out.headers.set("X-Proxy-Cache", cacheable ? "MISS" : "BYPASS");
    return out;
  },
};
