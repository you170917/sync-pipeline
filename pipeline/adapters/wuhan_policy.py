from __future__ import annotations

import json
import re
from datetime import datetime, timedelta, timezone

from pipeline.adapters.base import BaseAdapter, RunContext, parse_datetime, request_with_retry
from pipeline.config import SourceConfig
from pipeline.models import FetchResult, RawItem, SourceState, utcnow

_DOC_RE = re.compile(
    r'\{\s*"tit"\s*:\s*"(?P<tit>(?:[^"\\]|\\.)*)"\s*,\s*"pub"\s*:\s*"(?P<pub>(?:[^"\\]|\\.)*)"\s*,'
    r'\s*"url"\s*:\s*"(?P<url>(?:[^"\\]|\\.)*)"\s*,\s*"dT"\s*:\s*"(?P<dt>(?:[^"\\]|\\.)*)"',
    re.S,
)


def _unescape(raw: str) -> str:
    try:
        return json.loads(f'"{raw}"')
    except Exception:
        return raw.replace('\\"', '"').replace("\\\\", "\\")


class WuhanPolicyAdapter(BaseAdapter):
    """武汉市规范性文件统一发布平台（/gfk/index.jsonp，JS 对象回调) 适配器。"""

    type_name = "wuhan_policy"

    def fetch(self, source: SourceConfig, state: SourceState, ctx: RunContext) -> FetchResult:
        if not source.url:
            return FetchResult(state=state, errors=["缺少 url"])
        try:
            resp = request_with_retry(ctx, source.url, timeout=source.timeout_sec)
        except Exception as exc:
            return FetchResult(state=state, errors=[f"请求失败: {type(exc).__name__}: {exc}"])
        if resp.status_code >= 400:
            return FetchResult(state=state, errors=[f"HTTP {resp.status_code}"])
        text = resp.text
        first_run = state.last_published_at is None
        cutoff = (state.last_published_at - timedelta(minutes=10)) if state.last_published_at else None
        seen_ids: list[str] = list(state.extra.get("seen_ids") or [])
        seen_set = set(seen_ids)
        items: list[RawItem] = []
        for m in _DOC_RE.finditer(text):
            title = _unescape(m.group("tit")).strip()
            url = _unescape(m.group("url")).strip()
            if not title or not url.startswith(("http://", "https://")):
                continue
            published = parse_datetime(_unescape(m.group("dt")).strip())
            if cutoff and published and published < cutoff:
                continue
            if url in seen_set or any(it.url == url for it in items):
                continue
            items.append(
                RawItem(
                    source_id=source.id,
                    source_type=source.type,
                    external_id=url,
                    url=url,
                    title=title,
                    author=source.name,
                    published_at=published,
                    fetched_at=utcnow(),
                    content_text=title,
                    is_backfill=first_run,
                )
            )
        items.sort(key=lambda it: it.published_at.timestamp() if it.published_at else 0, reverse=True)
        items = items[: source.max_items_per_run]
        new_state = state.model_copy(deep=True)
        if items:
            new_state.extra["seen_ids"] = (seen_ids + [it.external_id for it in items])[-500:]
            new_state.last_external_id = items[0].external_id
            published_times = [it.published_at for it in items if it.published_at]
            if published_times:
                newest = max(published_times)
                if new_state.last_published_at is None or newest > new_state.last_published_at:
                    new_state.last_published_at = newest
        return FetchResult(items=items, state=new_state, errors=[])
