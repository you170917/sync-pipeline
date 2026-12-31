// Pages Function：同源图片代理 /img?u=<encoded URL>
// 仅代理 X/Twitter 的图片 CDN（pbs.twimg.com）：该域名在部分网络无法直连，
// 由 Cloudflare 边缘回源获取并用 Cache API 缓存，前端把 pbs.twimg.com 的图片地址改写为 /img?u=...
// 白名单主机 + 仅图片响应，避免成为开放代理。

const ALLOWED_HOSTS = new Set(["pbs.twimg.com"]);
const MAX_BYTES = 15 * 1024 * 1024;
const CACHE_TTL_SECONDS = 86400;

function textResp(message, status) {
  return new Response(message, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  });
}

function parseTarget(url) {
  const raw = url.searchParams.get("u") || "";
  if (!raw) return null;
  let target;
  try {
    target = new URL(raw);
  } catch {
    return null;
  }
  if (target.protocol !== "https:") return null;
  if (!ALLOWED_HOSTS.has(target.hostname.toLowerCase())) return null;
  target.hash = "";
  return target;
}

export async function onRequest(context) {
  const { request } = context;
  if (request.method !== "GET" && request.method !== "HEAD") {
    return textResp("Method Not Allowed", 405);
  }
  const url = new URL(request.url);
  const target = parseTarget(url);
  if (!target) return textResp("Bad or forbidden image url", 400);

  const cache = typeof caches !== "undefined" ? caches.default : null;
  const cacheKey = new Request(`${url.origin}/img?u=${encodeURIComponent(target.href)}`, { method: "GET" });
  if (cache) {
    try {
      const hit = await cache.match(cacheKey);
      if (hit) {
        if (request.method === "HEAD") {
          return new Response(null, { status: 200, headers: hit.headers });
        }
        return hit;
      }
    } catch {
      /* ignore cache read errors */
    }
  }

  let upstream;
  try {
    upstream = await fetch(target.href, {
      method: "GET",
      headers: { Accept: "image/avif,image/webp,image/*,*/*;q=0.8" },
      redirect: "manual",
    });
  } catch {
    return textResp("Upstream image fetch failed", 502);
  }
  if (upstream.status !== 200) return textResp("Upstream image unavailable", 502);

  const contentType = (upstream.headers.get("content-type") || "").toLowerCase();
  if (!contentType.startsWith("image/")) return textResp("Upstream is not an image", 415);
  const contentLength = parseInt(upstream.headers.get("content-length") || "0", 10) || 0;
  if (contentLength > MAX_BYTES) return textResp("Image too large", 413);

  const headers = new Headers({
    "content-type": contentType,
    "cache-control": `public, max-age=${CACHE_TTL_SECONDS}, s-maxage=${CACHE_TTL_SECONDS * 7}`,
    "x-content-type-options": "nosniff",
  });
  if (contentLength > 0) headers.set("content-length", String(contentLength));
  if (request.method === "HEAD") return new Response(null, { status: 200, headers });
  const resp = new Response(upstream.body, { status: 200, headers });
  if (cache) {
    try {
      context.waitUntil(cache.put(cacheKey, resp.clone()));
    } catch {
      /* ignore cache write errors */
    }
  }
  return resp;
}
