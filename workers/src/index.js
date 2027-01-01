// API Worker（plain ES module，无第三方依赖）
// 公开：/api/news, /api/news/:public_id, /api/tags, /api/health, /api/poster[/:id]
//   其中 /api/news*、/api/tags、/api/poster* 仅接受 Pages Function 代理请求（X-GW-Token == PROXY_TOKEN），
//   并按客户端 IP 做 Durable Object 全局限流；不再返回通配 CORS。
// 内部（Bearer INTERNAL_TOKEN）：/api/internal/sources/sync, /api/internal/items/batch,
//   /api/internal/items/recent, /api/internal/runs, /api/internal/source-health, /api/internal/purge-cache
// 管理（Bearer ADMIN_TOKEN）：/api/admin/sources[/:id]
// 定时备份触发：Worker Cron 每 10 分钟（:05/:15/...）检查 GitHub Actions 最近 9 分钟是否运行，超时则 workflow_dispatch
//   （需 Secrets 配置 GITHUB_DISPATCH_TOKEN，未配置时自动跳过）；同时清理过期分享海报（posters 表）

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8" };
const SOURCE_TYPES = ["rss", "html", "hn", "github_trending", "huggingface", "x_account"];
const SOURCE_ID_RE = /^[a-z0-9_]+$/;
const PUBLIC_ID_RE = /^[0-9a-f]{16}$/;
const POSTER_MAX_BYTES = 1024 * 1024; // 上传单张海报上限 1MB（base64 后约 1.37MB）
const POSTER_TTL_MS = 7 * 24 * 3600 * 1000; // 海报保留 7 天，由 Cron 清理
const POSTER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,59}$/;

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), { status, headers: { ...JSON_HEADERS, ...extra } });
}

function errorResp(code, message, status = 400) {
  return json({ error: { code, message } }, status);
}

function safeJsonParse(text, fallback) {
  try {
    const v = JSON.parse(text);
    return v === null || v === undefined ? fallback : v;
  } catch {
    return fallback;
  }
}

function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function checkBearer(request, env, name) {
  const expected = env[name];
  if (!expected) return false;
  const header = request.headers.get("Authorization") || "";
  if (!header.startsWith("Bearer ")) return false;
  return timingSafeEqual(header.slice(7).trim(), expected);
}

function newPublicId() {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function checkProxyToken(request, env) {
  const expected = env && env.PROXY_TOKEN;
  if (!expected) return false;
  return timingSafeEqual(request.headers.get("X-GW-Token") || "", expected);
}

function clientIpOf(request) {
  return (request.headers.get("X-GW-Client-IP") || "").trim() || "unknown";
}

async function allowRequest(env, scope, ip, limit, period = 60) {
  const binding = env && env.RATE_LIMITER;
  if (!binding) return true;
  try {
    const id = binding.idFromName(`${scope}:${ip}`);
    const stub = binding.get(id);
    const resp = await stub.fetch(`https://rate-limiter/${scope}?limit=${limit}&period=${period}`);
    if (!resp.ok) return true;
    const data = await resp.json();
    return !!(data && data.success);
  } catch {
    return true;
  }
}

// 全局精确按 IP 限流（Durable Object 单实例串行计数，避免 Workers Rate Limiting binding 的近似/单节点失效问题）
export class RateLimiter {
  constructor(state) {
    this.state = state;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const limit = Math.max(1, parseInt(url.searchParams.get("limit") || "1", 10) || 1);
    const periodMs = Math.max(1, parseInt(url.searchParams.get("period") || "60", 10) || 60) * 1000;
    const now = Date.now();
    const prev = await this.state.storage.get("window");
    const win = prev && typeof prev.start === "number" && now - prev.start < periodMs ? prev : { start: now, count: 0 };
    win.count += 1;
    await this.state.storage.put("window", win);
    return json({ success: win.count <= limit });
  }
}

function rateLimitedResp() {
  return json(
    { error: { code: "RATE_LIMITED", message: "访问过于频繁，请稍后再试" } },
    429,
    { "Retry-After": "60", "Cache-Control": "no-store" }
  );
}

function encodeCursor(publishedAt, id) {
  const raw = JSON.stringify([publishedAt, id]);
  const b64 = btoa(unescape(encodeURIComponent(raw)));
  return b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function decodeCursor(cursor) {
  if (!cursor) return null;
  try {
    let t = String(cursor).replace(/-/g, "+").replace(/_/g, "/");
    t += "=".repeat((4 - (t.length % 4)) % 4);
    const arr = JSON.parse(decodeURIComponent(escape(atob(t))));
    if (Array.isArray(arr) && arr.length === 2) return { published_at: String(arr[0]), id: Number(arr[1]) };
  } catch {
    return null;
  }
  return null;
}

function toBeijingIso(value) {
  if (value === null || value === undefined || value === "") return value;
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  const b = new Date(d.getTime() + 8 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, "0");
  return `${b.getUTCFullYear()}-${p(b.getUTCMonth() + 1)}-${p(b.getUTCDate())}T${p(b.getUTCHours())}:${p(b.getUTCMinutes())}:${p(b.getUTCSeconds())}+08:00`;
}

function domainOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

async function cachedJson(request, ctx, data, maxAge = 60) {
  const cache = typeof caches !== "undefined" ? caches.default : null;
  const resp = json(data, 200, { "Cache-Control": `public, max-age=${maxAge}` });
  if (cache && request.method === "GET") {
    try {
      ctx.waitUntil(cache.put(request, resp.clone()));
    } catch {
      /* ignore cache errors */
    }
  }
  return resp;
}

async function readCache(request, ctx) {
  const cache = typeof caches !== "undefined" ? caches.default : null;
  if (!cache || request.method !== "GET") return null;
  try {
    const hit = await cache.match(request);
    if (!hit) return null;
    return hit;
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------ public API

async function handleNewsList(request, env, ctx, url) {
  if (request.method !== "GET") return errorResp("METHOD_NOT_ALLOWED", "GET only", 405);
  if (!(await allowRequest(env, "list", clientIpOf(request), 30, 60))) return rateLimitedResp();
  const cacheKey = new Request(url.toString(), { method: "GET" });
  const hit = await readCache(cacheKey, ctx);
  if (hit) return hit;

  const limit = Math.min(50, Math.max(1, parseInt(url.searchParams.get("limit") || "20", 10) || 20));
  const tag = url.searchParams.get("tag") || "";
  const vendor = url.searchParams.get("vendor") || "";
  const since = url.searchParams.get("since") || "";
  const cursor = decodeCursor(url.searchParams.get("cursor") || "");

  const where = [];
  const binds = [];
  if (tag) {
    where.push("tag = ?");
    binds.push(tag);
  }
  if (vendor) {
    where.push("vendor = ?");
    binds.push(vendor);
  }
  if (since) {
    where.push("datetime(published_at) >= datetime(?)");
    binds.push(toBeijingIso(since));
  }
  if (cursor) {
    where.push("(datetime(published_at) < datetime(?) OR (datetime(published_at) = datetime(?) AND id < ?))");
    binds.push(cursor.published_at, cursor.published_at, cursor.id);
  }
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";

  const sql = `
    SELECT id, public_id, event_key, title_zh, summary_zh, tag, importance, vendor, source_id, source_name, source_type, source_url,
           published_at, score, is_ad, ad_payload_json,
           (SELECT COUNT(*) FROM item_links il WHERE il.event_key = items.event_key) AS related_links
    FROM items
    ${whereSql}
    ORDER BY datetime(published_at) DESC, id DESC
    LIMIT ?`;
  binds.push(limit + 1);
  const res = await env.DB.prepare(sql).bind(...binds).all();
  const rows = res.results || [];
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);

  // 卡片展示所有报道来源链接：主来源在前，其余关联来源按发布时间倒序
  const linksByEvent = new Map();
  const eventKeys = page.map((r) => r.event_key).filter(Boolean);
  if (eventKeys.length) {
    const placeholders = eventKeys.map(() => "?").join(",");
    const linksRes = await env.DB.prepare(
      `SELECT event_key, source_id, source_name, source_url, title, published_at
       FROM item_links
       WHERE event_key IN (${placeholders})
       ORDER BY (published_at IS NULL), datetime(published_at) DESC, id ASC`
    )
      .bind(...eventKeys)
      .all();
    for (const l of linksRes.results || []) {
      if (!l.event_key || !l.source_url) continue;
      if (!linksByEvent.has(l.event_key)) linksByEvent.set(l.event_key, []);
      linksByEvent.get(l.event_key).push({
        id: l.source_id || "",
        name: l.source_name || "",
        url: l.source_url,
      });
    }
  }

  const items = page.map((r) => {
    const links = [];
    const seen = new Set();
    const addLink = (l) => {
      const url = l && typeof l === "object" ? l.url : "";
      if (!url || seen.has(url)) return;
      seen.add(url);
      links.push({ id: (l && l.id) || "", name: (l && l.name) || "", url });
    };
    addLink({ id: r.source_id, name: r.source_name, url: r.source_url });
    for (const l of linksByEvent.get(r.event_key) || []) addLink(l);
    return {
      id: String(r.public_id),
      title: r.title_zh,
      summary: r.summary_zh,
      tag: r.tag,
      importance: r.importance,
      vendor: r.vendor,
      source: { id: r.source_id, name: r.source_name, url: r.source_url },
      links,
      related_count: links.length,
      published_at: toBeijingIso(r.published_at),
      is_ad: !!r.is_ad,
      ad: r.is_ad ? safeJsonParse(r.ad_payload_json, null) : undefined,
    };
  });
  const last = page[page.length - 1];
  const nextCursor = hasMore && last ? encodeCursor(toBeijingIso(last.published_at), last.id) : null;
  return cachedJson(cacheKey, ctx, { items, next_cursor: nextCursor, has_more: hasMore });
}

async function handleNewsDetail(request, env, ctx, url, idParam) {
  if (request.method !== "GET") return errorResp("METHOD_NOT_ALLOWED", "GET only", 405);
  if (!(await allowRequest(env, "detail", clientIpOf(request), 20, 60))) return rateLimitedResp();
  if (!PUBLIC_ID_RE.test(idParam)) return errorResp("NOT_FOUND", "话题不存在或已下线", 404);
  const cacheKey = new Request(url.toString(), { method: "GET" });
  const hit = await readCache(cacheKey, ctx);
  if (hit) return hit;

  const row = await env.DB.prepare("SELECT * FROM items WHERE public_id = ?").bind(idParam).first();
  if (!row) return errorResp("NOT_FOUND", "话题不存在或已下线", 404);

  const linksRes = await env.DB.prepare(
    "SELECT * FROM item_links WHERE event_key = ? ORDER BY (published_at IS NULL), datetime(published_at) DESC"
  ).bind(row.event_key).all();
  const links = linksRes.results || [];

  const timeline = [
    {
      time: toBeijingIso(row.published_at),
      title: row.raw_title || row.title_zh,
      source_name: row.source_name,
      url: row.source_url,
      is_primary: true,
    },
    ...links.map((l) => ({
      time: toBeijingIso(l.published_at),
      title: l.title || l.source_name,
      source_name: l.source_name,
      url: l.source_url,
      is_primary: false,
    })),
  ].sort((a, b) => String(b.time || "").localeCompare(String(a.time || "")));

  const data = {
    id: String(row.public_id),
    title: row.title_zh,
    summary: row.summary_zh,
    detail: row.detail_zh || row.summary_zh,
    highlights: safeJsonParse(row.highlights_json, []),
    images: safeJsonParse(row.images_json, []),
    tag: row.tag,
    importance: row.importance,
    vendor: row.vendor,
    published_at: toBeijingIso(row.published_at),
    source: {
      title: row.raw_title || row.title_zh,
      domain: domainOf(row.source_url),
      url: row.source_url,
    },
    related_count: timeline.length,
    timeline,
    is_ad: !!row.is_ad,
  };
  return cachedJson(cacheKey, ctx, data);
}

async function handleTags(request, env, ctx, url) {
  if (request.method !== "GET") return errorResp("METHOD_NOT_ALLOWED", "GET only", 405);
  if (!(await allowRequest(env, "list", clientIpOf(request), 30, 60))) return rateLimitedResp();
  const cacheKey = new Request(url.toString(), { method: "GET" });
  const hit = await readCache(cacheKey, ctx);
  if (hit) return hit;
  const res = await env.DB.prepare(
    "SELECT tag, COUNT(*) AS count FROM items WHERE is_ad = 0 GROUP BY tag ORDER BY count DESC, tag ASC"
  ).all();
  const tags = (res.results || []).map((r) => ({ key: r.tag, count: Number(r.count) }));
  return cachedJson(cacheKey, ctx, { tags });
}

// ------------------------------------------------------------------ internal API

async function handleSourcesSync(request, env) {
  if (request.method !== "POST") return errorResp("METHOD_NOT_ALLOWED", "POST only", 405);
  const body = await request.json().catch(() => null);
  const sources = body && Array.isArray(body.sources) ? body.sources : null;
  if (!sources) return errorResp("BAD_REQUEST", "body.sources[] is required");

  const now = new Date().toISOString();
  const existing = await env.DB.prepare(
    "SELECT id, name, type, enabled, config_json, override_status FROM sources WHERE origin = 'yaml'"
  ).all();
  const existingById = new Map((existing.results || []).map((r) => [r.id, r]));
  const incomingIds = new Set(sources.map((s) => s && s.id).filter(Boolean));

  const stmts = [];
  for (const s of sources) {
    if (!s || !s.id) continue;
    const configJson = JSON.stringify(s);
    const enabled = s.enabled === false ? 0 : 1;
    // 配置未变化则跳过写入，避免每次管线运行都全量 upsert 所有信源（D1 rows_written 限额）
    const prev = existingById.get(s.id);
    if (
      prev &&
      prev.name === (s.name || s.id) &&
      prev.type === (s.type || "") &&
      Number(prev.enabled) === enabled &&
      prev.config_json === configJson
    ) {
      continue;
    }
    stmts.push(
      env.DB.prepare(
        `INSERT INTO sources (id, name, type, origin, config_json, enabled, health, consecutive_failures, config_updated_at, updated_at, updated_by)
         VALUES (?, ?, ?, 'yaml', ?, ?, 'ok', 0, ?, ?, 'yaml-sync')
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name, type = excluded.type, config_json = excluded.config_json,
           enabled = excluded.enabled, config_updated_at = excluded.config_updated_at,
           updated_at = excluded.updated_at, updated_by = 'yaml-sync'`
      ).bind(s.id, s.name || s.id, s.type || "", configJson, enabled, now, now)
    );
  }
  for (const [id, prev] of existingById) {
    if (!incomingIds.has(id) && prev.override_status !== "deleted") {
      stmts.push(
        env.DB.prepare(
          "UPDATE sources SET override_status = 'deleted', updated_at = ?, updated_by = 'yaml-sync' WHERE id = ? AND origin = 'yaml'"
        ).bind(now, id)
      );
    }
  }
  if (stmts.length) await env.DB.batch(stmts);

  const allSources = await env.DB.prepare("SELECT * FROM sources ORDER BY id").all();
  const states = await env.DB.prepare("SELECT * FROM source_state").all();
  const stateMap = {};
  for (const st of states.results || []) {
    stateMap[st.source_id] = {
      etag: st.etag,
      last_modified: st.last_modified,
      last_external_id: st.last_external_id,
      last_published_at: st.last_published_at,
      extra: safeJsonParse(st.extra_json, {}),
    };
  }
  return json({
    sources: (allSources.results || []).map((r) => ({
      id: r.id,
      config: safeJsonParse(r.config_json, {}),
      origin: r.origin,
      base_enabled: !!r.enabled,
      override_status: r.override_status,
      health: r.health,
      consecutive_failures: r.consecutive_failures,
      last_success_at: r.last_success_at,
      last_error: r.last_error,
      last_item_at: r.last_item_at,
    })),
    states: stateMap,
  });
}

async function handleSourcesList(request, env) {
  if (request.method !== "GET") return errorResp("METHOD_NOT_ALLOWED", "GET only", 405);
  const all = await env.DB.prepare("SELECT * FROM sources ORDER BY id").all();
  return json({
    sources: (all.results || []).map((r) => ({
      id: r.id,
      config: safeJsonParse(r.config_json, {}),
      origin: r.origin,
      base_enabled: !!r.enabled,
      override_status: r.override_status,
      health: r.health,
      consecutive_failures: r.consecutive_failures,
      last_success_at: r.last_success_at,
      last_error: r.last_error,
      last_item_at: r.last_item_at,
    })),
  });
}

async function handleItemsBatch(request, env) {
  if (request.method !== "POST") return errorResp("METHOD_NOT_ALLOWED", "POST only", 405);
  const body = await request.json().catch(() => null);
  const items = body && Array.isArray(body.items) ? body.items : null;
  if (!items) return errorResp("BAD_REQUEST", "body.items[] is required");

  const now = new Date().toISOString();
  const nowBeijing = toBeijingIso(now);
  const stmts = [];
  for (const it of items) {
    const eventKey = String(it.event_key || "");
    if (!eventKey) continue;
    const publishedAt = it.published_at ? toBeijingIso(it.published_at) : nowBeijing;
    const publicId = newPublicId();
    stmts.push(
      env.DB.prepare(
        `INSERT INTO items (
          public_id, event_key, title_zh, summary_zh, detail_zh, tag, importance, entities_json, highlights_json, vendor,
          source_id, source_name, source_type, source_url, source_tier, published_at, first_seen_at, updated_at,
          score, heat, simhash, metrics_json, images_json, summary_status, quality_flags_json, raw_title, raw_excerpt, is_ad, ad_payload_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(event_key) DO UPDATE SET
          title_zh = excluded.title_zh, summary_zh = excluded.summary_zh, detail_zh = excluded.detail_zh,
          tag = excluded.tag, importance = excluded.importance, entities_json = excluded.entities_json,
          highlights_json = excluded.highlights_json, vendor = excluded.vendor,
          source_id = excluded.source_id, source_name = excluded.source_name, source_type = excluded.source_type,
          source_url = excluded.source_url, source_tier = excluded.source_tier, published_at = excluded.published_at,
          updated_at = excluded.updated_at, score = excluded.score, heat = excluded.heat, simhash = excluded.simhash,
          metrics_json = excluded.metrics_json,
          images_json = CASE WHEN excluded.images_json != '[]' THEN excluded.images_json ELSE items.images_json END,
          summary_status = excluded.summary_status,
          quality_flags_json = excluded.quality_flags_json, raw_title = excluded.raw_title, raw_excerpt = excluded.raw_excerpt`
      ).bind(
        publicId,
        eventKey,
        it.title_zh || "",
        it.summary_zh || "",
        it.detail_zh || "",
        it.tag || "其他",
        Number(it.importance || 3),
        JSON.stringify(it.entities || []),
        JSON.stringify(it.highlights || []),
        it.vendor || null,
        it.source_id || "",
        it.source_name || "",
        it.source_type || "",
        it.source_url || "",
        Number(it.source_tier || 2),
        publishedAt,
        it.first_seen_at || now,
        it.updated_at || now,
        Number(it.score || 0),
        Number(it.heat || 0),
        it.simhash || null,
        JSON.stringify(it.metrics || {}),
        JSON.stringify(Array.isArray(it.images) ? it.images : []),
        it.summary_status || "ok",
        JSON.stringify(it.quality_flags || []),
        it.raw_title || null,
        it.raw_excerpt || null,
        it.is_ad ? 1 : 0,
        it.is_ad && it.ad ? JSON.stringify(it.ad) : null
      )
    );
    for (const l of it.links || []) {
      if (!l || !l.source_url) continue;
      stmts.push(
        env.DB.prepare(
          `INSERT OR IGNORE INTO item_links (event_key, source_id, source_name, source_url, title, published_at, is_primary)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        ).bind(
          eventKey,
          l.source_id || "",
          l.source_name || "",
          l.source_url,
          l.title || null,
          l.published_at ? toBeijingIso(l.published_at) : null,
          l.is_primary ? 1 : 0
        )
      );
    }
  }
  if (stmts.length) {
    // D1 batch 上限约 100 条语句，分块执行
    for (let i = 0; i < stmts.length; i += 80) {
      await env.DB.batch(stmts.slice(i, i + 80));
    }
  }
  return json({ upserted: items.length });
}

async function handleRecentItems(request, env, url) {
  if (request.method !== "GET") return errorResp("METHOD_NOT_ALLOWED", "GET only", 405);
  const hours = Math.min(24 * 14, Math.max(1, parseInt(url.searchParams.get("hours") || "72", 10) || 72));
  const limit = Math.min(1000, Math.max(1, parseInt(url.searchParams.get("limit") || "600", 10) || 600));
  const since = toBeijingIso(new Date(Date.now() - hours * 3600 * 1000));
  const res = await env.DB.prepare(
    `SELECT event_key, source_id, source_url, raw_title, title_zh, simhash, published_at
     FROM items WHERE is_ad = 0 AND datetime(published_at) >= datetime(?) ORDER BY datetime(published_at) DESC LIMIT ?`
  )
    .bind(since, limit)
    .all();
  const linksRes = await env.DB.prepare(
    `SELECT il.event_key, il.source_url FROM item_links il
     JOIN items i ON i.event_key = il.event_key
     WHERE i.is_ad = 0 AND datetime(i.published_at) >= datetime(?) LIMIT 2000`
  )
    .bind(since)
    .all();
  const linkMap = {};
  for (const l of linksRes.results || []) {
    if (!l.event_key || !l.source_url) continue;
    if (!linkMap[l.event_key]) linkMap[l.event_key] = [];
    linkMap[l.event_key].push(l.source_url);
  }
  const items = (res.results || []).map((r) => ({
    event_key: r.event_key,
    source_id: r.source_id,
    source_url: r.source_url,
    raw_title: r.raw_title,
    title_zh: r.title_zh,
    simhash: r.simhash,
    published_at: r.published_at,
    link_urls: linkMap[r.event_key] || [],
  }));
  return json({ items, count: items.length });
}

async function handleRuns(request, env) {
  if (request.method !== "POST") return errorResp("METHOD_NOT_ALLOWED", "POST only", 405);
  const body = await request.json().catch(() => null);
  if (!body || !body.id) return errorResp("BAD_REQUEST", "body.id is required");
  await env.DB.prepare(
    `INSERT INTO ingest_runs (id, started_at, finished_at, status, stats_json, llm_tokens, error)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET finished_at = excluded.finished_at, status = excluded.status,
       stats_json = excluded.stats_json, llm_tokens = excluded.llm_tokens, error = excluded.error`
  )
    .bind(
      body.id,
      body.started_at || new Date().toISOString(),
      body.finished_at || null,
      body.status || "success",
      typeof body.stats_json === "string" ? body.stats_json : JSON.stringify(body.stats || {}),
      Number(body.llm_tokens || 0),
      body.error || null
    )
    .run();
  return json({ ok: true });
}

async function handleSourceHealth(request, env) {
  if (request.method !== "POST") return errorResp("METHOD_NOT_ALLOWED", "POST only", 405);
  const body = await request.json().catch(() => null);
  const updates = body && Array.isArray(body.updates) ? body.updates : null;
  if (!updates) return errorResp("BAD_REQUEST", "body.updates[] is required");
  const now = new Date().toISOString();
  const valid = updates.filter((u) => u && u.source_id);
  const ids = [...new Set(valid.map((u) => u.source_id))];
  const prevById = new Map();
  // D1 单条语句绑定变量上限 100，按 90 分块查询
  for (let i = 0; i < ids.length; i += 90) {
    const chunk = ids.slice(i, i + 90);
    const placeholders = chunk.map(() => "?").join(",");
    const res = await env.DB.prepare(
      `SELECT id, health, consecutive_failures, last_success_at, last_error, last_item_at FROM sources WHERE id IN (${placeholders})`
    )
      .bind(...chunk)
      .all();
    for (const r of res.results || []) prevById.set(r.id, r);
  }
  const stmts = [];
  for (const u of valid) {
    const health = u.health || "ok";
    const failures = Number(u.consecutive_failures || 0);
    const lastError = u.last_error || null;
    const lastItemAt = u.last_item_at || null;
    const prev = prevById.get(u.source_id);
    // 仅在健康状态实际变化（或首次抓到条目）时更新 sources 行，避免每轮全量写回
    const changed =
      !prev ||
      prev.health !== health ||
      Number(prev.consecutive_failures || 0) !== failures ||
      (prev.last_error || null) !== lastError ||
      (lastItemAt && lastItemAt !== prev.last_item_at) ||
      !prev.last_success_at;
    if (changed) {
      stmts.push(
        env.DB.prepare(
          `UPDATE sources SET health = ?, consecutive_failures = ?, last_success_at = COALESCE(?, last_success_at),
             last_error = ?, last_item_at = COALESCE(?, last_item_at), updated_at = ?
           WHERE id = ?`
        ).bind(
          health,
          failures,
          u.last_success_at || null,
          lastError,
          lastItemAt,
          now,
          u.source_id
        )
      );
    }
    const st = u.state || {};
    stmts.push(
      env.DB.prepare(
        `INSERT INTO source_state (source_id, etag, last_modified, last_external_id, last_published_at, extra_json)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(source_id) DO UPDATE SET etag = excluded.etag, last_modified = excluded.last_modified,
           last_external_id = excluded.last_external_id, last_published_at = excluded.last_published_at,
           extra_json = excluded.extra_json`
      ).bind(
        u.source_id,
        st.etag || null,
        st.last_modified || null,
        st.last_external_id || null,
        st.last_published_at || null,
        JSON.stringify(st.extra || {})
      )
    );
  }
  if (stmts.length) await env.DB.batch(stmts);
  return json({ ok: true, updated: updates.length });
}

async function handlePurgeCache(request) {
  if (request.method !== "POST") return errorResp("METHOD_NOT_ALLOWED", "POST only", 405);
  return json({ ok: true, note: "cache TTL 60s; no explicit purge" });
}

// ------------------------------------------------------------------ admin API

function validateSourceConfig(cfg) {
  const errors = [];
  if (!cfg || typeof cfg !== "object") return ["config must be an object"];
  if (typeof cfg.id !== "string" || !SOURCE_ID_RE.test(cfg.id)) errors.push("id must match ^[a-z0-9_]+$");
  if (typeof cfg.name !== "string" || !cfg.name.trim()) errors.push("name is required");
  if (!SOURCE_TYPES.includes(cfg.type)) errors.push(`type must be one of ${SOURCE_TYPES.join(", ")}`);
  const tier = cfg.tier === undefined ? 2 : cfg.tier;
  if (![0, 1, 2, 3].includes(tier)) errors.push("tier must be 0-3");
  if (["rss", "html"].includes(cfg.type) && !cfg.url) errors.push(`type=${cfg.type} requires url`);
  if (cfg.type === "x_account" && !cfg.handle) errors.push("type=x_account requires handle");
  if (cfg.type === "huggingface" && !(cfg.options && cfg.options.endpoint)) errors.push("type=huggingface requires options.endpoint");
  if (cfg.url && !/^https?:\/\//.test(String(cfg.url))) errors.push("url must start with http:// or https://");
  if (cfg.fetch_interval_min !== undefined && (typeof cfg.fetch_interval_min !== "number" || cfg.fetch_interval_min < 5)) {
    errors.push("fetch_interval_min must be >= 5");
  }
  if (cfg.max_items_per_run !== undefined && (typeof cfg.max_items_per_run !== "number" || cfg.max_items_per_run < 1 || cfg.max_items_per_run > 100)) {
    errors.push("max_items_per_run must be 1-100");
  }
  return errors;
}

async function audit(env, sourceId, action, payload, actor) {
  await env.DB.prepare(
    "INSERT INTO source_audit (source_id, action, payload_json, actor, created_at) VALUES (?, ?, ?, ?, ?)"
  )
    .bind(sourceId, action, JSON.stringify(payload || {}), actor, new Date().toISOString())
    .run();
}

async function handleAdminSources(request, env, url, sourceId) {
  const actor = "admin-token";
  const method = request.method;

  if (!sourceId) {
    if (method === "GET") {
      const all = await env.DB.prepare("SELECT * FROM sources ORDER BY id").all();
      return json({
        sources: (all.results || []).map((r) => ({
          id: r.id,
          config: safeJsonParse(r.config_json, {}),
          origin: r.origin,
          enabled: !!r.enabled,
          override_status: r.override_status,
          health: r.health,
          last_success_at: r.last_success_at,
          last_item_at: r.last_item_at,
          last_error: r.last_error,
        })),
      });
    }
    if (method === "POST") {
      const body = await request.json().catch(() => null);
      const cfg = body && body.config ? { ...body.config, id: body.id || body.config.id } : body;
      if (body && body.id && cfg && !cfg.id) cfg.id = body.id;
      const errors = validateSourceConfig(cfg);
      if (errors.length) return errorResp("VALIDATION_ERROR", errors.join("; "), 422);
      const now = new Date().toISOString();
      const exists = await env.DB.prepare("SELECT id FROM sources WHERE id = ?").bind(cfg.id).first();
      if (exists) return errorResp("CONFLICT", `source id already exists: ${cfg.id}`, 409);
      const enabled = cfg.enabled === false ? 0 : 1;
      await env.DB.prepare(
        `INSERT INTO sources (id, name, type, origin, config_json, enabled, health, consecutive_failures, config_updated_at, updated_at, updated_by)
         VALUES (?, ?, ?, 'admin', ?, ?, 'ok', 0, ?, ?, ?)`
      )
        .bind(cfg.id, cfg.name, cfg.type, JSON.stringify(cfg), enabled, now, now, actor)
        .run();
      await audit(env, cfg.id, "add", cfg, actor);
      return json({ ok: true, source: { id: cfg.id, config: cfg, origin: "admin", override_status: null } }, 201);
    }
    return errorResp("METHOD_NOT_ALLOWED", "GET/POST only", 405);
  }

  const row = await env.DB.prepare("SELECT * FROM sources WHERE id = ?").bind(sourceId).first();
  if (!row) return errorResp("NOT_FOUND", "source not found", 404);

  if (method === "PATCH") {
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object") return errorResp("BAD_REQUEST", "JSON body required");
    const cfg = safeJsonParse(row.config_json, {});
    const patch = body.config && typeof body.config === "object" ? body.config : body;
    for (const k of ["name", "type", "url", "handle", "vendor", "tier", "enabled", "fetch_interval_min", "max_items_per_run", "timeout_sec", "parser", "options", "filter", "tag_hint"]) {
      if (patch[k] !== undefined) cfg[k] = patch[k];
    }
    cfg.id = sourceId;
    const errors = validateSourceConfig(cfg);
    if (errors.length) return errorResp("VALIDATION_ERROR", errors.join("; "), 422);
    let override = row.override_status;
    if (typeof body.enabled === "boolean") {
      override = body.enabled ? (cfg.enabled === false ? "enabled" : null) : "disabled";
    }
    const now = new Date().toISOString();
    const enabled = cfg.enabled === false ? 0 : 1;
    await env.DB.prepare(
      `UPDATE sources SET name = ?, type = ?, config_json = ?, enabled = ?, override_status = ?,
         config_updated_at = ?, updated_at = ?, updated_by = ? WHERE id = ?`
    )
      .bind(cfg.name, cfg.type, JSON.stringify(cfg), enabled, override, now, now, actor, sourceId)
      .run();
    await audit(env, sourceId, "patch", body, actor);
    return json({ ok: true, id: sourceId, override_status: override, config: cfg });
  }

  if (method === "DELETE") {
    const hard = url.searchParams.get("hard") === "1";
    const now = new Date().toISOString();
    if (hard && row.origin === "admin") {
      await env.DB.prepare("DELETE FROM sources WHERE id = ?").bind(sourceId).run();
    } else {
      if (hard) return errorResp("BAD_REQUEST", "hard delete only allowed for origin=admin sources", 400);
      await env.DB.prepare("UPDATE sources SET override_status = 'deleted', updated_at = ?, updated_by = ? WHERE id = ?")
        .bind(now, actor, sourceId)
        .run();
    }
    await audit(env, sourceId, "delete", { hard }, actor);
    return json({ ok: true, id: sourceId, deleted: true, hard });
  }
  return errorResp("METHOD_NOT_ALLOWED", "PATCH/DELETE only", 405);
}

// ------------------------------------------------------------------ share poster hosting

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function bytesToBase64(buf) {
  const bytes = new Uint8Array(buf);
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function isPngBytes(bytes) {
  if (!bytes || bytes.length < 8) return false;
  for (let i = 0; i < 8; i++) if (bytes[i] !== PNG_MAGIC[i]) return false;
  return true;
}

function isJpegBytes(bytes) {
  return !!bytes && bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}

// POST /api/poster：接收前端 canvas 生成的海报（PNG/JPEG 原始二进制），存入 D1 并返回短链 id。
// 夸克/UC 等浏览器无法长按保存 blob:/data: 图片、也不认 <a download>，需要真实 http(s) 地址。
async function handlePosterUpload(request, env) {
  if (request.method !== "POST") return errorResp("METHOD_NOT_ALLOWED", "POST only", 405);
  if (!(await allowRequest(env, "poster_upload", clientIpOf(request), 12, 60))) return rateLimitedResp();
  const ct = (request.headers.get("content-type") || "").toLowerCase();
  if (!ct.startsWith("image/png") && !ct.startsWith("image/jpeg")) {
    return errorResp("UNSUPPORTED_MEDIA_TYPE", "content-type must be image/png or image/jpeg", 415);
  }
  const declared = Number(request.headers.get("content-length") || 0);
  if (declared > POSTER_MAX_BYTES) return errorResp("PAYLOAD_TOO_LARGE", "poster too large", 413);
  let buf;
  try {
    buf = await request.arrayBuffer();
  } catch {
    return errorResp("BAD_REQUEST", "cannot read body", 400);
  }
  if (!buf || buf.byteLength < 64) return errorResp("BAD_REQUEST", "empty poster", 400);
  if (buf.byteLength > POSTER_MAX_BYTES) return errorResp("PAYLOAD_TOO_LARGE", "poster too large", 413);
  const bytes = new Uint8Array(buf);
  if (!isPngBytes(bytes) && !isJpegBytes(bytes)) {
    return errorResp("UNSUPPORTED_MEDIA_TYPE", "body must be a png or jpeg image", 415);
  }
  const id = newPublicId();
  await env.DB.prepare("INSERT INTO posters (id, data, created_at) VALUES (?, ?, ?)")
    .bind(id, bytesToBase64(bytes), Date.now())
    .run();
  return json({ ok: true, id, url: `/api/poster/${id}` });
}

// GET /api/poster/:id[?download=1&name=xxx.png]：返回海报图片；?download=1 时加 attachment 响应头
async function handlePosterGet(request, env, url, id) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return errorResp("METHOD_NOT_ALLOWED", "GET only", 405);
  }
  if (!PUBLIC_ID_RE.test(id)) return errorResp("NOT_FOUND", "poster not found", 404);
  if (!(await allowRequest(env, "poster_get", clientIpOf(request), 120, 60))) return rateLimitedResp();
  const row = await env.DB.prepare("SELECT data, created_at FROM posters WHERE id = ?").bind(id).first();
  if (!row || Date.now() - Number(row.created_at || 0) > POSTER_TTL_MS) {
    return errorResp("NOT_FOUND", "poster not found", 404);
  }
  let bytes;
  try {
    bytes = base64ToBytes(row.data);
  } catch {
    return errorResp("INTERNAL_ERROR", "poster decode failed", 500);
  }
  const png = isPngBytes(bytes);
  const jpeg = !png && isJpegBytes(bytes);
  if (!png && !jpeg) return errorResp("INTERNAL_ERROR", "poster corrupted", 500);
  const download = url.searchParams.get("download") === "1";
  const rawName = url.searchParams.get("name") || "";
  let filename = rawName && POSTER_NAME_RE.test(rawName) ? rawName : png ? "ai-daily-poster.png" : "ai-daily-poster.jpg";
  const headers = {
    "content-type": png ? "image/png" : "image/jpeg",
    "content-length": String(bytes.byteLength),
    "cache-control": "public, max-age=604800, immutable",
    "x-content-type-options": "nosniff",
    "content-disposition": `${download ? "attachment" : "inline"}; filename="${filename}"`,
  };
  return new Response(request.method === "HEAD" ? null : bytes, { status: 200, headers });
}

async function cleanupPosters(env) {
  try {
    await env.DB.prepare("DELETE FROM posters WHERE created_at < ?").bind(Date.now() - POSTER_TTL_MS).run();
  } catch {
    /* 清理失败不影响其他定时任务 */
  }
}

// ------------------------------------------------------------------ cron fallback

async function handleScheduled(env) {
  const token = env.GITHUB_DISPATCH_TOKEN;
  if (!token) return; // 未配置外部触发 Token 时静默跳过，仅依赖 GitHub 自带 cron
  const repo = env.GITHUB_REPO || "you170917/sync-pipeline";
  const workflow = env.GITHUB_WORKFLOW || "pipeline.yml";
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "ai-daily-worker-cron",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  try {
    // 过去 9 分钟内已有运行记录则不重复触发（GitHub 计划任务每 10 分钟一次；Worker 在 :05/:15/... 错峰检查兜底）
    const runsResp = await fetch(
      `https://api.github.com/repos/${repo}/actions/workflows/${workflow}/runs?per_page=10`,
      { headers }
    );
    if (runsResp.ok) {
      const data = await runsResp.json();
      const now = Date.now();
      const recent = (data.workflow_runs || []).some((r) => {
        const created = Date.parse(r.created_at || "");
        return Number.isFinite(created) && now - created < 9 * 60 * 1000;
      });
      if (recent) return;
    } else if (runsResp.status === 401 || runsResp.status === 403) {
      return;
    }
    await fetch(
      `https://api.github.com/repos/${repo}/actions/workflows/${workflow}/dispatches`,
      {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ ref: env.GITHUB_REF || "main" }),
      }
    );
  } catch {
    /* 备份触发失败不影响公开 API */
  }
}

// ------------------------------------------------------------------ router

export default {
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(cleanupPosters(env));
    ctx.waitUntil(handleScheduled(env));
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    try {
      if (path === "/" || path === "/api/health") {
        return json({ ok: true, service: "ai-daily-api", time: new Date().toISOString() });
      }
      // 公网数据接口只接受 Pages Function 代理（同源前端），拒绝直连 Worker 与跨站 CORS
      if (
        path === "/api/news" ||
        path.startsWith("/api/news/") ||
        path === "/api/tags" ||
        path === "/api/poster" ||
        path.startsWith("/api/poster/")
      ) {
        if (!checkProxyToken(request, env)) return errorResp("FORBIDDEN", "forbidden", 403);
      }
      if (path === "/api/news") return await handleNewsList(request, env, ctx, url);
      if (path.startsWith("/api/news/")) {
        const id = decodeURIComponent(path.slice("/api/news/".length));
        return await handleNewsDetail(request, env, ctx, url, id);
      }
      if (path === "/api/tags") return await handleTags(request, env, ctx, url);
      if (path === "/api/poster") return await handlePosterUpload(request, env);
      if (path.startsWith("/api/poster/")) {
        const id = decodeURIComponent(path.slice("/api/poster/".length));
        return await handlePosterGet(request, env, url, id);
      }

      if (path.startsWith("/api/internal/")) {
        if (!checkBearer(request, env, "INTERNAL_TOKEN")) {
          return errorResp("UNAUTHORIZED", "invalid or missing internal token", 401);
        }
        if (path === "/api/internal/sources/sync") return await handleSourcesSync(request, env);
        if (path === "/api/internal/sources") return await handleSourcesList(request, env);
        if (path === "/api/internal/items/batch") return await handleItemsBatch(request, env);
        if (path === "/api/internal/items/recent") return await handleRecentItems(request, env, url);
        if (path === "/api/internal/runs") return await handleRuns(request, env);
        if (path === "/api/internal/source-health") return await handleSourceHealth(request, env);
        if (path === "/api/internal/purge-cache") return await handlePurgeCache(request, env);
        return errorResp("NOT_FOUND", "unknown internal endpoint", 404);
      }

      if (path.startsWith("/api/admin/")) {
        if (!checkBearer(request, env, "ADMIN_TOKEN")) {
          return errorResp("UNAUTHORIZED", "invalid or missing admin token", 401);
        }
        if (path === "/api/admin/sources") return await handleAdminSources(request, env, url, null);
        if (path.startsWith("/api/admin/sources/")) {
          const id = decodeURIComponent(path.slice("/api/admin/sources/".length));
          if (id.endsWith("/test")) {
            return errorResp("NOT_IMPLEMENTED", "请使用 CLI: python -m pipeline sources test <id>", 501);
          }
          return await handleAdminSources(request, env, url, id);
        }
        return errorResp("NOT_FOUND", "unknown admin endpoint", 404);
      }

      return errorResp("NOT_FOUND", "not found", 404);
    } catch (err) {
      return errorResp("INTERNAL_ERROR", err && err.message ? err.message : String(err), 500);
    }
  },
};
