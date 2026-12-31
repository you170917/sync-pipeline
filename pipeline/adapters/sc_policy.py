from __future__ import annotations

import hashlib
import json
from datetime import datetime, timedelta, timezone
from typing import Any

from pipeline.adapters.base import BaseAdapter, RunContext, parse_datetime, request_with_retry
from pipeline.adapters.json_api import _get_path, _to_text
from pipeline.config import SourceConfig
from pipeline.models import FetchResult, RawItem, SourceState, utcnow


def _des_key(key: str) -> bytes:
    raw = (key or "").encode("utf-8")
    return (raw + b"\x00" * 8)[:8]


def _des_encrypt(text: str, key: str) -> str:
    from Crypto.Cipher import DES

    data = text.encode("utf-8")
    pad = 8 - len(data) % 8
    cipher = DES.new(_des_key(key), DES.MODE_ECB)
    return cipher.encrypt(data + bytes([pad]) * pad).hex()


def _des_decrypt(ciphertext_hex: str, key: str) -> str:
    from Crypto.Cipher import DES

    data = bytes.fromhex(ciphertext_hex)
    cipher = DES.new(_des_key(key), DES.MODE_ECB)
    plain = cipher.decrypt(data)
    if not plain:
        return ""
    pad = plain[-1]
    if 1 <= pad <= 8:
        plain = plain[:-pad]
    return plain.decode("utf-8")


class ScPolicyAdapter(BaseAdapter):
    """四川省政策文件库加密接口适配器（/resource/v1/api/getList）。

    请求参数 JSON 用 md5 + DES(ECB/PKCS7，key=szzcwjkey 取前 8 字节) 加密后作为 data 查询参数；
    响应 data 为加密 hex，解密后取 list（标题 / 发布机关 / 时间 / 详情 URL，正文由 S2.5 抓取）。
    """

    type_name = "sc_policy"

    def fetch(self, source: SourceConfig, state: SourceState, ctx: RunContext) -> FetchResult:
        if not source.url:
            return FetchResult(state=state, errors=["缺少 url"])
        try:
            from Crypto.Cipher import DES  # noqa: F401
        except Exception:
            return FetchResult(state=state, errors=["缺少 pycryptodome 依赖，无法解析四川省政策文件库接口"])
        opts = source.options or {}
        key = str(opts.get("key") or "szzcwjkey")
        params: dict[str, Any] = dict(opts.get("params") or {})
        raw = json.dumps(params, ensure_ascii=False, separators=(",", ":"))
        token = hashlib.md5(raw.encode("utf-8")).hexdigest() + "-" + _des_encrypt(raw, key)
        try:
            resp = request_with_retry(ctx, source.url, params={"data": token}, timeout=source.timeout_sec)
        except Exception as exc:
            return FetchResult(state=state, errors=[f"请求失败: {type(exc).__name__}: {exc}"])
        if resp.status_code >= 400:
            return FetchResult(state=state, errors=[f"HTTP {resp.status_code}"])
        try:
            payload = resp.json()
            enc = str(payload.get("data") or "")
            data = json.loads(_des_decrypt(enc, key))
        except Exception as exc:
            return FetchResult(state=state, errors=[f"响应解密失败: {type(exc).__name__}: {exc}"])
        raw_items = data.get("list") or []
        if not isinstance(raw_items, list):
            return FetchResult(state=state, errors=["接口未返回 list"])

        title_paths = opts.get("title_path") or "title"
        content_paths = opts.get("content_path") or ""
        date_paths = opts.get("date_path") or "pubTime"
        author_paths = opts.get("author_path") or "pubOrg"
        url_path = str(opts.get("url_path") or "sourceAddress")
        id_path = str(opts.get("id_path") or "id")

        first_run = state.last_published_at is None
        cutoff = (state.last_published_at - timedelta(minutes=10)) if state.last_published_at else None
        seen_ids: list[str] = list(state.extra.get("seen_ids") or [])
        seen_set = set(seen_ids)
        items: list[RawItem] = []
        for x in raw_items:
            if not isinstance(x, dict):
                continue
            title = _to_text(_get_path(x, str(title_paths)) if isinstance(title_paths, str) else None)
            if not title:
                continue
            content = _to_text(_get_path(x, str(content_paths))) if content_paths else ""
            published = parse_datetime(_to_text(_get_path(x, str(date_paths))))
            if cutoff and published and published < cutoff:
                continue
            url = _to_text(_get_path(x, url_path))
            if not url:
                continue
            ext_id = _to_text(_get_path(x, id_path)) or url
            if ext_id in seen_set or url in seen_set or any(it.url == url for it in items):
                continue
            items.append(
                RawItem(
                    source_id=source.id,
                    source_type=source.type,
                    external_id=ext_id,
                    url=url,
                    title=title,
                    author=_to_text(_get_path(x, str(author_paths))) or source.name,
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
            published_times = [it.published_at for it in items if it.published_at]
            if published_times:
                newest = max(published_times)
                if new_state.last_published_at is None or newest > new_state.last_published_at:
                    new_state.last_published_at = newest
        return FetchResult(items=items, state=new_state, errors=[])
