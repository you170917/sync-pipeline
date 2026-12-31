"""对 backfill_fallback.py 中因摘要/正文超长而校验失败的 fallback 条目做二次压缩修复。"""

from __future__ import annotations

import argparse
import json
import re
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from pipeline.config import load_dotenv, load_pipeline_config, load_sources_file, load_tags_file, resolve_llm  # noqa: E402
from pipeline.llm_client import LLMClient, LLMError  # noqa: E402
from pipeline.summarize import (  # noqa: E402
    _clean_highlights,
    build_system_prompt,
    build_user_prompt,
    validate_summary,
)
from scripts.backfill_fallback import parse_rows, row_to_event, sql_str  # noqa: E402

SUMMARY_SYSTEM = """你是严谨的中文科技编辑。请把给定的卡片摘要压缩到 70-100 个字符（中英文、数字、标点都计入），最多不超过 110 个字符。
要求：只依据给定标题、摘要、正文和原始素材，不得新增或编造事实、数字、观点；保留主体、核心动作与关键数字；输出严格 JSON 对象 {"summary_zh": "..."}，不要额外解释。"""

DETAIL_SYSTEM = """你是严谨的中文科技编辑。请把给定的话题正文压缩提炼到 130-170 个字符（中英文、数字、标点都计入），最多不超过 180 个字符。
要求：只依据给定标题、摘要、正文和原始素材，不得新增或编造事实、数字、观点；保留主体、核心动作、产品/模型名与关键数字；写成连贯段落，不用列表；输出严格 JSON 对象 {"detail_zh": "..."}，不要额外解释。"""

LOCK = threading.Lock()


def compress_summary(client: LLMClient, title: str, summary: str, detail: str, source: str) -> str:
    user = (
        f"标题：{title}\n当前摘要（{len(summary)} 字）：{summary}\n"
        f"当前正文：{detail}\n原始素材：{source[:2500]}\n\n请输出压缩后的 summary_zh（70-100 字，最多不超过 110 字）。"
    )
    feedback = ""
    best = ""
    for attempt in range(4):
        try:
            data = client.chat_json(SUMMARY_SYSTEM, user + feedback, temperature=0.0, max_tokens=500)
        except LLMError as exc:
            feedback = f"\n\n【重要】上次请求失败（{exc}），请只输出合法 JSON 对象。"
            continue
        text = re.sub(r"\s+", " ", str(data.get("summary_zh") or "").strip()).strip()
        if 20 <= len(text) <= 140:
            if len(text) <= 110:
                return text
            if not best or len(text) < len(best):
                best = text
            feedback = f"\n\n【修正要求】上次输出 {len(text)} 字，超过上限，请压缩到 90 字以内，删除次要细节，只保留核心事实。"
        else:
            feedback = f"\n\n【修正要求】上次输出 {len(text)} 字，不符合 70-110 字要求，请重新输出。"
    if best:
        return best
    cut = summary[:110]
    boundary = max(cut.rfind(ch) for ch in "。！？!?；;.")
    return cut[: boundary + 1] if boundary >= 60 else cut.rstrip() + "…"


def compress_detail(client: LLMClient, title: str, summary: str, detail: str, source: str) -> str:
    user = (
        f"标题：{title}\n摘要：{summary}\n当前正文（{len(detail)} 字）：{detail}\n"
        f"原始素材：{source[:2500]}\n\n请输出压缩后的 detail_zh（130-170 字，最多不超过 180 字）。"
    )
    feedback = ""
    best = ""
    for attempt in range(5):
        try:
            data = client.chat_json(DETAIL_SYSTEM, user + feedback, temperature=0.0, max_tokens=600)
        except LLMError as exc:
            feedback = f"\n\n【重要】上次请求失败（{exc}），请只输出合法 JSON 对象。"
            continue
        text = re.sub(r"\s+", " ", str(data.get("detail_zh") or "").strip()).strip()
        n = len(text)
        if 60 <= n <= 180:
            if n <= 180:
                return text
        if n > 180:
            if not best or n < len(best):
                best = text
            feedback = f"\n\n【修正要求】上次输出 {n} 字，超过 180 字上限，请删减到 160 字以内，只保留主体、核心动作与关键数字。"
        else:
            feedback = f"\n\n【修正要求】上次输出只有 {n} 字，过短，请补充最关键的事实与数据，控制在 140-170 字。"
    if best:
        cut = best[:178]
        boundary = max(cut.rfind(ch) for ch in "。！？!?；;.")
        return cut[: boundary + 1] if boundary >= 100 else cut.rstrip() + "…"
    cut = detail[:178]
    boundary = max(cut.rfind(ch) for ch in "。！？!?；;.")
    return cut[: boundary + 1] if boundary >= 100 else cut.rstrip() + "…"


def repair_row(client: LLMClient, row: dict, tags, cfg) -> dict:
    item_id = int(row["id"])
    ev = row_to_event(row)
    system = build_system_prompt(tags, cfg.llm.prompt_version)
    user = build_user_prompt(ev, cfg.llm.prompt_version)
    source = ev.primary.content_text or ev.primary.title
    last_err = ""
    for _attempt in range(3):
        try:
            data = client.chat_json(system, user, temperature=0.2, max_tokens=2000)
        except LLMError as exc:
            last_err = f"llm_error:{exc}"
            continue
        result, errors = validate_summary(data, tags.enabled_keys())
        if result is None and errors and all(("summary_zh 长度" in e or "detail_zh 长度" in e) for e in errors):
            title = str(data.get("title_zh") or "").strip()
            summary = str(data.get("summary_zh") or "").strip()
            detail = str(data.get("detail_zh") or "").strip()
            if len(summary) > 140:
                summary = compress_summary(client, title, summary, detail, source)
            if len(detail) > 180:
                detail = compress_detail(client, title, summary, detail, source)
            data = {**data, "summary_zh": summary, "detail_zh": detail}
            data["highlights"] = _clean_highlights(
                data.get("highlights"), " ".join([title, summary, detail])
            )
            result, errors = validate_summary(data, tags.enabled_keys())
        if result is None:
            last_err = ";".join(errors)
            continue
        if not result.is_ai_related:
            return {
                "id": item_id,
                "event_key": row.get("event_key"),
                "source_id": row.get("source_id"),
                "status": "delete",
                "reason": "not_ai_related",
            }
        return {
            "id": item_id,
            "event_key": row.get("event_key"),
            "source_id": row.get("source_id"),
            "status": "update",
            "title_zh": result.title_zh,
            "summary_zh": result.summary_zh,
            "detail_zh": result.detail_zh,
            "tag": result.tag,
            "importance": result.importance,
            "entities": result.entities,
            "highlights": result.highlights,
            "quality_flags": result.flags,
        }
    return {
        "id": item_id,
        "event_key": row.get("event_key"),
        "source_id": row.get("source_id"),
        "status": "failed",
        "reason": last_err,
    }


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--input", default=str(ROOT / "output" / "fallback_items_export.json"))
    ap.add_argument("--ids", required=True)
    ap.add_argument("--out", default=str(ROOT / "output" / "backfill_repair_results.jsonl"))
    ap.add_argument("--sql", default=str(ROOT / "output" / "backfill_repair.sql"))
    args = ap.parse_args()

    load_dotenv()
    sources = load_sources_file()
    tags = load_tags_file(ROOT / sources.tags_config)
    cfg = load_pipeline_config()
    settings = resolve_llm(sources)
    client = LLMClient(settings, timeout_sec=cfg.llm.timeout_sec, json_mode=cfg.llm.json_mode, max_retries=2)

    rows = parse_rows(Path(args.input).read_text(encoding="utf-8"))
    wanted = {int(x) for x in args.ids.replace("，", ",").split(",") if x.strip()}
    rows = [r for r in rows if int(r["id"]) in wanted]
    started = time.perf_counter()
    records: list[dict] = []
    with ThreadPoolExecutor(max_workers=min(5, max(1, len(rows)))) as pool:
        futures = {pool.submit(repair_row, client, row, tags, cfg): row for row in rows}
        for fut in as_completed(futures):
            row = futures[fut]
            try:
                rec = fut.result()
            except Exception as exc:  # noqa: BLE001
                rec = {"id": int(row["id"]), "event_key": row.get("event_key"), "status": "failed", "reason": str(exc)}
            records.append(rec)
            print(f"  {rec['id']} {rec['status']} {rec.get('reason') or ''}", file=sys.stderr, flush=True)

    now_iso = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    sql_lines = []
    for rec in records:
        if rec.get("status") != "update":
            continue
        sql_lines.append(
            "UPDATE items SET "
            f"title_zh={sql_str(rec['title_zh'])}, summary_zh={sql_str(rec['summary_zh'])}, detail_zh={sql_str(rec['detail_zh'])}, "
            f"tag={sql_str(rec['tag'])}, importance={int(rec['importance'])}, "
            f"entities_json={sql_str(json.dumps(rec['entities'], ensure_ascii=False))}, "
            f"highlights_json={sql_str(json.dumps(rec['highlights'], ensure_ascii=False))}, "
            "summary_status='ok', "
            f"quality_flags_json={sql_str(json.dumps(rec['quality_flags'], ensure_ascii=False))}, "
            f"updated_at={sql_str(now_iso)} WHERE id={int(rec['id'])} AND summary_status='fallback';"
        )
    Path(args.out).write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in records) + "\n", encoding="utf-8")
    Path(args.sql).write_text("\n".join(sql_lines) + ("\n" if sql_lines else ""), encoding="utf-8")
    ok = sum(1 for r in records if r.get("status") == "update")
    print(f"repair ok={ok}/{len(records)} usage={client.usage} elapsed={time.perf_counter()-started:.1f}s", file=sys.stderr)


if __name__ == "__main__":
    main()
