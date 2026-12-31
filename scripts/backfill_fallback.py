"""重译 D1 中 summary_status='fallback' 的英文兜底条目（DeepSeek 余额耗尽等导致）。

用法：
  1. 导出 fallback 条目（wrangler d1 execute --json ... > output/fallback_items_export.json）
  2. python scripts/backfill_fallback.py --input output/fallback_items_export.json \
       --sql output/backfill_fallback.sql
  3. cd workers && npx wrangler d1 execute ai-daily --remote --file=../output/backfill_fallback.sql

脚本会：
  - 命中 quality_filter（内容过短/无意义）的条目输出 DELETE；
  - 其余条目用当前 Prompt（v4）重新调用 DeepSeek 生成中文标题/摘要/正文；
  - LLM 判定 is_ai_related=false 的条目输出 DELETE；
  - 成功的条目输出 UPDATE（仅更新 still fallback 的行，避免覆盖新数据）。
"""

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

from pipeline.adapters.base import parse_datetime  # noqa: E402
from pipeline.clean import detect_language  # noqa: E402
from pipeline.config import (  # noqa: E402
    load_dotenv,
    load_pipeline_config,
    load_sources_file,
    load_tags_file,
    resolve_llm,
)
from pipeline.llm_client import LLMClient  # noqa: E402
from pipeline.models import Event, RawItem  # noqa: E402
from pipeline.score import quality_filter_reason  # noqa: E402
from pipeline.summarize import summarize_event  # noqa: E402

LOCK = threading.Lock()


def sql_str(value: str | None) -> str:
    return "'" + str(value or "").replace("'", "''") + "'"


def parse_rows(raw_text: str) -> list[dict]:
    m = re.search(r"\[\s*\{.*\}\s*\]", raw_text, re.S)
    if not m:
        raise SystemExit("无法从 D1 导出结果中解析 items")
    return json.loads(m.group(0))[0]["results"]


def row_to_event(row: dict) -> Event:
    raw_title = (row.get("raw_title") or row.get("title_zh") or "").strip()
    content = (row.get("raw_excerpt") or raw_title).strip()
    try:
        metrics = json.loads(row.get("metrics_json") or "{}") or {}
    except (ValueError, TypeError):
        metrics = {}
    published = parse_datetime(row.get("published_at"))
    item = RawItem(
        source_id=str(row.get("source_id") or ""),
        source_type=str(row.get("source_type") or ""),
        external_id=str(row.get("id") or ""),
        url=str(row.get("source_url") or ""),
        canonical_url=str(row.get("source_url") or ""),
        title=raw_title,
        published_at=published,
        language=detect_language(raw_title + " " + content),
        content_text=content,
        metrics=metrics,
    )
    return Event(
        primary=item,
        source_name=str(row.get("source_name") or ""),
        tier=int(row.get("source_tier") or 2),
        score=float(row.get("score") or 0.0),
        simhash=row.get("simhash"),
    )


def process_row(client: LLMClient, row: dict, tags, cfg) -> dict:
    item_id = int(row["id"])
    ev = row_to_event(row)
    short_reason = quality_filter_reason(ev.primary, cfg)
    if short_reason:
        return {
            "id": item_id,
            "event_key": row.get("event_key"),
            "source_id": row.get("source_id"),
            "status": "delete",
            "reason": short_reason,
        }
    result = None
    last_error = ""
    for _attempt in range(3):
        try:
            result = summarize_event(client, ev, tags, cfg)
        except Exception as exc:  # noqa: BLE001
            last_error = f"exception:{type(exc).__name__}:{exc}"
            continue
        if result.status == "ok" or not result.is_ai_related:
            break
        last_error = ";".join(result.flags) or "fallback"
    if result is None:
        return {
            "id": item_id,
            "event_key": row.get("event_key"),
            "source_id": row.get("source_id"),
            "status": "failed",
            "reason": last_error,
        }
    if not result.is_ai_related:
        return {
            "id": item_id,
            "event_key": row.get("event_key"),
            "source_id": row.get("source_id"),
            "status": "delete",
            "reason": "not_ai_related",
        }
    if result.status != "ok":
        return {
            "id": item_id,
            "event_key": row.get("event_key"),
            "source_id": row.get("source_id"),
            "status": "failed",
            "reason": ";".join(result.flags) or "fallback",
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


def build_sql(records: list[dict], now_iso: str) -> str:
    updates: list[str] = []
    del_keys: list[str] = []
    del_ids: list[int] = []
    for rec in records:
        if rec.get("status") == "update":
            updates.append(
                "UPDATE items SET "
                f"title_zh={sql_str(rec['title_zh'])}, "
                f"summary_zh={sql_str(rec['summary_zh'])}, "
                f"detail_zh={sql_str(rec['detail_zh'])}, "
                f"tag={sql_str(rec['tag'])}, "
                f"importance={int(rec.get('importance') or 3)}, "
                f"entities_json={sql_str(json.dumps(rec.get('entities') or [], ensure_ascii=False))}, "
                f"highlights_json={sql_str(json.dumps(rec.get('highlights') or [], ensure_ascii=False))}, "
                "summary_status='ok', "
                f"quality_flags_json={sql_str(json.dumps(rec.get('quality_flags') or [], ensure_ascii=False))}, "
                f"updated_at={sql_str(now_iso)} "
                f"WHERE id={int(rec['id'])} AND summary_status='fallback';"
            )
        elif rec.get("status") == "delete":
            if rec.get("event_key"):
                del_keys.append(rec["event_key"])
            del_ids.append(int(rec["id"]))
    lines: list[str] = []
    lines.extend(updates)
    if del_keys:
        keys_sql = ", ".join(sql_str(k) for k in del_keys)
        lines.append(f"DELETE FROM item_links WHERE event_key IN ({keys_sql});")
    if del_ids:
        ids_sql = ", ".join(str(i) for i in del_ids)
        lines.append(f"DELETE FROM items WHERE id IN ({ids_sql});")
    return "\n".join(lines) + "\n"


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--input", default=str(ROOT / "output" / "fallback_items_export.json"))
    ap.add_argument("--out", default=str(ROOT / "output" / "backfill_fallback_results.jsonl"))
    ap.add_argument("--sql", default=str(ROOT / "output" / "backfill_fallback.sql"))
    ap.add_argument("--workers", type=int, default=5)
    ap.add_argument("--limit", type=int, default=0)
    ap.add_argument("--ids", default="", help="只处理指定条目 id（逗号分隔）")
    args = ap.parse_args()

    load_dotenv()
    sources = load_sources_file()
    tags = load_tags_file(ROOT / sources.tags_config)
    cfg = load_pipeline_config()
    settings = resolve_llm(sources)
    if not settings.api_key:
        raise SystemExit("缺少 LLM API Key（DEEPSEEK_API_KEY / LLM_API_KEY）")
    client = LLMClient(
        settings,
        timeout_sec=cfg.llm.timeout_sec,
        json_mode=cfg.llm.json_mode,
        max_retries=2,
    )

    rows = [r for r in parse_rows(Path(args.input).read_text(encoding="utf-8")) if r.get("summary_status", "fallback") == "fallback"]
    if args.ids.strip():
        wanted = {int(x) for x in args.ids.replace("，", ",").split(",") if x.strip()}
        rows = [r for r in rows if int(r["id"]) in wanted]
    if args.limit:
        rows = rows[: args.limit]
    print(f"fallback rows={len(rows)} model={settings.model} prompt={cfg.llm.prompt_version}", file=sys.stderr)

    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    if out_path.exists():
        out_path.unlink()

    started = time.perf_counter()
    completed = 0
    counts = {"update": 0, "delete": 0, "failed": 0}
    records: list[dict] = []

    def record(rec: dict) -> None:
        nonlocal completed
        with LOCK:
            with out_path.open("a", encoding="utf-8") as f:
                f.write(json.dumps(rec, ensure_ascii=False) + "\n")
            records.append(rec)
            completed += 1
            counts[rec.get("status", "failed")] = counts.get(rec.get("status", "failed"), 0) + 1
            if completed % 10 == 0 or completed == len(rows):
                print(
                    f"progress {completed}/{len(rows)} update={counts['update']} delete={counts['delete']} "
                    f"failed={counts['failed']} elapsed={time.perf_counter() - started:.1f}s",
                    file=sys.stderr,
                    flush=True,
                )

    with ThreadPoolExecutor(max_workers=max(1, args.workers)) as pool:
        futures = {pool.submit(process_row, client, row, tags, cfg): row for row in rows}
        for fut in as_completed(futures):
            row = futures[fut]
            try:
                rec = fut.result()
            except Exception as exc:  # noqa: BLE001
                rec = {
                    "id": int(row["id"]),
                    "event_key": row.get("event_key"),
                    "source_id": row.get("source_id"),
                    "status": "failed",
                    "reason": f"exception:{type(exc).__name__}:{exc}",
                }
            record(rec)

    now_iso = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    sql = build_sql(records, now_iso)
    Path(args.sql).write_text(sql, encoding="utf-8")
    print(
        f"finished update={counts['update']} delete={counts['delete']} failed={counts['failed']} "
        f"usage={client.usage} elapsed={time.perf_counter() - started:.1f}s sql={args.sql}",
        file=sys.stderr,
    )
    failed = [r for r in records if r.get("status") == "failed"]
    if failed:
        print("failed rows:", file=sys.stderr)
        for r in failed:
            print(f"  {r['id']} {r.get('source_id')} {r.get('reason')}", file=sys.stderr)


if __name__ == "__main__":
    main()
