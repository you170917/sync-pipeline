// Pages Function：把同源 /api/* 请求代理到 API Worker（对外只暴露 pages.dev 域名，前端无需跨域）
// 上游 Worker 地址由环境变量 API_ORIGIN 提供（Pages 项目 Secret），不写入代码

export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const origin = (env && env.API_ORIGIN) || "";
  if (!origin) return new Response("API origin not configured", { status: 500 });
  const target = origin.replace(/\/+$/, "") + url.pathname + url.search;

  const headers = new Headers(request.headers);
  headers.delete("host");
  // 防止客户端伪造代理密钥和限流 IP；由 Pages Function 统一写入可信值
  headers.delete("x-gw-token");
  headers.delete("x-gw-client-ip");
  if (env && env.PROXY_TOKEN) headers.set("X-GW-Token", env.PROXY_TOKEN);
  const clientIp = request.headers.get("CF-Connecting-IP") || "";
  if (clientIp) headers.set("X-GW-Client-IP", clientIp);

  let body = undefined;
  if (request.method !== "GET" && request.method !== "HEAD") {
    body = await request.arrayBuffer();
  }
  const upstream = await fetch(target, {
    method: request.method,
    headers,
    body,
    redirect: "manual",
  });
  const respHeaders = new Headers(upstream.headers);
  respHeaders.delete("set-cookie");
  return new Response(upstream.body, { status: upstream.status, headers: respHeaders });
}
