from __future__ import annotations

import re
from datetime import timedelta

from pipeline.adapters.base import BaseAdapter, RunContext, parse_datetime, request_with_retry
from pipeline.config import SourceConfig
from pipeline.models import FetchResult, RawItem, SourceState, utcnow


def _strip_md(text: str) -> str:
    t = re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", text or "")
    t = re.sub(r"[*_`>#]+", "", t)
    return re.sub(r"\s+", " ", t).strip()


class MarkdownChangelogAdapter(BaseAdapter):
    """Markdown 更新日志适配器（如智谱中文发布记录 docs.bigmodel.cn/.../new-releases.md）。

    按 `**YYYY-MM-DD**` 日期行切分条目；每个日期块生成一条，标题取块内首行。
    """

    type_name = "md_changelog"

    def fetch(self, source: SourceConfig, state: SourceState, ctx: RunContext) -> FetchResult:
        if not source.url:
            return FetchResult(state=state, errors=["缺少 url"])
        try:
            resp = request_with_retry(ctx, source.url, timeout=source.timeout_sec)
        except Exception as exc:
            return FetchResult(state=state, errors=[f"请求失败: {type(exc).__name__}: {exc}"])
        if resp.status_code >= 400:
            return FetchResult(state=state, errors=[f"HTTP {resp.status_code}"])
        text = resp.text or ""
        opts = source.options or {}
        date_re = re.compile(str(opts.get("date_regex") or r"^\*\*(\d{4}-\d{2}-\d{2})\*\*\s*$"), re.M)
        matches = list(date_re.finditer(text))
        first_run = state.last_published_at is None
        cutoff = (state.last_published_at - timedelta(minutes=10)) if state.last_published_at else None
        seen_ids: list[str] = list(state.extra.get("seen_ids") or [])
        seen_set = set(seen_ids)
        items: list[RawItem] = []
        for i, m in enumerate(matches):
            published = parse_datetime(m.group(1))
            if cutoff and published and published < cutoff:
                continue
            end = matches[i + 1].start() if i + 1 < len(matches) else len(text)
            block = text[m.end():end].strip()
            lines = [line.strip() for line in block.splitlines() if line.strip()]
            if not lines:
                continue
            title = _strip_md(lines[0])
            content = _strip_md("\n".join(lines))
            ext_id = f"{m.group(1)}-{i}"
            if not title or ext_id in seen_set:
                continue
            url = f"{source.url}#{ext_id}"
            items.append(
                RawItem(
                    source_id=source.id,
                    source_type=source.type,
                    external_id=ext_id,
                    url=url,
                    title=title,
                    author=source.name,
                    published_at=published,
                    fetched_at=utcnow(),
                    content_text=content or title,
                    is_backfill=first_run,
                )
            )
        items.sort(key=lambda it: it.published_at.timestamp() if it.published_at else 0, reverse=True)
        items = items[: source.max_items_per_run]
        new_state = state.model_copy(deep=True)
        if items:
            new_state.extra["seen_ids"] = (seen_ids + [it.external_id for it in items])[-500:]
            new_state.last_external_id = items[0].external_id
            times = [it.published_at for it in items if it.published_at]
            if times:
                newest = max(times)
                if new_state.last_published_at is None or newest > new_state.last_published_at:
                    new_state.last_published_at = newest
        return FetchResult(items=items, state=new_state, errors=[])
