"""实体定位词表：为普通读者不熟悉的工具/中小厂商/小众模型提供简短定位，注入摘要 Prompt。

配置见 config/entity_notes.yaml。匹配规则：
- 大小写不敏感；
- 英文/数字开头或结尾的别名按整词边界匹配，避免误伤子串；
- 同一实体的多个别名有命中即收录，最多返回 limit 条（按命中别名长度优先，越具体越靠前）。
"""

from __future__ import annotations

import re
from functools import lru_cache
from pathlib import Path
from typing import Any

import yaml

PROJECT_ROOT = Path(__file__).resolve().parent.parent
NOTES_PATH = PROJECT_ROOT / "config" / "entity_notes.yaml"

DEFAULT_MAX_NOTES = 8


class EntityNote:
    def __init__(self, name: str, aliases: list[str], note: str) -> None:
        self.name = name
        self.aliases = aliases
        self.note = note
        self.patterns = [_alias_pattern(a) for a in aliases]


def _alias_pattern(alias: str) -> re.Pattern[str]:
    body = re.escape(alias.strip())
    left = r"(?<![A-Za-z0-9])" if re.match(r"[A-Za-z0-9]", alias.strip()[:1]) else ""
    right = r"(?![A-Za-z0-9])" if re.match(r"[A-Za-z0-9]", alias.strip()[-1:]) else ""
    return re.compile(left + body + right, re.IGNORECASE)


@lru_cache(maxsize=4)
def load_entity_notes(path: str | None = None) -> tuple[EntityNote, ...]:
    cfg_path = Path(path) if path else NOTES_PATH
    if not cfg_path.exists():
        return ()
    data = yaml.safe_load(cfg_path.read_text(encoding="utf-8")) or {}
    out: list[EntityNote] = []
    for raw in data.get("notes") or []:
        if not isinstance(raw, dict):
            continue
        aliases = [str(a).strip() for a in (raw.get("match") or []) if str(a).strip()]
        note = str(raw.get("note") or "").strip()
        if not aliases or not note:
            continue
        name = str(raw.get("name") or aliases[0]).strip()
        out.append(EntityNote(name=name, aliases=aliases, note=note))
    return tuple(out)


def match_entity_notes(text: str, limit: int = DEFAULT_MAX_NOTES, path: str | None = None) -> list[tuple[str, str]]:
    """返回命中的 (展示名, 定位说明) 列表，按命中别名具体程度排序。"""
    if not text:
        return []
    hits: list[tuple[int, int, str, str]] = []
    for idx, item in enumerate(load_entity_notes(path)):
        best_len = 0
        for alias, pat in zip(item.aliases, item.patterns):
            if pat.search(text):
                best_len = max(best_len, len(alias))
        if best_len:
            hits.append((best_len, -idx, item.name, item.note))
    hits.sort(reverse=True)
    return [(name, note) for _, _, name, note in hits[: max(1, limit)]]


def format_entity_notes_block(text: str, limit: int = DEFAULT_MAX_NOTES, path: str | None = None) -> str:
    """格式化为 Prompt 片段；无命中时返回空字符串。"""
    notes = match_entity_notes(text, limit=limit, path=path)
    if not notes:
        return ""
    lines = "\n".join(f"- {name}：{note}" for name, note in notes)
    return (
        "参考背景（仅当素材确实提到对应实体时，用于给读者补简短身份/定位；"
        "大众熟知的头部厂商与模型名称不加注解；不要整段照抄）：\n"
        f"{lines}\n"
    )


def dump_notes_for_debug() -> list[dict[str, Any]]:
    return [{"name": n.name, "aliases": n.aliases, "note": n.note} for n in load_entity_notes()]
