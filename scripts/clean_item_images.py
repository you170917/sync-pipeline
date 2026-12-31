"""按图片真实尺寸 / SVG 徽章规则清理 D1 中历史条目的配图（images_json）。

只做与上下文无关的确定性过滤（不需要原文）：
  - 读取每张已入库图片的开头字节，解析真实宽高，丢弃过小的图（缩略图、画廊小图、徽章）；
  - 丢弃内容为 SVG 的图（无 .svg 扩展名的徽章）；
  - 探测失败或格式未知时保守保留。

用法（需在可访问 Cloudflare 的环境、已登录 wrangler）：
    python scripts/clean_item_images.py            # 预览，不写库
    python scripts/clean_item_images.py --apply    # 生成 SQL 并写入远端 D1
"""

from __future__ import annotations

import argparse
import json
import shutil
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace

import httpx

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from pipeline.images import filter_images_by_size  # noqa: E402

WORKERS_DIR = ROOT / "workers"
DB_NAME = "ai-daily"
NPX = shutil.which("npx") or "npx"


def _wrangler(args: list[str]) -> str:
    cmd = [NPX, "wrangler", "d1", "execute", DB_NAME, "--remote", *args]
    proc = subprocess.run(cmd, cwd=str(WORKERS_DIR), capture_output=True, text=True, encoding="utf-8", errors="replace")
    if proc.returncode != 0:
        raise RuntimeError(f"wrangler 执行失败: {' '.join(cmd)}\n{proc.stderr[-1200:]}")
    return proc.stdout


def fetch_rows() -> list[dict]:
    out = _wrangler(
        [
            "--json",
            "--command",
            "SELECT id, public_id, title_zh, source_type, source_url, images_json "
            "FROM items WHERE images_json IS NOT NULL AND images_json != '[]' ORDER BY id",
        ]
    )
    start = out.find("[")
    if start == -1:
        raise RuntimeError(f"无法解析 wrangler 输出: {out[:300]}")
    data = json.loads(out[start:])
    rows: list[dict] = []
    for block in data:
        rows.extend(block.get("results") or [])
    return rows


def main() -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(errors="replace")
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--apply", action="store_true", help="将清理结果写入远端 D1")
    args = ap.parse_args()

    rows = fetch_rows()
    print(f"含配图条目: {len(rows)}", flush=True)
    ctx = SimpleNamespace(client=httpx.Client(follow_redirects=True, timeout=httpx.Timeout(15.0, connect=6.0)))

    def check(row: dict):
        try:
            old = [str(u) for u in json.loads(row.get("images_json") or "[]")]
        except ValueError:
            old = []
        if not old:
            return None
        kept = filter_images_by_size(old, ctx)
        return (int(row["id"]), row.get("title_zh", ""), old, kept) if kept != old else None

    updates: list[tuple[int, list[str], list[str]]] = []
    try:
        with ThreadPoolExecutor(max_workers=8) as pool:
            results = list(pool.map(check, rows))
    finally:
        ctx.client.close()
    for res in results:
        if not res:
            continue
        item_id, title, old, kept = res
        updates.append((item_id, old, kept))
        print(f"#{item_id} {title[:40]}")
        for u in old:
            if u not in kept:
                print(f"    - {u}")

    if not updates:
        print("无需清理")
        return 0

    sql_lines = ["-- 按真实尺寸/SVG 规则清理历史条目配图"]
    for item_id, _old, kept in updates:
        payload = json.dumps(kept, ensure_ascii=False).replace("'", "''")
        sql_lines.append(f"UPDATE items SET images_json = '{payload}' WHERE id = {item_id};")
    sql = "\n".join(sql_lines) + "\n"
    out_dir = ROOT / "output"
    out_dir.mkdir(exist_ok=True)
    sql_path = out_dir / f"clean_item_images_{datetime.now(timezone.utc).strftime('%Y%m%d_%H%M%S')}.sql"
    sql_path.write_text(sql, encoding="utf-8")
    print(f"\n待更新 {len(updates)} 条，SQL 已写入 {sql_path}")

    if not args.apply:
        print("未加 --apply，仅预览")
        return 0
    proc = subprocess.run(
        [NPX, "wrangler", "d1", "execute", DB_NAME, "--remote", "--file", str(sql_path)],
        cwd=str(WORKERS_DIR),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    if proc.returncode != 0:
        print(proc.stdout[-2000:])
        print(proc.stderr[-2000:])
        return 1
    print(proc.stdout[-1000:])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
