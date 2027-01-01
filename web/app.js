/* Web/H5 前端（无构建依赖，原生 ES2020） */
(() => {
  "use strict";

  const CONFIGURED_API = String(window.APP_API_BASE || "").trim();
  const QUERY_API = (() => {
    try {
      return new URLSearchParams(location.search).get("api") || "";
    } catch {
      return "";
    }
  })();
  const API_BASE = (CONFIGURED_API || QUERY_API).replace(/\/+$/, "");
  const PAGE_SIZE = 20;

  const app = document.getElementById("app");
  const topSlot = document.getElementById("topbar-slot");
  const toastEl = document.getElementById("toast");
  const lightbox = document.getElementById("lightbox");
  const lightboxImg = document.getElementById("lightbox-img");
  const posterModal = document.getElementById("posterModal");
  const posterCanvas = document.getElementById("posterCanvas");
  const posterImg = document.getElementById("posterImg");
  const posterLoading = document.getElementById("posterLoading");
  const posterSave = document.getElementById("posterSave");
  const posterHint = document.getElementById("posterHint");
  const posterClose = document.getElementById("posterClose");
  const toTop = document.getElementById("toTop");

  // ------------------------------------------------------------------ icons
  const ICONS = {
    back: '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 5l-7 7 7 7"/></svg>',
    share: '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 16V2.5m-3.5 3.5L12 2.5 15.5 6"/><path d="M8 9H6a1.5 1.5 0 00-1.5 1.5V20A1.5 1.5 0 006 21.5h12a1.5 1.5 0 001.5-1.5v-9.5A1.5 1.5 0 0018 9h-2"/></svg>',
    link: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M10.5 13.5a4 4 0 005.66 0l3-3a4 4 0 10-5.66-5.66l-1.2 1.2"/><path d="M13.5 10.5a4 4 0 00-5.66 0l-3 3a4 4 0 105.66 5.66l1.2-1.2"/></svg>',
  };

  // ------------------------------------------------------------------ state
  const state = {
    route: "feed",
    feed: {
      items: [],
      cursor: null,
      hasMore: true,
      tag: "",
      loading: false,
      loaded: false,
      scrollY: 0,
      requestId: 0,
    },
    detailCache: new Map(),
    poster: { open: false, renderId: 0, id: "", link: "", blob: null, blobUrl: null, dataUrl: "", remoteUrl: "", remoteName: "" },
  };
  let observer = null;
  let toastTimer = null;

  // ------------------------------------------------------------------ utils
  function esc(value) {
    return String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }
  function safeImageUrl(url) {
    const value = String(url || "").trim();
    return /^https?:\/\//i.test(value) ? value : "";
  }
  // X 图片托管在 pbs.twimg.com（部分网络无法直连），统一走同源 /img 代理
  const IMAGE_PROXY_HOSTS = new Set(["pbs.twimg.com"]);
  function imageSrc(url) {
    const safe = safeImageUrl(url);
    if (!safe) return "";
    try {
      const u = new URL(safe);
      if (IMAGE_PROXY_HOSTS.has(u.hostname.toLowerCase())) {
        return `/img?u=${encodeURIComponent(safe)}`;
      }
    } catch {
      /* ignore */
    }
    return safe;
  }
  function openLightbox(url) {
    if (!lightbox || !lightboxImg) return;
    const safe = imageSrc(url);
    if (!safe || !lightbox.hidden) return;
    lightboxImg.src = safe;
    lightbox.hidden = false;
    document.body.style.overflow = "hidden";
  }
  function closeLightbox() {
    if (!lightbox || !lightboxImg || lightbox.hidden) return;
    lightbox.hidden = true;
    lightboxImg.removeAttribute("src");
    document.body.style.overflow = "";
  }
  function parseTime(iso) {
    if (!iso) return null;
    const t = new Date(iso);
    return Number.isNaN(t.getTime()) ? null : t;
  }
  function beijingDateParts(date) {
    const parts = new Intl.DateTimeFormat("zh-CN", {
      timeZone: "Asia/Shanghai",
      year: "numeric",
      month: "numeric",
      day: "numeric",
    }).formatToParts(date);
    const get = (type) => Number((parts.find((p) => p.type === type) || {}).value);
    return { year: get("year"), month: get("month"), day: get("day") };
  }
  function timeAgo(iso) {
    const t = parseTime(iso);
    if (!t) return "";
    const diff = Math.max(0, (Date.now() - t.getTime()) / 1000);
    if (diff < 60) return "刚刚";
    if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
    if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
    const bj = beijingDateParts(t);
    const nowBj = beijingDateParts(new Date());
    const sameYear = bj.year === nowBj.year;
    return `${bj.month} 月 ${bj.day} 日${sameYear ? "" : " " + bj.year}`;
  }
  function showToast(msg) {
    if (!toastEl) return;
    toastEl.textContent = msg;
    toastEl.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove("show"), 2000);
  }

  // ------------------------------------------------------------------ back to top
  function updateToTop() {
    if (!toTop) return;
    const y = window.scrollY || window.pageYOffset || 0;
    const visible = state.route === "feed" && y > Math.min(420, window.innerHeight * 0.6);
    toTop.classList.toggle("show", visible);
    toTop.setAttribute("aria-hidden", visible ? "false" : "true");
    toTop.tabIndex = visible ? 0 : -1;
  }

  let scrollTick = false;
  function onScroll() {
    if (scrollTick) return;
    scrollTick = true;
    requestAnimationFrame(() => {
      scrollTick = false;
      if (state.route === "feed") state.feed.scrollY = window.scrollY;
      updateToTop();
    });
  }

  function scrollToTop() {
    const reduce = !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
    window.scrollTo({ top: 0, behavior: reduce ? "auto" : "smooth" });
  }

  // 双击顶部 AI Daily：回到首页并整页刷新
  let reloading = false;
  function refreshHome() {
    if (reloading) return;
    reloading = true;
    try {
      history.replaceState({ feed: true }, "", "/" + location.search);
    } catch {
      /* ignore（本地 file:// 预览等场景） */
    }
    try {
      window.scrollTo(0, 0);
    } catch {
      /* ignore */
    }
    location.reload();
  }
  async function apiGet(path) {
    let resp;
    try {
      resp = await fetch(API_BASE + path, { headers: { Accept: "application/json" } });
    } catch {
      const err = new Error("网络连接失败，请稍后重试");
      err.network = true;
      throw err;
    }
    if (!resp.ok) {
      let message = `请求失败（${resp.status}）`;
      try {
        const body = await resp.json();
        if (body && body.error && body.error.message) message = body.error.message;
      } catch {
        /* ignore */
      }
      const err = new Error(message);
      err.status = resp.status;
      throw err;
    }
    return resp.json();
  }

  // ------------------------------------------------------------------ share poster
  function revokePosterBlob() {
    if (state.poster.blobUrl) {
      URL.revokeObjectURL(state.poster.blobUrl);
      state.poster.blobUrl = null;
    }
    state.poster.blob = null;
    state.poster.dataUrl = "";
    state.poster.remoteUrl = "";
    state.poster.remoteName = "";
  }

  function canvasToBlobAs(canvas, type, quality) {
    return new Promise((resolve) => {
      if (!canvas || typeof canvas.toBlob !== "function") {
        resolve(null);
        return;
      }
      try {
        canvas.toBlob((blob) => resolve(blob || null), type, quality);
      } catch {
        resolve(null);
      }
    });
  }

  function canvasToBlob(canvas) {
    return canvasToBlobAs(canvas, "image/png");
  }

  // toBlob 不可用或失败时，用 data URL 还原出 Blob（下载与系统分享都依赖 Blob）
  function dataUrlToBlob(dataUrl) {
    if (!dataUrl) return null;
    try {
      const parts = String(dataUrl).split(",");
      if (parts.length < 2) return null;
      const mime = (parts[0].match(/:(.*?);/) || [])[1] || "image/png";
      const bin = atob(parts[1]);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return new Blob([bytes], { type: mime });
    } catch {
      return null;
    }
  }

  function setPosterReady(ready) {
    if (posterLoading) posterLoading.hidden = ready;
    if (posterSave) {
      posterSave.setAttribute("aria-disabled", ready ? "false" : "true");
      if (!ready) {
        posterSave.setAttribute("href", "#");
        posterSave.removeAttribute("download");
      }
    }
    if (posterHint) posterHint.hidden = !(ready && IS_TOUCH);
  }

  function closePoster() {
    if (!posterModal || posterModal.hidden) return;
    state.poster.open = false;
    state.poster.renderId += 1;
    posterModal.hidden = true;
    document.body.classList.remove("poster-open");
    revokePosterBlob();
    if (posterImg) {
      posterImg.hidden = true;
      posterImg.removeAttribute("src");
    }
    if (posterCanvas) {
      posterCanvas.hidden = true;
      posterCanvas.width = 0;
      posterCanvas.height = 0;
    }
  }

  function posterBaseName(id) {
    const safe = String(id || "poster")
      .replace(/[^\w-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40);
    return safe || "poster";
  }

  function posterFilename(id, ext) {
    return `${posterBaseName(id)}.${ext || "png"}`;
  }

  function triggerDownload(url, filename) {
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.rel = "noopener";
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      a.remove();
      if (url.startsWith("blob:")) URL.revokeObjectURL(url);
    }, 4000);
  }

  const IS_TOUCH =
    (typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches) ||
    (typeof navigator !== "undefined" && navigator.maxTouchPoints > 0);

  const LONG_PRESS_TIP = "请长按海报图片，选择「保存图片」存入相册";
  const DOWNLOAD_FALLBACK_TIP = "已开始下载；若相册未显示，请长按海报图片保存";

  // 微信/QQ 内置浏览器的分享与下载能力不可靠（下载被拦截、分享到 QQ 的“保存到本地”常写入失败），
  // 这类环境直接用 data URL 图片引导长按保存
  function isInAppWeChatOrQQ() {
    const ua = (typeof navigator !== "undefined" && navigator.userAgent) || "";
    return /MicroMessenger/i.test(ua) || /(?:^|[\s;])QQ\/\d/i.test(ua);
  }

  // iOS 上系统分享面板最可靠（可直接存入相册）；安卓各家内核（含夸克/UC）对 share 支持参差不齐，
  // 统一让原生链接下载由系统下载器接管
  function isIOS() {
    const ua = (typeof navigator !== "undefined" && navigator.userAgent) || "";
    if (/iPad|iPhone|iPod/i.test(ua)) return true;
    return typeof navigator !== "undefined" && navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1;
  }

  // 手机浏览器（夸克/UC、安卓各家内核、iOS 第三方浏览器等）普遍无法可靠保存 blob:/data: 图片，
  // 也无法可靠触发 <a download>；统一把海报托管成真实 https 地址，让原生长按保存/下载器处理
  const POSTER_UPLOAD_MAX_BYTES = 1024 * 1024;

  async function uploadPosterBlob(blob) {
    if (!blob) return "";
    const ctrl = typeof AbortController === "function" ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), 8000) : null;
    try {
      const resp = await fetch(API_BASE + "/api/poster", {
        method: "POST",
        headers: { "Content-Type": blob.type || "image/png" },
        body: blob,
        signal: ctrl ? ctrl.signal : undefined,
      });
      if (!resp.ok) return "";
      const data = await resp.json();
      if (!data || !data.url || !/^\/api\/poster\/[0-9a-f]{16}$/.test(data.url)) return "";
      return API_BASE + data.url;
    } catch {
      return "";
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function downloadDataPoster(filename) {
    if (!state.poster.dataUrl) return false;
    try {
      triggerDownload(state.poster.dataUrl, filename);
      return true;
    } catch {
      return false;
    }
  }

  function remoteDownloadUrl(url, filename) {
    const sep = url.includes("?") ? "&" : "?";
    return `${url}${sep}download=1&name=${encodeURIComponent(filename)}`;
  }

  // 托管到 Worker 的海报：跳到带 Content-Disposition: attachment 的 https 地址，
  // 由夸克/UC 等原生下载器接管（<a download> + blob/data 在这些浏览器上无效）
  function saveRemotePoster() {
    const url = state.poster.remoteUrl;
    if (!url) return false;
    try {
      const name = state.poster.remoteName || posterFilename(state.poster.id);
      location.href = remoteDownloadUrl(url, name);
      showToast(DOWNLOAD_FALLBACK_TIP);
      return true;
    } catch {
      return false;
    }
  }

  function posterCanShare(filename) {
    const blob = state.poster.blob;
    if (!blob || typeof File !== "function") return false;
    if (typeof navigator === "undefined" || typeof navigator.share !== "function" || typeof navigator.canShare !== "function") {
      return false;
    }
    try {
      const file = new File([blob], filename, { type: "image/png" });
      return !!navigator.canShare({ files: [file] });
    } catch {
      return false;
    }
  }

  // 保存按钮是原生 <a>：安卓手机浏览器不拦截点击，让浏览器按默认链接导航下载
  // （保留用户手势，夸克/UC/各家系统浏览器才认；JS 触发的下载容易被拦截）
  function onPosterSaveClick(ev) {
    if (posterSave && posterSave.getAttribute("aria-disabled") === "true") {
      ev.preventDefault();
      return;
    }
    if (!state.poster.open || !posterCanvas || !posterCanvas.width) {
      ev.preventDefault();
      return;
    }
    const filename = posterFilename(state.poster.id);
    if (state.poster.remoteUrl && IS_TOUCH && !isInAppWeChatOrQQ()) {
      const hasHref = posterSave && posterSave.getAttribute("href") && posterSave.getAttribute("href") !== "#";
      if (!isIOS()) {
        // 安卓：放行原生 <a href> 下载
        if (hasHref) {
          showToast(DOWNLOAD_FALLBACK_TIP);
          return;
        }
      } else if (hasHref && posterCanShare(filename)) {
        // iOS：优先系统分享面板（可存入相册）
        ev.preventDefault();
        savePoster();
        return;
      } else if (hasHref) {
        // iOS 不支持文件分享时同样走原生链接导航
        showToast(DOWNLOAD_FALLBACK_TIP);
        return;
      }
    }
    ev.preventDefault();
    savePoster();
  }

  // 手机浏览器（Safari/Chrome/国产内核）对 <a download> + blob: URL 支持最好，
  // data: URL 的下载在多数手机浏览器上会被静默拦截（点了没反应），只作为兜底
  function downloadBlobPoster(filename) {
    const blob = state.poster.blob;
    if (!blob) return false;
    try {
      triggerDownload(URL.createObjectURL(blob), filename);
      return true;
    } catch {
      return false;
    }
  }

  function touchDownloadFallback(filename) {
    // 优先走托管后的 https 地址（夸克/UC/各家手机浏览器原生下载器都能识别 attachment），
    // 其次才退回 blob / data URL 下载
    if (state.poster.remoteUrl && saveRemotePoster()) return;
    const ok = downloadBlobPoster(filename) || downloadDataPoster(filename);
    showToast(ok ? DOWNLOAD_FALLBACK_TIP : LONG_PRESS_TIP);
  }

  function downloadPoster(filename) {
    try {
      if (state.poster.blob) {
        triggerDownload(URL.createObjectURL(state.poster.blob), filename);
      } else if (state.poster.dataUrl) {
        triggerDownload(state.poster.dataUrl, filename);
      } else {
        triggerDownload(posterCanvas.toDataURL("image/png"), filename);
      }
      showToast("海报已保存到本地");
    } catch {
      showToast("保存失败，请长按图片保存到相册");
    }
  }

  function savePosterOnTouch(filename) {
    if (isInAppWeChatOrQQ()) {
      showToast(LONG_PRESS_TIP);
      return;
    }
    const blob = state.poster.blob;
    let file = null;
    if (blob && typeof File === "function") {
      try {
        file = new File([blob], filename, { type: "image/png" });
      } catch {
        file = null;
      }
    }
    const canShare = !!file && posterCanShare(filename);
    if (!canShare) {
      // 不支持文件分享的手机浏览器：直接触发下载，同时提示可长按图片保存到相册
      touchDownloadFallback(filename);
      return;
    }
    let settled = false;
    let userAway = false;
    const startedAt = Date.now();
    const markHidden = () => {
      if (document.hidden) userAway = true;
    };
    const markAway = () => {
      userAway = true;
    };
    document.addEventListener("visibilitychange", markHidden);
    window.addEventListener("blur", markAway);
    const cleanup = () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", markHidden);
      window.removeEventListener("blur", markAway);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      // 少数浏览器声称支持分享却没有弹出面板，改用下载 + 长按保存提示兜底
      try {
        if (!document.hidden && !userAway) touchDownloadFallback(filename);
      } catch {
        touchDownloadFallback(filename);
      }
    }, 1500);
    const fallback = () => {
      settled = true;
      cleanup();
      touchDownloadFallback(filename);
    };
    try {
      const result = navigator.share({ files: [file], title: "AI Daily 分享海报" });
      if (result && typeof result.then === "function") {
        result.then(
          () => {
            if (settled) return;
            settled = true;
            cleanup();
            // 没有离开页面、瞬间就“成功”的分享多为浏览器空实现，补充下载与长按保存提示
            if (!userAway && Date.now() - startedAt < 800) touchDownloadFallback(filename);
          },
          (err) => {
            if (settled) return;
            if (err && err.name === "AbortError") {
              settled = true;
              cleanup();
              return; // 用户主动取消分享
            }
            fallback();
          }
        );
      } else {
        settled = true;
        cleanup();
        touchDownloadFallback(filename);
      }
    } catch {
      fallback();
    }
  }

  function savePoster() {
    if (!state.poster.open || !posterCanvas || !posterCanvas.width) return;
    const filename = posterFilename(state.poster.id);
    if (IS_TOUCH) {
      savePosterOnTouch(filename);
      return;
    }
    // 桌面端：同步触发下载，避免异步回调里丢失用户手势（Safari 更稳）
    downloadPoster(filename);
  }

  async function openPoster(item, id) {
    if (!posterModal || !posterCanvas || !window.PosterKit) return;
    closeLightbox();
    const key = String(id || (item && item.id) || "");
    state.poster.open = true;
    state.poster.renderId += 1;
    const rid = state.poster.renderId;
    state.poster.id = key;
    state.poster.link = `${location.origin}/topic/${encodeURIComponent(key)}`;
    revokePosterBlob();
    setPosterReady(false);
    if (posterImg) {
      posterImg.hidden = true;
      posterImg.removeAttribute("src");
    }
    posterModal.hidden = false;
    document.body.classList.add("poster-open");

    // 信息流卡片只有摘要，优先取详情接口拿到完整正文；失败则退回卡片摘要
    let data = state.detailCache.get(key) || null;
    if ((!data || data.detail === undefined) && key) {
      try {
        const fetched = await apiGet(`/api/news/${encodeURIComponent(key)}`);
        state.detailCache.set(key, fetched);
        data = fetched;
      } catch {
        data = data || null;
      }
    }
    if (rid !== state.poster.renderId || !state.poster.open) return;
    const posterData = Object.assign({}, item || {}, data || {});
    if (data && data.source) posterData.source = data.source;
    try {
      window.PosterKit.render(posterCanvas, posterData, { theme: "light" });
    } catch {
      showToast("海报生成失败，请稍后重试");
      closePoster();
      return;
    }
    // 只编码一次 Blob：预览、分享、下载、上传都用它；data URL 仅在微信/QQ（长按保存依赖）
    // 或 toBlob 不可用时才生成，避免白做一次耗时的重复 PNG 编码
    let blob = await canvasToBlob(posterCanvas);
    let dataUrl = "";
    if (!blob || isInAppWeChatOrQQ()) {
      try {
        dataUrl = posterCanvas.toDataURL("image/png");
      } catch {
        dataUrl = "";
      }
      if (!blob && dataUrl) blob = dataUrlToBlob(dataUrl);
    }
    if (rid !== state.poster.renderId || !state.poster.open) return;
    if (!posterImg || (!blob && !dataUrl)) {
      showToast("海报生成失败，请稍后重试");
      closePoster();
      return;
    }
    state.poster.blob = blob || null;
    state.poster.dataUrl = dataUrl;

    // 先用本地 blob/data 预览立刻显示，再后台上传换真实 https 地址，不让用户干等上传往返
    const preferData = isInAppWeChatOrQQ() && !!dataUrl;
    let src = "";
    if (blob && !preferData) {
      state.poster.blobUrl = URL.createObjectURL(blob);
      src = state.poster.blobUrl;
    } else if (dataUrl) {
      src = dataUrl;
    } else if (blob) {
      state.poster.blobUrl = URL.createObjectURL(blob);
      src = state.poster.blobUrl;
    }
    if (!src) {
      showToast("海报生成失败，请稍后重试");
      closePoster();
      return;
    }
    posterImg.src = src;
    posterImg.hidden = false;
    if (posterLoading) posterLoading.hidden = true;

    // 手机浏览器（微信/QQ 内置浏览器除外，它们用 data URL 长按保存已稳定）上传到 Worker
    // 换取真实 https 地址：长按保存走图片原生地址，按钮下载走带 attachment 响应头的地址
    let remoteUrl = "";
    let remoteName = "";
    if (blob && IS_TOUCH && !isInAppWeChatOrQQ()) {
      // 上传用高质量 JPEG（实测约 PNG 的 40% 体积），明显缩短手机端上传与预览图回源时间
      let uploadBlob = null;
      let ext = "png";
      const jpeg = await canvasToBlobAs(posterCanvas, "image/jpeg", 0.92);
      if (jpeg && jpeg.size > 0 && jpeg.size <= POSTER_UPLOAD_MAX_BYTES) {
        uploadBlob = jpeg;
        ext = "jpg";
      } else if (blob.size <= POSTER_UPLOAD_MAX_BYTES) {
        uploadBlob = blob;
      }
      if (rid !== state.poster.renderId || !state.poster.open) return;
      if (uploadBlob) {
        remoteUrl = await uploadPosterBlob(uploadBlob);
        if (rid !== state.poster.renderId || !state.poster.open) return;
      }
      if (remoteUrl) {
        remoteName = posterFilename(key, ext);
        state.poster.remoteUrl = remoteUrl;
        state.poster.remoteName = remoteName;
        // 保存按钮指向带下载响应头的真实地址
        if (posterSave && posterSave.setAttribute) {
          posterSave.setAttribute("href", remoteDownloadUrl(remoteUrl, remoteName));
          posterSave.setAttribute("download", remoteName);
        }
        // 远程图片预加载完成后再替换预览图（长按可保存真实地址），避免切换时闪白
        const probe = new Image();
        probe.onload = () => {
          if (rid !== state.poster.renderId || !state.poster.open) return;
          if (posterImg && state.poster.remoteUrl === remoteUrl) posterImg.src = remoteUrl;
        };
        probe.src = remoteUrl;
      }
    }
    setPosterReady(true);
  }

  function footerHtml() {
    return `<footer class="site-footer">© 2026 AI Daily</footer>`;
  }

  // ------------------------------------------------------------------ top bar
  function renderTopbar(kind) {
    const detail = kind === "detail";
    const left = detail
      ? `<button class="back-btn" id="backBtn" aria-label="返回">${ICONS.back}</button>`
      : "";
    const center = detail
      ? "话题详情"
      : '<picture class="brand-logo"><source media="(prefers-color-scheme: dark)" srcset="/logo-dark.svg"><img src="/logo.svg" alt="AI Daily" width="458" height="160"></picture>';
    topSlot.innerHTML = `<header class="topbar">
      <div class="topbar-inner">
        <div class="topbar-left">${left}</div>
        <div class="topbar-center">${center}</div>
      </div>
    </header>`;
    if (detail) {
      document.getElementById("backBtn").addEventListener("click", goBack);
    } else {
      const brand = topSlot.querySelector(".brand-logo");
      if (brand) {
        brand.title = "双击回到首页并刷新";
        // 移动端浏览器不一定派发 dblclick，这里用 click 时间间隔自行判断双击/双 tap
        let lastTapAt = 0;
        let lastTapX = 0;
        let lastTapY = 0;
        const handleTap = (ev) => {
          const now = Date.now();
          const x = ev.clientX || 0;
          const y = ev.clientY || 0;
          const isDouble =
            now - lastTapAt < 400 && Math.abs(x - lastTapX) < 48 && Math.abs(y - lastTapY) < 48;
          if (isDouble) {
            lastTapAt = 0;
            refreshHome();
            return;
          }
          lastTapAt = now;
          lastTapX = x;
          lastTapY = y;
        };
        brand.addEventListener("click", handleTap);
        brand.addEventListener("dblclick", (ev) => {
          ev.preventDefault();
          refreshHome();
        });
      }
    }
  }

  // ------------------------------------------------------------------ feed
  function skeletonCard() {
    return `<div class="card skeleton" aria-hidden="true">
      <div class="sk-line w1"></div><div class="sk-line w2"></div>
      <div class="sk-line w3"></div><div class="sk-line w4"></div><div class="sk-line w5"></div>
      <div class="sk-line w6"></div>
    </div>`;
  }

  // 中英文/数字之间统一保留一个半角空格（信息流卡片排版）
  function spaceCjkLatin(text) {
    return String(text || "")
      .replace(/([\u3400-\u4dbf\u4e00-\u9fff])[ \t\u00a0\u3000]*([A-Za-z0-9])/g, "$1 $2")
      .replace(/([A-Za-z0-9])[ \t\u00a0\u3000]*([\u3400-\u4dbf\u4e00-\u9fff])/g, "$1 $2");
  }

  function adCardHtml(item) {
    const ad = item.ad && typeof item.ad === "object" ? item.ad : {};
    const title = spaceCjkLatin(ad.title || item.title || "推广内容");
    const summary = spaceCjkLatin(ad.summary || item.summary || "");
    return `<article class="card card-ad" data-ad-url="${esc(item.source && item.source.url ? item.source.url : "")}">
      <span class="ad-badge">Ad</span>
      <h2 class="card-title">${esc(title)}</h2>
      <p class="card-summary">${esc(summary)}</p>
      <div class="card-meta"><div class="meta-left"><span>${esc(timeAgo(item.published_at))}</span></div></div>
    </article>`;
  }

  function mediaLabel(url) {
    try {
      const u = new URL(url);
      const host = u.hostname.replace(/^www\./i, "");
      if (host === "x.com" || host === "twitter.com" || host === "mobile.twitter.com" || host === "mobile.x.com") {
        const seg = u.pathname.split("/").filter(Boolean)[0];
        if (seg && !["i", "home", "explore", "search", "intent", "share", "status"].includes(seg.toLowerCase())) return `@${seg}`;
        return host;
      }
      return host || url;
    } catch {
      return String(url || "");
    }
  }

  function mediaSummary(item) {
    const links = Array.isArray(item.links) && item.links.length ? item.links : [item.source];
    const sources = new Set(links.filter((link) => link?.url).map((link) => mediaLabel(link.url)));
    return sources.size > 1 ? `${sources.size} 家媒体报道` : [...sources][0] || "";
  }

  function clampChars(text, maxChars) {
    const chars = Array.from(String(text || ""));
    if (chars.length <= maxChars) return String(text || "");
    return chars.slice(0, maxChars).join("") + "…";
  }

  // 信息流卡片摘要控制在 5-6 行以内：按当前视口下每行可容纳的中文字符数换算
  function summaryClampLimit() {
    const vw = window.innerWidth || 390;
    if (vw >= 900) return 140;
    if (vw > 480) return 110;
    const rem = Math.max(15, Math.min(18, vw * 0.04267));
    const perLine = Math.floor((vw - 4.125 * rem) / (1.03 * rem));
    return Math.max(60, Math.min(106, perLine * 6 - 2));
  }

  function cardHtml(item) {
    if (item.is_ad) return adCardHtml(item);
    const sources = mediaSummary(item);
    const title = spaceCjkLatin(item.title);
    const summary = clampChars(spaceCjkLatin(item.summary), summaryClampLimit());
    return `<article class="card" data-id="${esc(item.id)}" tabindex="0" role="link" aria-label="${esc(title)}">
      <h2 class="card-title">${esc(title)}</h2>
      <p class="card-summary">${esc(summary)}</p>
      <div class="card-meta">
        <div class="meta-left">
          <span>${esc(timeAgo(item.published_at))}</span>
          ${sources ? `<span class="meta-source">${esc(sources)}</span>` : ""}
        </div>
        <button class="icon-btn share-btn" data-share="${esc(item.id)}" aria-label="分享">${ICONS.share}</button>
      </div>
    </article>`;
  }

  function renderFeedDom({ skeleton = false } = {}) {
    const f = state.feed;
    if (skeleton) {
      app.innerHTML = `<div class="feed">
        <div id="feed-list">${skeletonCard()}${skeletonCard()}${skeletonCard()}</div>
        <div id="feed-status" class="feed-status"></div>
        <div id="sentinel"></div>
      </div>${footerHtml()}`;
      return;
    }
    const listHtml = f.items.length
      ? f.items.map(cardHtml).join("")
      : `<div class="feed-empty">暂时还没有内容，稍后再来看看</div>`;
    const statusText = f.loading ? "加载中…" : !f.hasMore && f.items.length ? "已经到底了" : "";
    app.innerHTML = `<div class="feed">
      <div id="feed-list">${listHtml}</div>
      <div id="feed-status" class="feed-status">${statusText}</div>
      <div id="sentinel"></div>
    </div>${footerHtml()}`;
    bindFeedEvents();
    setupInfinite();
    updateToTop();
  }

  function bindFeedEvents() {
    const list = document.getElementById("feed-list");
    if (!list) return;
    list.addEventListener("click", (ev) => {
      const shareBtn = ev.target.closest(".share-btn");
      if (shareBtn) {
        ev.stopPropagation();
        const id = shareBtn.getAttribute("data-share");
        const item = state.feed.items.find((it) => String(it.id) === String(id));
        openPoster(item || { id }, id);
        return;
      }
      const ad = ev.target.closest(".card-ad");
      if (ad) {
        const url = ad.getAttribute("data-ad-url");
        if (url) window.open(url, "_blank", "noopener,noreferrer");
        return;
      }
      const card = ev.target.closest(".card[data-id]");
      if (card) openTopic(card.getAttribute("data-id"));
    });
    list.addEventListener("keydown", (ev) => {
      if (ev.key !== "Enter" && ev.key !== " ") return;
      const card = ev.target.closest(".card[data-id]");
      if (card) {
        ev.preventDefault();
        openTopic(card.getAttribute("data-id"));
      }
    });
  }

  function setupInfinite() {
    if (observer) observer.disconnect();
    const sentinel = document.getElementById("sentinel");
    if (!sentinel) return;
    observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) loadMore();
      },
      { rootMargin: "500px 0px" }
    );
    observer.observe(sentinel);
  }

  async function loadMore() {
    const f = state.feed;
    if (state.route !== "feed" || f.loading || !f.hasMore) return;
    f.loading = true;
    const rid = f.requestId;
    const params = new URLSearchParams({ limit: String(PAGE_SIZE) });
    if (f.cursor) params.set("cursor", f.cursor);
    if (f.tag) params.set("tag", f.tag);
    const statusEl = document.getElementById("feed-status");
    if (statusEl && f.loaded) statusEl.textContent = "加载中…";
    try {
      const data = await apiGet(`/api/news?${params.toString()}`);
      if (rid !== state.feed.requestId) return;
      const incoming = Array.isArray(data.items) ? data.items : [];
      const seen = new Set(f.items.map((it) => String(it.id)));
      for (const it of incoming) {
        if (!seen.has(String(it.id))) f.items.push(it);
      }
      f.cursor = data.next_cursor || null;
      f.hasMore = !!data.has_more && !!f.cursor;
      f.loaded = true;
      f.loading = false;
      if (state.route === "feed") renderFeedDom();
    } catch (err) {
      if (rid !== state.feed.requestId) return;
      f.loading = false;
      if (state.route !== "feed") return;
      if (!f.loaded) {
        app.innerHTML = `<div class="feed"><div class="feed-error">
          <div>内容加载失败：${esc(err.message || "未知错误")}</div>
          <button id="retryFeed">重试</button>
        </div></div>${footerHtml()}`;
        const retry = document.getElementById("retryFeed");
        if (retry) retry.addEventListener("click", () => reloadFeed());
      } else {
        f.hasMore = true;
        if (statusEl) {
          statusEl.innerHTML = '加载失败，<button id="retryMore" style="border:none;background:none;color:var(--accent);cursor:pointer;padding:0">点击重试</button>';
          const retryMore = document.getElementById("retryMore");
          if (retryMore) retryMore.addEventListener("click", () => loadMore());
        }
      }
    }
  }

  function resetFeed(tag) {
    const prev = state.feed;
    state.feed = {
      items: [],
      cursor: null,
      hasMore: true,
      tag: tag === undefined ? prev.tag : tag,
      loading: false,
      loaded: false,
      scrollY: 0,
      requestId: prev.requestId + 1,
    };
  }

  function reloadFeed() {
    resetFeed(state.feed.tag);
    renderFeedDom({ skeleton: true });
    loadMore();
  }

  function selectTag(tag) {
    if (state.feed.tag === tag && state.feed.loaded) return;
    resetFeed(tag);
    window.scrollTo(0, 0);
    renderFeedDom({ skeleton: true });
    loadMore();
  }

  function showFeed({ restore = false } = {}) {
    closeLightbox();
    closePoster();
    state.route = "feed";
    document.body.classList.remove("detail-mode");
    document.title = "AI Daily";
    renderTopbar("feed");
    if (restore && state.feed.loaded) {
      renderFeedDom();
      window.scrollTo(0, state.feed.scrollY);
    } else {
      resetFeed(state.feed.tag);
      renderFeedDom({ skeleton: true });
      loadMore();
    }
    updateToTop();
  }

  // ------------------------------------------------------------------ detail
  function detailSkeleton() {
    return `<div class="detail-wrap"><article class="detail-card skeleton" style="padding:12px 2px">
      <div class="sk-line w1" style="height:26px;width:90%"></div>
      <div class="sk-line w2" style="height:26px;width:62%"></div>
      <div class="sk-line w3"></div><div class="sk-line w4"></div><div class="sk-line w3"></div><div class="sk-line w5"></div>
    </article></div>`;
  }

  function renderDetail(data) {
    const title = spaceCjkLatin(data.title || "");
    const body = spaceCjkLatin(data.detail || data.summary || "");
    const source = data.source || null;
    const images = (Array.isArray(data.images) ? data.images : [])
      .map(safeImageUrl)
      .filter((url, index, arr) => url && arr.indexOf(url) === index)
      .slice(0, 8);
    const imagesHtml = images.length
      ? `<div class="detail-images" aria-label="话题配图">${images
          .map(
            (url) => `<button type="button" class="detail-image-btn" data-full="${esc(url)}" aria-label="点击放大图片" title="点击放大图片">
              <img src="${esc(imageSrc(url))}" alt="话题配图" loading="lazy" decoding="async" referrerpolicy="no-referrer">
            </button>`
          )
          .join("")}</div>`
      : "";
    const sourceHtml =
      source && source.url
        ? `<a class="source-card" href="${esc(source.url)}" target="_blank" rel="noopener noreferrer">
            <span class="source-icon">${ICONS.link}</span>
            <span class="source-info">
              <span class="source-title" style="display:block">${esc(spaceCjkLatin(source.title || source.domain || source.url))}</span>
              <span class="source-domain" style="display:block">${esc(source.domain || "")}</span>
            </span>
          </a>`
        : "";
    app.innerHTML = `<div class="detail-wrap">
      <article class="detail-card">
        <h1 class="detail-title">${esc(title)}</h1>
        <div class="detail-meta">
          <span>${esc(timeAgo(data.published_at))}</span>
          <div class="detail-meta-actions">
            <button class="icon-btn" id="shareDetailBtn" aria-label="分享">${ICONS.share}</button>
          </div>
        </div>
        ${imagesHtml}
        <div class="detail-body">${esc(body)}</div>
        ${sourceHtml}
      </article>
      <div class="detail-note">内容由 AI 摘要，版权归原作者所有</div>
      ${footerHtml()}
    </div>`;

    document.querySelectorAll(".detail-image-btn").forEach((btn) => {
      const img = btn.querySelector("img");
      if (img) {
        const dropImage = () => {
          btn.remove();
          const wrap = document.querySelector(".detail-images");
          if (wrap && !wrap.children.length) wrap.remove();
        };
        img.addEventListener("error", dropImage);
        if (img.complete && img.naturalWidth === 0) dropImage();
      }
      btn.addEventListener("click", (ev) => {
        ev.preventDefault();
        openLightbox(btn.getAttribute("data-full"));
      });
    });

    const shareBtn = document.getElementById("shareDetailBtn");
    if (shareBtn) {
      shareBtn.addEventListener("click", () => openPoster(data, data.id));
    }
  }

  async function showTopic(id, { fromPop = false } = {}) {
    if (state.route === "feed") state.feed.scrollY = window.scrollY;
    closeLightbox();
    closePoster();
    state.route = "topic";
    document.body.classList.add("detail-mode");
    renderTopbar("detail");
    window.scrollTo(0, 0);
    updateToTop();
    if (!fromPop) {
      // 确保 history state 标记来源，返回时能回到信息流的原滚动位置
      if (!history.state || history.state.topic !== id) {
        history.replaceState({ topic: id, fromFeed: !!history.state && history.state.fromFeed }, "", `/topic/${encodeURIComponent(id)}`);
      }
    }
    app.innerHTML = detailSkeleton();
    let data = state.detailCache.get(String(id));
    if (!data) {
      try {
        data = await apiGet(`/api/news/${encodeURIComponent(id)}`);
        state.detailCache.set(String(id), data);
      } catch (err) {
        if (state.route !== "topic") return;
        const notFound = err.status === 404;
        app.innerHTML = `<div class="detail-wrap"><div class="feed-error" style="margin-top:24px">
          <div>${esc(notFound ? "话题不存在或已下线" : `加载失败：${err.message || "未知错误"}`)}</div>
          <button id="backFromError">返回信息流</button>
        </div></div>`;
        const btn = document.getElementById("backFromError");
        if (btn) btn.addEventListener("click", goHome);
        return;
      }
    }
    if (state.route !== "topic") return;
    document.title = `${spaceCjkLatin(data.title || "话题详情")} · AI Daily`;
    renderDetail(data);
  }

  function openTopic(id) {
    history.pushState({ topic: String(id), fromFeed: true }, "", `/topic/${encodeURIComponent(id)}`);
    showTopic(String(id));
  }

  function goBack() {
    if (history.state && history.state.fromFeed) {
      history.back();
    } else {
      goHome();
    }
  }

  function goHome() {
    history.replaceState({ feed: true }, "", "/");
    showFeed({ restore: state.feed.loaded });
  }

  // ------------------------------------------------------------------ init
  function initLightbox() {
    if (!lightbox || !lightboxImg) return;
    // 放大后单击/轻触屏幕任意位置即关闭预览
    lightbox.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      closeLightbox();
    });
  }

  function initPosterModal() {
    if (!posterModal) return;
    if (posterClose) posterClose.addEventListener("click", closePoster);
    if (posterSave) posterSave.addEventListener("click", onPosterSaveClick);
    posterModal.addEventListener("click", (ev) => {
      if (ev.target === posterModal) closePoster();
    });
  }

  function init() {
    if ("scrollRestoration" in history) history.scrollRestoration = "manual";
    initLightbox();
    initPosterModal();
    if (toTop) toTop.addEventListener("click", scrollToTop);
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll, { passive: true });
    updateToTop();
    document.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape") {
        closeLightbox();
        closePoster();
      }
    });
    window.addEventListener("popstate", () => {
      const m = location.pathname.match(/^\/topic\/([^/]+)\/?$/);
      if (m) {
        showTopic(decodeURIComponent(m[1]), { fromPop: true });
      } else {
        showFeed({ restore: true });
      }
    });
    const m = location.pathname.match(/^\/topic\/([^/]+)\/?$/);
    if (m) {
      showTopic(decodeURIComponent(m[1]));
    } else {
      history.replaceState({ feed: true }, "", location.pathname === "/" ? "/" : "/");
      renderTopbar("feed");
      renderFeedDom({ skeleton: true });
      loadMore();
    }
  }

  init();
})();
