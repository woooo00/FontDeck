# -*- coding: utf-8 -*-
"""预渲染所有已装字体的 ASCII 字形图集（26 字母大小写 + 数字 + 常用符号）。

用法：
  PYTHONPATH=<repo>/packages/ocr;<site-packages> python scripts/build_glyph_atlas.py [--limit N]

输出到 %LOCALAPPDATA%/FontDeck/recover/glyph-atlas/<hash>.npz，
FontDeck 恢复转曲比对时 render_line_cached 会直接读取拼行。
"""
import argparse
import json
import os
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "packages" / "ocr"))
import worker  # noqa: E402


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--limit", type=int, default=0)
    args = ap.parse_args()
    idx = json.loads((ROOT / "data" / "index.json").read_text(encoding="utf-8"))
    seen = set()
    items = []
    for f in idx.get("faces", []):
        path = f.get("filePath")
        if not path or f.get("health") == "missing-file" or not os.path.exists(path):
            continue
        key = (os.path.abspath(path), int(f.get("collectionIndex") or 0))
        if key in seen:
            continue
        seen.add(key)
        items.append((path, int(f.get("collectionIndex") or 0), f.get("postScriptName") or ""))
    if args.limit:
        items = items[: args.limit]
    os.makedirs(worker.glyph_cache_dir(), exist_ok=True)
    t0 = time.time()
    ok = skip = fail = 0
    for i, (path, index, ps) in enumerate(items, 1):
        ap_path = worker.glyph_atlas_path(path, index)
        if ap_path and os.path.exists(ap_path):
            skip += 1
            continue
        try:
            out = worker.build_glyph_atlas(path, index)
            if out:
                ok += 1
            else:
                fail += 1
        except Exception as e:  # noqa: BLE001
            fail += 1
            if fail <= 5:
                print("FAIL", ps, repr(e)[:120], flush=True)
        if i % 100 == 0:
            print("progress %d/%d ok=%d skip=%d fail=%d %.1fs" % (
                i, len(items), ok, skip, fail, time.time() - t0), flush=True)
    print("done total=%d built=%d skipped=%d failed=%d %.1fs dir=%s" % (
        len(items), ok, skip, fail, time.time() - t0, worker.glyph_cache_dir()))


if __name__ == "__main__":
    main()