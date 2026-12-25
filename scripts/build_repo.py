#!/usr/bin/env python3
"""
WebSub-Ballet 仓库自动化工具：
1. 扫描 subtitles/ 下所有 .srt / .vtt / .ass / .ssa 字幕，结合 catalog-meta.json 自动生成 index.json
2. 读取 web-subtitle-extension/manifest.json 版本号，更新 version.json
3. 将 web-subtitle-extension/ 打包为 dist/WebSub-v{version}.zip（可直接上传至 GitHub Releases）
"""

from __future__ import annotations

import datetime
import json
import os
import re
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SUBTITLES_DIR = ROOT / "subtitles"
EXT_DIR = ROOT / "web-subtitle-extension"
META_FILE = ROOT / "catalog-meta.json"
INDEX_FILE = ROOT / "index.json"
VERSION_FILE = ROOT / "version.json"
DIST_DIR = ROOT / "dist"

GITHUB_USER = "ellieballet"
GITHUB_REPO = "websub-ballet"
SUPPORTED_EXTS = {".srt", ".vtt", ".ass", ".ssa"}

CJK_RE = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]")
FOREIGN_RE = re.compile(r"[A-Za-z\u0400-\u04ff\u00c0-\u024f\u3040-\u30ff\uac00-\ud7af]")
ASS_TAG_RE = re.compile(r"\{[^}]*\}")


def decode_text(raw: bytes) -> str:
    for enc in ("utf-8-sig", "utf-16", "gb18030", "cp1251"):
        try:
            return raw.decode(enc)
        except Exception:
            continue
    return raw.decode("utf-8", errors="ignore")


def detect_bilingual(text: str, ext: str) -> bool:
    sample_lines: list[str] = []
    if ext in (".ass", ".ssa"):
        for line in text.splitlines():
            if line.lower().startswith("dialogue:"):
                parts = line.split(",", 9)
                if len(parts) >= 10:
                    cleaned = ASS_TAG_RE.sub("", parts[9]).replace(r"\N", "\n").replace(r"\n", "\n")
                    sample_lines.extend(cleaned.splitlines())
    else:
        for line in text.splitlines():
            s = line.strip()
            if not s or "-->" in s or s.isdigit() or s.upper().startswith("WEBVTT"):
                continue
            sample_lines.append(s)

    zh_lines = 0
    foreign_lines = 0
    for line in sample_lines[:400]:
        has_cjk = bool(CJK_RE.search(line))
        has_foreign = bool(FOREIGN_RE.search(line))
        if has_cjk:
            zh_lines += 1
        elif has_foreign:
            foreign_lines += 1

    return zh_lines >= 2 and foreign_lines >= 2


def load_meta() -> dict:
    if not META_FILE.exists():
        return {"releaseNotes": "", "entries": {}}
    try:
        return json.loads(META_FILE.read_text(encoding="utf-8"))
    except Exception as exc:
        print(f"[警告] 读取 catalog-meta.json 失败，将使用默认配置：{exc}")
        return {"releaseNotes": "", "entries": {}}


def build_index(meta: dict) -> list[dict]:
    SUBTITLES_DIR.mkdir(parents=True, exist_ok=True)
    entries_meta = meta.get("entries") or {}
    items: list[dict] = []

    for file_path in sorted(SUBTITLES_DIR.rglob("*")):
        if not file_path.is_file():
            continue
        ext = file_path.suffix.lower()
        if ext not in SUPPORTED_EXTS:
            continue

        rel_posix = file_path.relative_to(ROOT).as_posix()
        rel_inside = file_path.relative_to(SUBTITLES_DIR)
        default_category = rel_inside.parts[0] if len(rel_inside.parts) > 1 else "未分类"

        raw_bytes = file_path.read_bytes()
        text = decode_text(raw_bytes)
        is_bilingual = detect_bilingual(text, ext)

        override = entries_meta.get(rel_posix) or entries_meta.get(rel_inside.as_posix()) or {}
        if not isinstance(override, dict):
            override = {}

        title = override.get("title") or file_path.stem
        category = override.get("category") or default_category
        video_urls = override.get("videoUrls") or []
        if isinstance(video_urls, str):
            video_urls = [video_urls]
        notes = override.get("notes") or ""
        tags = override.get("tags") or []

        stat = file_path.stat()
        mtime = datetime.datetime.fromtimestamp(stat.st_mtime).strftime("%Y-%m-%d")

        items.append(
            {
                "id": re.sub(r"[^0-9A-Za-z\u4e00-\u9fff_-]+", "-", rel_inside.as_posix()).strip("-"),
                "title": title,
                "filename": file_path.name,
                "category": category,
                "format": ext.lstrip("."),
                "bilingual": is_bilingual,
                "sizeBytes": stat.st_size,
                "updatedAt": mtime,
                "path": rel_posix,
                "videoUrls": [u for u in video_urls if str(u).strip()],
                "notes": notes,
                "tags": tags,
            }
        )

    items.sort(key=lambda x: (x["category"].lower(), x["title"].lower(), x["format"]))

    payload = {
        "name": "Ellie Ballet Subtitles",
        "owner": GITHUB_USER,
        "repo": f"https://github.com/{GITHUB_USER}/{GITHUB_REPO}",
        "updatedAt": datetime.datetime.now().strftime("%Y-%m-%d %H:%M"),
        "count": len(items),
        "items": items,
    }
    INDEX_FILE.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return items


def build_version_and_zip(meta: dict) -> tuple[str, Path]:
    manifest_path = EXT_DIR / "manifest.json"
    if not manifest_path.exists():
        raise FileNotFoundError(f"未找到插件清单：{manifest_path}")

    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    version = manifest.get("version", "1.0.0")

    release_notes = meta.get("releaseNotes") or f"WebSub v{version} 更新"
    version_payload = {
        "version": version,
        "updatedAt": datetime.datetime.now().strftime("%Y-%m-%d"),
        "notes": release_notes,
        "downloadUrl": f"https://github.com/{GITHUB_USER}/{GITHUB_REPO}/releases/latest",
        "siteUrl": f"https://{GITHUB_USER}.github.io/{GITHUB_REPO}/",
    }
    VERSION_FILE.write_text(json.dumps(version_payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    DIST_DIR.mkdir(parents=True, exist_ok=True)
    zip_path = DIST_DIR / f"WebSub-v{version}.zip"
    with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for file_path in sorted(EXT_DIR.rglob("*")):
            if not file_path.is_file():
                continue
            if file_path.name in {".DS_Store", "Thumbs.db"}:
                continue
            arcname = f"web-subtitle-extension/{file_path.relative_to(EXT_DIR).as_posix()}"
            zf.write(file_path, arcname)

    return version, zip_path


def main() -> None:
    print("========================================")
    print("  WebSub-Ballet 字幕清单更新 & 插件打包")
    print("========================================")
    meta = load_meta()
    items = build_index(meta)
    print(f"[1/3] 已生成 index.json：共收录 {len(items)} 份字幕")

    version, zip_path = build_version_and_zip(meta)
    print(f"[2/3] 已生成 version.json：当前插件版本 v{version}")
    print(f"[3/3] 已打包插件压缩包：{zip_path}")
    print("")
    print("接下来操作：")
    print("  1) 打开 GitHub Desktop -> Commit to main -> Push origin（字幕库和网页立刻更新）")
    print(f"  2) 如果更新了插件，在 GitHub Releases 上传：{zip_path.name}")


if __name__ == "__main__":
    main()
