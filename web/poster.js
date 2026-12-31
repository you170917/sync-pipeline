/* AI Daily 分享海报渲染器（纯 Canvas，无外部依赖，默认亮色主题；海报高度随内容自适应） */
(function (global) {
  "use strict";

  const W = 1080;
  const H = 1440;

  // ---------- 品牌标志（取自 web/logo.svg，viewBox 458×160；深色版仅替换配色） ----------
  const LOGO = {
    viewBoxW: 458,
    viewBoxH: 160,
    tile: { x: 24, y: 24, w: 112, h: 112, r: 30 },
    aPath: "M59 103.3 L80 55.5 L101 103.3",
    barPath: "M68.3 87.6 H91.7",
    wordPath: "M164.76 106 185.94 50.62H192.56L213.74 106H202.5L189.25 68.18L176 106ZM174.93 97.13V87.07H204.07V97.13Z M228.65 50.62V106H217.83V50.62Z M262.28 106V95.95H275.57Q280.71 95.95 283.53 93.45Q286.35 90.96 286.35 86.46V70.16Q286.35 65.63 283.53 63.15Q280.71 60.68 275.57 60.68H262.28V50.62H275.34Q285.78 50.62 291.47 55.82Q297.17 61.02 297.17 70.47V86.16Q297.17 92.06 294.73 96.54Q292.29 101.01 287.44 103.51Q282.58 106 275.3 106ZM257.02 106V50.62H267.46V106Z M327.2 106V80.94Q327.2 78.2 325.37 76.71Q323.54 75.23 320.19 75.23Q317.97 75.23 315.8 75.93Q313.64 76.64 311.96 77.97L305.49 71.61Q307.86 68.9 311.73 67.4Q315.6 65.9 320.34 65.9Q328.13 65.9 332.41 69.74Q336.68 73.59 336.68 80.6V106ZM316.19 106.57Q309.87 106.57 306.71 103.56Q303.54 100.55 303.54 94.35Q303.54 88.44 307.07 85.53Q310.59 82.62 317.64 82.62H327.54L328.07 90.58H317.67Q315.33 90.58 314.14 91.5Q312.95 92.43 312.95 94.35Q312.95 96.29 314.45 97.22Q315.94 98.15 318.93 98.15Q323.06 98.15 325.13 97.2Q327.2 96.25 327.2 94.23L328 99.98Q327.77 102.23 325.98 103.7Q324.19 105.16 321.58 105.87Q318.97 106.57 316.19 106.57Z M344.39 61.06V50.62H354.83V61.06ZM344.39 106V66.47H354.83V106Z M372.97 50.62V92.94Q372.97 94.35 373.8 95.15Q374.63 95.95 376.14 95.95H377.89V106H372.56Q367.79 106 365.17 103.26Q362.54 100.52 362.54 95.53V50.62Z M405.63 66.47H415.46L397.86 115.25Q396.38 119.33 393.75 120.91Q391.12 122.49 386.48 122.49H384.15V112.36H386.48Q388.11 112.36 389.24 111.64Q390.36 110.91 390.97 109.2ZM395.46 109.24 378.93 66.47H388.76L402.05 100.82Z",
    dotPath: "M417.08 106V95.56H427.51V106Z",
    strokeW: 8.75,
  };

  const FONT_STACK =
    '"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", "Source Han Sans SC", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';

  // ---------- 站点地址（分享海报右上角展示，运行时取当前站点 origin） ----------
  function siteOrigin() {
    try {
      return location && location.origin && location.origin !== "null" ? location.origin : "";
    } catch (_) {
      return "";
    }
  }

  const THEMES = {
    light: {
      paperTop: "#f9fafc",
      paperBottom: "#eaecef",
      glow: "rgba(74, 130, 255, 0.18)",
      glowSoft: "rgba(74, 130, 255, 0.07)",
      dot: "rgba(25, 35, 55, 0.13)",
      card: "#ffffff",
      cardShadow: "rgba(16, 24, 40, 0.13)",
      title: "#16181c",
      body: "#3b424b",
      muted: "#7b8490",
      line: "#eceef1",
      accent: "#2f6fed",
      accent2: "#4a82ff",
      headerInk: "#191919",
      logo: { tile: "#191919", a: "#ffffff", bar: "#4a82ff", word: "#191919", dot: "#2f6fed" },
    },
    dark: {
      paperTop: "#1a1c20",
      paperBottom: "#0e0f11",
      glow: "rgba(74, 130, 255, 0.17)",
      glowSoft: "rgba(74, 130, 255, 0.06)",
      dot: "rgba(255, 255, 255, 0.075)",
      card: "#1b1d21",
      cardShadow: "rgba(0, 0, 0, 0.55)",
      title: "#f2f3f5",
      body: "#c3c9d2",
      muted: "#858d98",
      line: "#2a2d33",
      accent: "#4a82ff",
      accent2: "#7aa7ff",
      headerInk: "#f2f3f5",
      logo: { tile: "#f2f3f5", a: "#191919", bar: "#2f6fed", word: "#f2f3f5", dot: "#7aa7ff" },
    },
  };

  // ---------- 基础工具 ----------
  function font(weight, size) {
    return `${weight} ${size}px ${FONT_STACK}`;
  }

  // 与站点一致的 CJK/Latin 间距
  function spaceCjkLatin(text) {
    return String(text || "")
      .replace(/([\u3400-\u4dbf\u4e00-\u9fff])[ \t\u00a0\u3000]*([A-Za-z0-9])/g, "$1 $2")
      .replace(/([A-Za-z0-9])[ \t\u00a0\u3000]*([\u3400-\u4dbf\u4e00-\u9fff])/g, "$1 $2")
      .replace(/[ \t\u00a0\u3000]+/g, " ")
      .trim();
  }

  function rr(ctx, x, y, w, h, r) {
    const rad = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rad, y);
    ctx.lineTo(x + w - rad, y);
    ctx.arcTo(x + w, y, x + w, y + rad, rad);
    ctx.lineTo(x + w, y + h - rad);
    ctx.arcTo(x + w, y + h, x + w - rad, y + h, rad);
    ctx.lineTo(x + rad, y + h);
    ctx.arcTo(x, y + h, x, y + h - rad, rad);
    ctx.lineTo(x, y + rad);
    ctx.arcTo(x, y, x + rad, y, rad);
    ctx.closePath();
  }

  function drawTracked(ctx, text, x, y, tracking, align) {
    const chars = Array.from(text);
    let total = 0;
    for (const ch of chars) total += ctx.measureText(ch).width + tracking;
    total -= tracking;
    let cx = align === "right" ? x - total : x;
    const prevAlign = ctx.textAlign;
    ctx.textAlign = "left";
    for (const ch of chars) {
      ctx.fillText(ch, cx, y);
      cx += ctx.measureText(ch).width + tracking;
    }
    ctx.textAlign = prevAlign;
    return total;
  }

  function fitText(ctx, text, maxWidth) {
    const chars = Array.from(String(text || ""));
    if (ctx.measureText(chars.join("")).width <= maxWidth) return chars.join("");
    while (chars.length && ctx.measureText(chars.join("") + "…").width > maxWidth) chars.pop();
    return chars.join("") + "…";
  }

  // ---------- 中文/英文混排换行（保留英文单词完整，基础标点禁则） ----------
  const NO_LINE_START = new Set(Array.from("，。、；：！？）》」』】…—,.!?;:%)"));

  let wordSegmenter = null;
  try {
    if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
      wordSegmenter = new Intl.Segmenter("zh-CN", { granularity: "word" });
    }
  } catch {
    wordSegmenter = null;
  }

  // 保留连字符的拆分：仅在字母-连字符-字母处断开（如 Swinnerton-Dyer → Swinnerton- / Dyer）
  function splitAtHyphens(tok) {
    const parts = [];
    let start = 0;
    for (let i = 1; i < tok.length - 1; i++) {
      if (tok[i] === "-" && /[A-Za-z]/.test(tok[i - 1]) && /[A-Za-z]/.test(tok[i + 1])) {
        parts.push(tok.slice(start, i + 1));
        start = i + 1;
      }
    }
    parts.push(tok.slice(start));
    return parts.length > 1 ? parts : [tok];
  }

  function tokenize(text, breakHyphen) {
    const clean = spaceCjkLatin(text);
    const raw =
      clean.match(/[A-Za-z0-9]+(?:[.,:;!?'’+\-_/@#%&][A-Za-z0-9]+)*|\s+|[\s\S]/g) || [];
    const out = [];
    let cjkBuf = "";
    const flushCjk = () => {
      if (!cjkBuf) return;
      if (wordSegmenter) {
        for (const seg of wordSegmenter.segment(cjkBuf)) {
          if (seg.segment) out.push(seg.segment);
        }
      } else {
        for (const ch of Array.from(cjkBuf)) out.push(ch);
      }
      cjkBuf = "";
    };
    for (const tok of raw) {
      if (/^[A-Za-z0-9]/.test(tok)) {
        flushCjk();
        if (breakHyphen) {
          for (const part of splitAtHyphens(tok)) out.push(part);
        } else {
          out.push(tok);
        }
      } else if (/^\s+$/.test(tok)) {
        flushCjk();
        out.push(" ");
      } else {
        cjkBuf += tok;
      }
    }
    flushCjk();
    return out;
  }

  function wrapText(ctx, text, maxWidth, maxLines) {
    const tokens = tokenize(spaceCjkLatin(text));
    const lines = [];
    let cur = "";
    let pendingSpace = false;

    const pushLine = () => {
      lines.push(cur);
      cur = "";
      pendingSpace = false;
    };

    for (const tok of tokens) {
      if (/^\s+$/.test(tok)) {
        if (cur) pendingSpace = true;
        continue;
      }
      const withSpace = cur && pendingSpace ? " " : "";
      const next = cur + withSpace + tok;
      const nextW = ctx.measureText(next).width;
      const tokW = ctx.measureText(tok).width;

      // 行首禁则标点：允许悬挂一个字符宽度，不另起一行
      const hangOk = cur && NO_LINE_START.has(Array.from(tok)[0]) && nextW <= maxWidth + tokW + 2;

      if (!cur || nextW <= maxWidth || hangOk) {
        cur = next;
        pendingSpace = false;
        continue;
      }

      pushLine();
      if (tokW <= maxWidth) {
        cur = tok;
      } else {
        // 超长英文串：按字符硬断
        let piece = "";
        for (const ch of Array.from(tok)) {
          if (piece && ctx.measureText(piece + ch).width > maxWidth) {
            lines.push(piece);
            piece = ch;
          } else {
            piece += ch;
          }
        }
        cur = piece;
      }
      pendingSpace = false;
    }
    if (cur) lines.push(cur);

    let truncated = false;
    let out = lines;
    if (typeof maxLines === "number" && out.length > maxLines) {
      truncated = true;
      out = out.slice(0, maxLines);
      let last = Array.from(out[out.length - 1]);
      while (last.length && ctx.measureText(last.join("") + "…").width > maxWidth) last.pop();
      out[out.length - 1] = last.join("").replace(/[\s,，、。；;：:]+$/u, "") + "…";
    }
    return { lines: out, truncated };
  }

  // ---------- 正文排版：整词换行 + 行末禁止标点 + 两端对齐（自适应占满整行） ----------
  const NO_LINE_END = new Set(Array.from("（《「『【“‘([{"));
  const BODY_SIZES = [35, 34, 33, 32, 31, 30];
  const BODY_MAX_LINES = 10;

  function buildAtoms(text, breakHyphen) {
    const toks = tokenize(spaceCjkLatin(text), breakHyphen);
    const atoms = [];
    let pendingSpace = false;
    for (const tok of toks) {
      if (/^\s+$/.test(tok)) {
        if (atoms.length) pendingSpace = true;
        continue;
      }
      atoms.push({ text: tok, spaceBefore: atoms.length ? pendingSpace : false });
      pendingSpace = false;
    }
    return atoms;
  }

  function measureAtoms(ctx, atoms, maxWidth) {
    const spaceW = ctx.measureText(" ").width;
    const out = [];
    for (const a of atoms) {
      if (ctx.measureText(a.text).width > maxWidth) {
        // 超长不可拆串：按字符硬拆
        const chars = Array.from(a.text);
        let cur = "";
        let first = true;
        for (const ch of chars) {
          if (cur && ctx.measureText(cur + ch).width > maxWidth) {
            out.push({ text: cur, spaceBefore: first ? a.spaceBefore : false });
            first = false;
            cur = ch;
          } else {
            cur += ch;
          }
        }
        if (cur) out.push({ text: cur, spaceBefore: first ? a.spaceBefore : false });
      } else {
        out.push({ text: a.text, spaceBefore: a.spaceBefore });
      }
    }
    out.forEach((a) => {
      a.w = ctx.measureText(a.text).width;
    });
    return { atoms: out, spaceW };
  }

  function canBreakBetween(atoms, j) {
    const cur = atoms[j];
    const next = atoms[j + 1];
    if (!cur || !next) return true;
    if (NO_LINE_START.has(Array.from(next.text)[0])) return false;
    const curChars = Array.from(cur.text);
    if (NO_LINE_END.has(curChars[curChars.length - 1])) return false;
    return true;
  }

  function packLines(atoms, spaceW, maxWidth) {
    const n = atoms.length;
    const lines = [];
    let i = 0;
    while (i < n) {
      let j = i;
      let w = atoms[i].w;
      while (j + 1 < n) {
        const nw = w + (atoms[j + 1].spaceBefore ? spaceW : 0) + atoms[j + 1].w;
        if (nw > maxWidth + 0.01) break;
        w = nw;
        j++;
      }
      let end = j;
      while (end > i && end < n - 1 && !canBreakBetween(atoms, end)) end--;
      let lineW = 0;
      for (let k = i; k <= end; k++) {
        if (k > i && atoms[k].spaceBefore) lineW += spaceW;
        lineW += atoms[k].w;
      }
      lines.push({ start: i, end, width: lineW, slack: Math.max(0, maxWidth - lineW) });
      i = end + 1;
    }
    return lines;
  }

  // 按字/词边界生成排布单元：拉丁词保持整体，中文逐字
  function buildUnits(ctx, atoms, line, withEllipsis) {
    const units = [];
    let first = true;
    for (let k = line.start; k <= line.end; k++) {
      const a = atoms[k];
      const spaceBefore = first ? false : a.spaceBefore;
      if (/^[A-Za-z0-9]/.test(a.text)) {
        units.push({ text: a.text, spaceBefore });
      } else {
        const chars = Array.from(a.text);
        for (let c = 0; c < chars.length; c++) {
          units.push({ text: chars[c], spaceBefore: c === 0 ? spaceBefore : false });
        }
      }
      first = false;
    }
    if (withEllipsis) units.push({ text: "…", spaceBefore: false });
    units.forEach((u) => {
      u.w = ctx.measureText(u.text).width;
    });
    return units;
  }

  function drawJustifiedLine(ctx, units, spaceW, x, y, justify, maxWidth) {
    let base = 0;
    for (let k = 0; k < units.length; k++) {
      if (k > 0 && units[k].spaceBefore) base += spaceW;
      base += units[k].w;
    }
    const slack = maxWidth - base;
    const extra = justify && units.length > 1 && slack > 0.5 ? slack / (units.length - 1) : 0;
    let cx = x;
    for (let k = 0; k < units.length; k++) {
      const u = units[k];
      if (k > 0) {
        if (u.spaceBefore) cx += spaceW;
        cx += extra;
      }
      ctx.fillText(u.text, cx, y);
      cx += u.w;
    }
    return cx - x;
  }

  // 自动选字号：默认 35px；在 maxLines 行内能完整排下优先，其次才考虑行末空隙/孤行
  function layoutBody(ctx, text, maxWidth, maxLines) {
    const limit = typeof maxLines === "number" ? maxLines : BODY_MAX_LINES;
    const LIMIT_SLACK = maxWidth * 0.15;
    const ORPHAN_W = maxWidth * 0.22;
    let chosen = null;
    let bestFit = null;
    let smallest = null;

    for (const size of BODY_SIZES) {
      ctx.font = font(400, size);
      const built = buildAtoms(text, true);
      const measured = measureAtoms(ctx, built, maxWidth);
      const packed = packLines(measured.atoms, measured.spaceW, maxWidth);
      const n = packed.length;
      const worst = n > 1 ? Math.max(...packed.slice(0, -1).map((l) => l.slack)) : 0;
      const lastW = n ? packed[n - 1].width : 0;
      const orphan = n > 1 && lastW < ORPHAN_W;
      const score = worst + (orphan ? (ORPHAN_W - lastW) * 2 : 0);
      const cand = { size, atoms: measured.atoms, spaceW: measured.spaceW, packed, score };
      smallest = cand;
      if (n <= limit) {
        if (!bestFit || score < bestFit.score) bestFit = cand;
        if (worst <= LIMIT_SLACK && !orphan) {
          chosen = cand;
          break;
        }
      }
    }
    chosen = chosen || bestFit || smallest;
    if (!chosen) return null;

    ctx.font = font(400, chosen.size);
    const lineHeight = Math.round(chosen.size * (64 / 35));
    let atoms = chosen.atoms;
    let lines = chosen.packed;
    let truncated = false;

    if (lines.length > limit) {
      truncated = true;
      const keep = lines.slice(0, limit).map((l) => ({ ...l }));
      const last = keep[keep.length - 1];
      // 优先在最后一个完整句子处收尾（不加省略号，读起来是一段完整的提炼内容）
      let sentEnd = -1;
      const firstStart = keep[0].start;
      for (let k = last.end; k >= firstStart; k--) {
        if (/[。！？!?；;]$/u.test(atoms[k].text)) {
          sentEnd = k;
          break;
        }
      }
      if (sentEnd >= firstStart) {
        let cutLine = keep.length - 1;
        while (cutLine > 0 && keep[cutLine].start > sentEnd) cutLine--;
        keep[cutLine].end = sentEnd;
        keep[cutLine].ellipsis = false;
        atoms = atoms.slice(0, sentEnd + 1);
        lines = keep.slice(0, cutLine + 1);
      } else {
        const ellW = ctx.measureText("…").width;
        let end = last.end;
        while (end > last.start && /^[\s，。、；：！？,.;:!?]+$/u.test(atoms[end].text)) end--;
        const widthOf = (s, e) => {
          let w = 0;
          for (let k = s; k <= e; k++) {
            if (k > s && atoms[k].spaceBefore) w += chosen.spaceW;
            w += atoms[k].w;
          }
          return w;
        };
        while (end > last.start && widthOf(last.start, end) + ellW > maxWidth) end--;
        last.end = end;
        last.ellipsis = true;
        atoms = atoms.slice(0, end + 1);
        lines = keep;
      }
    }

    return {
      size: chosen.size,
      atoms,
      spaceW: chosen.spaceW,
      lines,
      lineHeight,
      truncated,
    };
  }

  // ---------- 绘制：品牌标志 ----------
  function drawLogo(ctx, left, top, markSize, T) {
    const s = markSize / LOGO.tile.w;
    const tx = left - LOGO.tile.x * s;
    const ty = top - LOGO.tile.y * s;
    ctx.save();
    ctx.translate(tx, ty);
    ctx.scale(s, s);

    rr(ctx, LOGO.tile.x, LOGO.tile.y, LOGO.tile.w, LOGO.tile.h, LOGO.tile.r);
    ctx.fillStyle = T.logo.tile;
    ctx.fill();

    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.lineWidth = LOGO.strokeW;
    ctx.strokeStyle = T.logo.a;
    ctx.stroke(new Path2D(LOGO.aPath));
    ctx.strokeStyle = T.logo.bar;
    ctx.stroke(new Path2D(LOGO.barPath));

    ctx.fillStyle = T.logo.word;
    ctx.fill(new Path2D(LOGO.wordPath));
    ctx.fillStyle = T.logo.dot;
    ctx.fill(new Path2D(LOGO.dotPath));
    ctx.restore();

    return {
      width: (LOGO.viewBoxW - LOGO.tile.x) * s,
      height: LOGO.viewBoxH * s,
      markSize,
    };
  }

  // ---------- 数据整理 ----------
  function beijingParts(date) {
    const parts = new Intl.DateTimeFormat("zh-CN", {
      timeZone: "Asia/Shanghai",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(date);
    const get = (t) => (parts.find((p) => p.type === t) || {}).value;
    return { year: get("year"), month: get("month"), day: get("day") };
  }

  function hostOf(url) {
    try {
      return new URL(url).hostname.replace(/^www\./i, "");
    } catch {
      return "";
    }
  }

  function normalize(data, opts) {
    const d = data || {};
    const now = opts && opts.date instanceof Date ? opts.date : new Date();
    const pub = d.published_at ? new Date(d.published_at) : now;
    const dateObj = Number.isNaN(pub.getTime()) ? now : pub;
    const bp = beijingParts(dateObj);
    const source = d.source && typeof d.source === "object" ? d.source : {};
    const domain = source.domain || hostOf(source.url) || "";
    const sourceName =
      d.vendor || source.name || source.title || domain || "公开信息";
    return {
      title: spaceCjkLatin(d.title || "AI Daily 精选"),
      body: spaceCjkLatin(d.detail || d.summary || ""),
      summary: spaceCjkLatin(d.summary || ""),
      dateText: `${bp.year}.${bp.month}.${bp.day}`,
      sourceName: spaceCjkLatin(sourceName),
      domain: spaceCjkLatin(domain),
      siteUrl: (opts && opts.site) || siteOrigin(),
    };
  }

  // ---------- 主渲染（海报高度随内容自适应，底部不留空白） ----------
  const CARD_X = 72;
  const CARD_Y = 176;
  const CARD_W = 936;
  const PAD_X = 64;
  const TITLE_SIZES = [64, 58, 52, 48];
  const TITLE_LH = 84;
  const TITLE_MAX_LINES = 3;
  const ACCENT_H = 6;
  const ACCENT_GAP = 28;
  const BODY_GAP = 32;
  const DIVIDER_GAP = 48;
  const SOURCE_TOP_GAP = 26;
  const SOURCE_H = 36;
  const CARD_PAD_TOP = 64;
  const CARD_PAD_BOTTOM = 56;
  const BOTTOM_MARGIN = 72;

  // 标题自适应字号：3 行内尽量完整显示，字号缩到 52px 以下时允许多用 1 行，仍放不下才截断
  function layoutTitle(ctx, text, maxWidth) {
    let fallback = null;
    for (const size of TITLE_SIZES) {
      const maxLines = size <= 52 ? TITLE_MAX_LINES + 1 : TITLE_MAX_LINES;
      ctx.font = font(700, size);
      const wrapped = wrapText(ctx, text, maxWidth, maxLines);
      const lh = Math.round(size * (TITLE_LH / 64));
      const cand = { size, lh, lines: wrapped.lines, truncated: wrapped.truncated };
      if (!wrapped.truncated) return cand;
      fallback = cand;
    }
    return fallback;
  }

  function renderPoster(canvas, data, options) {
    const opts = options || {};
    const T = opts.theme === "dark" ? THEMES.dark : THEMES.light;
    const scale = opts.scale || 1;
    const item = normalize(data, opts);

    const innerX = CARD_X + PAD_X;
    const innerW = CARD_W - PAD_X * 2;
    const innerRight = innerX + innerW;

    // ---- 先测量排版，算出卡片与海报高度 ----
    const ctx = canvas.getContext("2d");
    ctx.textBaseline = "top";
    ctx.textAlign = "left";

    const titleLayout = layoutTitle(ctx, item.title, innerW);
    const titleLines = titleLayout ? titleLayout.lines : [];
    const titleSize = titleLayout ? titleLayout.size : TITLE_SIZES[0];
    const titleLh = titleLayout ? titleLayout.lh : TITLE_LH;
    const titleTop = CARD_Y + CARD_PAD_TOP;
    const titleBottom = titleTop + titleLines.length * titleLh;

    const barTop = titleBottom + ACCENT_GAP;
    const barBottom = barTop + ACCENT_H;

    let bodyTop = barBottom;
    let body = null;
    if (item.body) {
      body = layoutBody(ctx, item.body, innerW, BODY_MAX_LINES);
      // 详情较长、10 行内排不下完整内容时，改用站点已生成的提炼摘要（summary），避免海报里被截断
      if (body && body.truncated && item.summary && item.summary !== item.body) {
        body = layoutBody(ctx, item.summary, innerW, BODY_MAX_LINES) || body;
      }
      if (body) bodyTop = barBottom + BODY_GAP;
    }
    const contentBottom = body
      ? bodyTop + body.lines.length * body.lineHeight
      : barBottom;

    const dividerY = contentBottom + DIVIDER_GAP;
    const srcCenterY = dividerY + SOURCE_TOP_GAP + SOURCE_H / 2;
    const cardBottom = dividerY + SOURCE_TOP_GAP + SOURCE_H + CARD_PAD_BOTTOM;
    const H = cardBottom + BOTTOM_MARGIN;

    canvas.width = Math.round(W * scale);
    canvas.height = Math.round(H * scale);
    ctx.scale(scale, scale);
    ctx.textBaseline = "top";
    ctx.textAlign = "left";

    // ---------- 背景 ----------
    const bg = ctx.createLinearGradient(0, 0, 0, H);
    bg.addColorStop(0, T.paperTop);
    bg.addColorStop(1, T.paperBottom);
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, W, H);

    const glow = ctx.createRadialGradient(1010, 10, 0, 1010, 10, 620);
    glow.addColorStop(0, T.glow);
    glow.addColorStop(0.55, T.glowSoft);
    glow.addColorStop(1, "rgba(74, 130, 255, 0)");
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, W, H);

    const glow2 = ctx.createRadialGradient(40, H - 20, 0, 40, H - 20, 520);
    glow2.addColorStop(0, T.glowSoft);
    glow2.addColorStop(1, "rgba(74, 130, 255, 0)");
    ctx.fillStyle = glow2;
    ctx.fillRect(0, 0, W, H);

    // 点阵纹理
    ctx.fillStyle = T.dot;
    const pitch = 30;
    for (let y = 16; y < H; y += pitch) {
      for (let x = 16; x < W; x += pitch) {
        ctx.beginPath();
        ctx.arc(x, y, 1.6, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // ---------- 顶部品牌栏 ----------
    drawLogo(ctx, 72, 64, 72, T);

    ctx.font = font(700, 28);
    ctx.fillStyle = T.accent;
    ctx.textBaseline = "middle";
    drawTracked(ctx, item.siteUrl, 1008, 101, 0.4, "right");
    ctx.textBaseline = "top";

    // ---------- 主卡片 ----------
    ctx.save();
    ctx.shadowColor = T.cardShadow;
    ctx.shadowBlur = 60;
    ctx.shadowOffsetY = 24;
    rr(ctx, CARD_X, CARD_Y, CARD_W, cardBottom - CARD_Y, 32);
    ctx.fillStyle = T.card;
    ctx.fill();
    ctx.restore();

    // 标题
    ctx.font = font(700, titleSize);
    ctx.fillStyle = T.title;
    titleLines.forEach((line, i) => {
      ctx.fillText(line, innerX, titleTop + i * titleLh, innerW + 8);
    });

    // 蓝色信号短线
    const barGrad = ctx.createLinearGradient(innerX, 0, innerX + 64, 0);
    barGrad.addColorStop(0, T.accent);
    barGrad.addColorStop(1, T.accent2);
    rr(ctx, innerX, barTop, 64, ACCENT_H, 3);
    ctx.fillStyle = barGrad;
    ctx.fill();

    // 摘要正文（两端对齐：每行自适应占满整行，末行左对齐）
    if (body) {
      ctx.font = font(400, body.size);
      ctx.fillStyle = T.body;
      body.lines.forEach((line, i) => {
        const units = buildUnits(ctx, body.atoms, line, !!line.ellipsis);
        const isLast = i === body.lines.length - 1;
        drawJustifiedLine(ctx, units, body.spaceW, innerX, bodyTop + i * body.lineHeight, !isLast, innerW);
      });
    }

    // 来源行
    ctx.fillStyle = T.line;
    ctx.fillRect(innerX, dividerY, innerW, 1.5);

    // 链接图标
    ctx.save();
    ctx.translate(innerX, srcCenterY - 12);
    ctx.strokeStyle = T.muted;
    ctx.lineWidth = 2.4;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.beginPath();
    ctx.moveTo(10, 13);
    ctx.lineTo(10, 21);
    ctx.lineTo(22, 21);
    ctx.lineTo(22, 13);
    ctx.moveTo(16, 3);
    ctx.lineTo(16, 15);
    ctx.moveTo(11.5, 7.5);
    ctx.lineTo(16, 3);
    ctx.lineTo(20.5, 7.5);
    ctx.stroke();
    ctx.restore();

    let sx = innerX + 24 + 12;
    ctx.font = font(500, 24);
    ctx.fillStyle = T.muted;
    ctx.fillText("来源", sx, srcCenterY - 12);
    sx += ctx.measureText("来源").width + 16;

    // 为末尾日期预留宽度（日期紧跟在来源网址之后）
    const SEP = "·  ";
    const DATE_GAP = 14;
    ctx.font = font(500, 24);
    const dateW = ctx.measureText(SEP + item.dateText).width;
    const restW = Math.max(0, innerRight - sx - dateW - DATE_GAP);
    const showDomain =
      !!item.domain && item.domain.toLowerCase() !== item.sourceName.toLowerCase();

    ctx.font = font(600, 26);
    ctx.fillStyle = T.title;
    const nameMaxW = showDomain ? restW * 0.62 : restW;
    const nameText = fitText(ctx, item.sourceName, nameMaxW);
    ctx.fillText(nameText, sx, srcCenterY - 13);
    sx += ctx.measureText(nameText).width;

    if (showDomain) {
      ctx.font = font(500, 24);
      ctx.fillStyle = T.muted;
      const domAvail = Math.max(0, innerRight - sx - 14 - dateW - DATE_GAP);
      const domText = fitText(ctx, SEP + item.domain, domAvail);
      ctx.fillText(domText, sx + 14, srcCenterY - 12);
      sx += 14 + ctx.measureText(domText).width;
    }

    // 日期（原右上角位置，现挪到来源网址之后）
    ctx.font = font(500, 24);
    ctx.fillStyle = T.muted;
    const dateText = fitText(ctx, SEP + item.dateText, innerRight - sx - 14);
    ctx.fillText(dateText, sx + 14, srcCenterY - 12);

    return canvas;
  }

  global.PosterKit = {
    WIDTH: W,
    render: renderPoster,
  };
})(window);
