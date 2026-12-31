"""回填历史条目的身份/定位注解（Prompt v5：摘要 ≤150 字、详情 ≤300 字）。

用法：
  1. 导出 D1 全部 items：
       cd workers && npx wrangler d1 execute ai-daily --remote --json --command \
         "SELECT id, event_key, source_id, source_name, source_type, source_tier, raw_title, raw_excerpt, \
          metrics_json, published_at, title_zh, summary_zh, detail_zh, tag, importance, entities_json, \
          highlights_json, summary_status FROM items ORDER BY id;" > ../output/all_items_export.json
  2. 本地试跑 / 全量生成 SQL：
       python scripts/backfill_annotations.py --input output/all_items_export.json \
         --out output/backfill_annotations_results.jsonl --sql output/backfill_annotations.sql
  3. 写入生产 D1：
       cd workers && npx wrangler d1 execute ai-daily --remote --file=../output/backfill_annotations.sql

说明：
  - 使用当前摘要 Prompt（v5）+ 作者身份（sources.yaml 的 identity）+ 实体定位词表（config/entity_notes.yaml）；
  - 把此前已发布的中文标题/摘要/正文作为事实基线，与原始素材一起喂给模型，要求补充身份/定位注解并扩写；
  - LLM 判定非 AI 相关或反复校验失败的行保留原内容（status=skip），不删除历史条目；
  - 成功的条目输出 UPDATE（更新标题/摘要/正文/tag/importance/entities/highlights/flags）。
"""

from __future__ import annotations

import argparse
import json
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from pipeline.config import (  # noqa: E402
    SourcesFile,
    load_dotenv,
    load_pipeline_config,
    load_sources_file,
    load_tags_file,
    resolve_llm,
)
from pipeline.entity_notes import format_entity_notes_block  # noqa: E402
from pipeline.llm_client import LLMClient, LLMError  # noqa: E402
from pipeline.summarize import (  # noqa: E402
    SUMMARY_MAX,
    _normalize_lengths,
    build_system_prompt,
    check_numbers,
    format_identity_block,
    validate_summary,
)
from scripts.backfill_fallback import parse_rows, row_to_event, sql_str  # noqa: E402

LOCK = threading.Lock()

# 已从 sources.yaml 删除、但 D1 仍有历史条目的 X 账号身份
LEGACY_IDENTITIES = {
    "x_minchoi": "Min Choi，AI 科技博主、X 创作者",
    "x_theo": "Theo Browne，T3 Code / T3 Tools CEO，资深工程师",
    "x_arankomatsuzaki": "Aran Komatsuzaki，AI 研究者与资讯博主",
    "x_akhaliq": "AK，Hugging Face 机器学习研究者、AI 资讯博主",
}

BACKFILL_USER = """来源：{source_name}（层级 T{tier}）
{identity_block}发布时间：{published_at}
原始标题：{raw_title}
原始素材（可能已截断；若包含长文、帖子正文或讨论评论，请提炼其主要内容与主要观点，不要评论素材本身缺了什么）：
{content}
此前已发布的中文内容（可沿用其中的事实并在此基础上改写，保留原有核心信息，不得新增其中没有的事实）：
标题：{title_zh}
摘要：{summary_zh}
正文：{detail_zh}
{notes_block}互动数据：{metrics}
请按系统要求重写全部 JSON 字段：title_zh 不超过 28 个字符；summary_zh 约 100-140 字（最多不超过 150 字）；detail_zh 约 220-280 字（最多不超过 300 字）。在原有事实基础上，对普通读者不熟悉的作者身份、工具定位、小众公司/模型定位补上简短注解，并适当补充原有内容里的细节；大众熟知的头部大厂与模型名不加注解。tag 必须从枚举中选择，highlights 必须原样出现在 title_zh、summary_zh 或 detail_zh 中。
"""


def attach_source_context(ev, sources: SourcesFile) -> None:
    src = sources.by_id(ev.primary.source_id)
    if src is not None:
        ev.source_identity = src.identity or ""
    else:
        ev.source_identity = LEGACY_IDENTITIES.get(ev.primary.source_id, "")


def build_backfill_user_prompt(row: dict, ev, tags=None) -> str:
    p = ev.primary
    metrics = ", ".join(f"{k}={v}" for k, v in (p.metrics or {}).items() if v not in (None, 0, "", [])) or "无"
    content = (p.content_text or p.title or "")[:5000]
    existing = " ".join(
        str(row.get(k) or "") for k in ("title_zh", "summary_zh", "detail_zh")
    )
    notes_text = " ".join([p.title or "", content[:3000], existing])
    return (
        BACKFILL_USER.replace("{source_name}", ev.source_name or p.source_id)
        .replace("{identity_block}", format_identity_block(ev.source_identity))
        .replace("{tier}", str(ev.tier))
        .replace("{published_at}", p.published_at.isoformat() if p.published_at else "未知")
        .replace("{raw_title}", p.title)
        .replace("{title_zh}", str(row.get("title_zh") or ""))
        .replace("{summary_zh}", str(row.get("summary_zh") or ""))
        .replace("{detail_zh}", str(row.get("detail_zh") or ""))
        .replace("{notes_block}", format_entity_notes_block(notes_text))
        .replace("{metrics}", metrics)
        .replace("{content}", content)
    )


def process_row(client: LLMClient, row: dict, sources: SourcesFile, tags, cfg, system: str) -> dict:
    item_id = int(row["id"])
    ev = row_to_event(row)
    attach_source_context(ev, sources)
    user = build_backfill_user_prompt(row, ev)
    enabled_tags = tags.enabled_keys()
    last_err = ""
    feedback = ""
    for attempt in range(3):
        try:
            data = client.chat_json(
                system,
                user + feedback,
                temperature=0.0 if attempt else 0.2,
                max_tokens=2000,
            )
        except LLMError as exc:
            last_err = f"llm_error:{exc}"
            feedback = "\n\n【重要】请严格只输出一个合法 JSON 对象，不要输出任何解释或代码块。"
            continue
        data = _normalize_lengths(data)
        result, errors = validate_summary(data, enabled_tags)
        if result is None:
            last_err = ";".join(errors)
            feedback = (
                "\n\n【修正要求】上一次输出不合格："
                + "；".join(errors)
                + f"。请重新输出严格 JSON 对象并补齐所有字段：title_zh 不超过 28 个字符，summary_zh 最多不超过 {SUMMARY_MAX} 个字符，"
                "detail_zh 最多不超过 300 个字符（中英文、数字、标点都计入），tag 必须从枚举中选择，highlights 必须取自输出原文。"
            )
            continue
        if not result.is_ai_related:
            return {
                "id": item_id,
                "source_id": row.get("source_id"),
                "status": "skip",
                "reason": "not_ai_related",
            }
        metric_values = " ".join(str(v) for v in (ev.primary.metrics or {}).values() if v not in (None, "", []))
        src_text = " ".join(
            [
                ev.primary.title,
                ev.primary.content_text,
                str(ev.primary.published_at.year) if ev.primary.published_at else "",
                metric_values,
            ]
        )
        if not check_numbers(result.summary_zh, src_text):
            result.flags.append("number_mismatch")
        return {
            "id": item_id,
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
        "source_id": row.get("source_id"),
        "status": "failed",
        "reason": last_err,
    }


def build_sql(records: list[dict], now_iso: str) -> str:
    lines: list[str] = []
    for rec in records:
        if rec.get("status") != "update":
            continue
        lines.append(
            "UPDATE items SET "
            f"title_zh={sql_str(rec['title_zh'])}, "
            f"summary_zh={sql_str(rec['summary_zh'])}, "
            f"detail_zh={sql_str(rec['detail_zh'])}, "
            f"tag={sql_str(rec['tag'])}, "
            f"importance={int(rec.get('importance') or 3)}, "
            f"entities_json={sql_str(json.dumps(rec.get('entities') or [], ensure_ascii=False))}, "
            f"highlights_json={sql_str(json.dumps(rec.get('highlights') or [], ensure_ascii=False))}, "
            f"quality_flags_json={sql_str(json.dumps(rec.get('quality_flags') or [], ensure_ascii=False))}, "
            f"updated_at={sql_str(now_iso)} "
            f"WHERE id={int(rec['id'])};"
        )
    return "\n".join(lines) + ("\n" if lines else "")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--input", default=str(ROOT / "output" / "all_items_export.json"))
    ap.add_argument("--out", default=str(ROOT / "output" / "backfill_annotations_results.jsonl"))
    ap.add_argument("--sql", default=str(ROOT / "output" / "backfill_annotations.sql"))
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
    system = build_system_prompt(tags, cfg.llm.prompt_version)

    rows = parse_rows(Path(args.input).read_text(encoding="utf-8"))
    if args.ids.strip():
        wanted = {int(x) for x in args.ids.replace("，", ",").split(",") if x.strip()}
        rows = [r for r in rows if int(r["id"]) in wanted]
    if args.limit:
        rows = rows[: args.limit]
    print(f"rows={len(rows)} model={settings.model} prompt={cfg.llm.prompt_version}", file=sys.stderr, flush=True)

    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    if out_path.exists() and not args.ids.strip():
        out_path.unlink()

    started = time.perf_counter()
    completed = 0
    counts = {"update": 0, "skip": 0, "failed": 0}
    records: list[dict] = []

    def record(rec: dict) -> None:
        nonlocal completed
        with LOCK:
            with out_path.open("a", encoding="utf-8") as f:
                f.write(json.dumps(rec, ensure_ascii=False) + "\n")
            records.append(rec)
            completed += 1
            st = rec.get("status", "failed")
            counts[st] = counts.get(st, 0) + 1
            if completed % 10 == 0 or completed == len(rows):
                print(
                    f"progress {completed}/{len(rows)} update={counts['update']} skip={counts['skip']} "
                    f"failed={counts['failed']} elapsed={time.perf_counter() - started:.1f}s",
                    file=sys.stderr,
                    flush=True,
                )

    with ThreadPoolExecutor(max_workers=max(1, args.workers)) as pool:
        futures = {
            pool.submit(process_row, client, row, sources, tags, cfg, system): row for row in rows
        }
        for fut in as_completed(futures):
            row = futures[fut]
            try:
                rec = fut.result()
            except Exception as exc:  # noqa: BLE001
                rec = {
                    "id": int(row["id"]),
                    "source_id": row.get("source_id"),
                    "status": "failed",
                    "reason": f"exception:{type(exc).__name__}:{exc}",
                }
            record(rec)

    now_iso = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    sql = build_sql(records, now_iso)
    Path(args.sql).write_text(sql, encoding="utf-8")
    print(
        f"finished update={counts['update']} skip={counts['skip']} failed={counts['failed']} "
        f"usage={client.usage} elapsed={time.perf_counter() - started:.1f}s sql={args.sql}",
        file=sys.stderr,
    )
    failed = [r for r in records if r.get("status") == "failed"]
    if failed:
        print("failed rows:", file=sys.stderr)
        for r in failed[:50]:
            print(f"  {r['id']} {r.get('source_id')} {r.get('reason')}", file=sys.stderr)


if __name__ == "__main__":
    main()
