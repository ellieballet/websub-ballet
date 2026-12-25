#!/usr/bin/env python3
"""
WebSub-Ballet 仓库自动化工具：
1. 扫描 subtitles/ 下所有 .srt / .vtt / .ass / .ssa 字幕
   - 自动读取同目录同名 .txt（里面直接粘贴视频网址或 B 站/YouTube 分享文案即可；也可选写 标题: / 分类: / 备注:）
   - 同时兼容 catalog-meta.json 手动覆盖配置
   - 生成 index.json
2. 读取 web-subtitle-extension/manifest.json 版本号，更新 version.json
3. 将 web-subtitle-extension/ 打包为 dist/WebSub-v{version}.zip（可直接上传至 GitHub Releases）
"""

from __future__ import annotations

import datetime
import json
import re
import urllib.parse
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
URL_RE = re.compile(r"https?://[^\s<>\"'\]）】》]+", re.IGNORECASE)
SLUG_FOLDER_RE = re.compile(r"^[a-z0-9]+(?:[-_][a-z0-9]+)*$")

TRACKING_QUERY_KEYS = {
    "share_source",
    "vd_source",
    "spm_id_from",
    "from_spmid",
    "buvid",
    "is_story_h5",
    "mid",
    "p_from",
    "share_medium",
    "share_plat",
    "share_session_id",
    "share_tag",
    "timestamp",
    "unique_k",
    "si",
    "feature",
    "utm_source",
    "utm_medium",
    "utm_campaign",
}


def decode_text(raw: bytes) -> str:
    for enc in ("utf-8-sig", "utf-16", "gb18030", "cp1251"):
        try:
            return raw.decode(enc)
        except Exception:
            continue
    return raw.decode("utf-8", errors="ignore")


def clean_video_url(raw_url: str) -> str:
    url = raw_url.strip().rstrip(".,;!?，。；！？)")
    try:
        parsed = urllib.parse.urlsplit(url)
        if not parsed.scheme or not parsed.netloc:
            return url
        if parsed.query:
            pairs = urllib.parse.parse_qsl(parsed.query, keep_blank_values=False)
            kept = [(k, v) for k, v in pairs if k.lower() not in TRACKING_QUERY_KEYS]
            new_query = urllib.parse.urlencode(kept)
        else:
            new_query = ""
        return urllib.parse.urlunsplit((parsed.scheme, parsed.netloc, parsed.path, new_query, ""))
    except Exception:
        return url


def format_folder_category(folder_name: str) -> str:
    if SLUG_FOLDER_RE.match(folder_name):
        return " ".join(part.capitalize() for part in re.split(r"[-_]+", folder_name) if part)
    return folder_name


def parse_sidecar_txt(txt_path: Path) -> dict:
    """
    解析与字幕同名的 .txt 文件：
    - 任意行中的 http(s):// 链接都会自动提取进 videoUrls（支持直接粘贴 B 站/YouTube 分享文案）
    - 如果粘贴的是“视频名 + 链接”（如 B 站分享文案），会自动把前面的视频名称提取进 videoTitles
    - 支持可选前缀：标题:/title:、视频名称:/视频名:/videoTitle:、分类:/category:、备注:/notes:、标签:/tags:
    """
    result = {
        "title": "",
        "category": "",
        "notes": "",
        "tags": [],
        "videoTitles": [],
        "videoUrls": [],
    }
    if not txt_path.exists() or not txt_path.is_file():
        return result

    text = decode_text(txt_path.read_bytes())
    seen_urls: set[str] = set()
    seen_video_titles: set[str] = set()

    def add_video_title(val: str) -> None:
        cleaned = val.strip().strip("】]").strip()
        # 如果开头有配对的【但结尾的】被去掉了，补回【】或保留原文
        if cleaned.startswith("【") and "】" not in cleaned:
            cleaned = cleaned + "】"
        if cleaned and cleaned not in seen_video_titles:
            seen_video_titles.add(cleaned)
            result["videoTitles"].append(cleaned)

    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue

        # 解析可选键值对
        kv_match = re.match(
            r"^(标题|title|视频名称|视频名|视频标题|videoTitle|videoTitles|分类|舞者|category|备注|说明|notes|标签|tags)\s*[:：]\s*(.+)$",
            line,
            re.IGNORECASE,
        )
        if kv_match:
            key = kv_match.group(1).lower()
            val = kv_match.group(2).strip()
            if key in ("标题", "title"):
                result["title"] = val
            elif key in ("视频名称", "视频名", "视频标题", "videotitle", "videotitles"):
                # 保留用户写的原始视频名称（含【】）
                v_clean = val.strip()
                if v_clean and v_clean not in seen_video_titles:
                    seen_video_titles.add(v_clean)
                    result["videoTitles"].append(v_clean)
            elif key in ("分类", "舞者", "category"):
                result["category"] = val
            elif key in ("备注", "说明", "notes"):
                result["notes"] = val
            elif key in ("标签", "tags"):
                result["tags"] = [t.strip() for t in re.split(r"[,，、\s]+", val) if t.strip()]
            continue

        # 提取行内所有网址
        urls_in_line = URL_RE.findall(line)
        for u in urls_in_line:
            cleaned = clean_video_url(u)
            if cleaned and cleaned not in seen_urls:
                seen_urls.add(cleaned)
                result["videoUrls"].append(cleaned)

        # 若该行既包含网址又包含描述文本（如直接粘贴 B 站分享文案），自动提取视频名称
        if urls_in_line:
            rest = URL_RE.sub("", line).strip()
            # 去掉外层多余的孤立结尾括号（B 站复制分享文案常见 `【xxx】xxx】 https://...`）
            if rest.endswith("】") and rest.count("】") > rest.count("【"):
                rest = rest[:-1].strip()
            if rest and len(rest) >= 2:
                add_video_title(rest)

    return result


def detect_bilingual(text: str, ext: str, filename: str = "") -> bool:
    if re.search(r"双语|bilingual", filename, re.IGNORECASE):
        return True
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

    total = zh_lines + foreign_lines
    return zh_lines >= 5 and foreign_lines >= 5 and (foreign_lines / max(1, total)) >= 0.2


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
        default_category = (
            format_folder_category(rel_inside.parts[0]) if len(rel_inside.parts) > 1 else "未分类"
        )

        raw_bytes = file_path.read_bytes()
        text = decode_text(raw_bytes)
        is_bilingual = detect_bilingual(text, ext, file_path.name)

        # 读取同目录同名 .txt（优先于默认值，catalog-meta.json 可再覆盖）
        sidecar = parse_sidecar_txt(file_path.with_suffix(".txt"))

        override = entries_meta.get(rel_posix) or entries_meta.get(rel_inside.as_posix()) or {}
        if not isinstance(override, dict):
            override = {}

        title = override.get("title") or sidecar["title"] or file_path.stem
        category = override.get("category") or sidecar["category"] or default_category
        notes = override.get("notes") or sidecar["notes"] or ""
        tags = override.get("tags") or sidecar["tags"] or []

        # 合并 .txt 与 catalog-meta.json 中的视频名称并去重
        merged_video_titles: list[str] = []
        raw_override_vtitles = override.get("videoTitles") or override.get("videoTitle") or []
        if isinstance(raw_override_vtitles, str):
            raw_override_vtitles = [raw_override_vtitles]
        for vt in list(sidecar["videoTitles"]) + list(raw_override_vtitles):
            vt_s = str(vt).strip()
            if vt_s and vt_s not in merged_video_titles:
                merged_video_titles.append(vt_s)

        # 合并 .txt 与 catalog-meta.json 中的视频链接并去重
        merged_urls: list[str] = []
        raw_override_urls = override.get("videoUrls") or []
        if isinstance(raw_override_urls, str):
            raw_override_urls = [raw_override_urls]
        for u in list(sidecar["videoUrls"]) + list(raw_override_urls):
            cleaned = clean_video_url(str(u))
            if cleaned and cleaned not in merged_urls:
                merged_urls.append(cleaned)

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
                "videoTitles": merged_video_titles,
                "videoUrls": merged_urls,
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
    linked_count = sum(1 for item in items if item["videoUrls"])
    print(f"[1/3] 已生成 index.json：共收录 {len(items)} 份字幕（其中 {linked_count} 份已绑定原视频链接）")

    version, zip_path = build_version_and_zip(meta)
    print(f"[2/3] 已生成 version.json：当前插件版本 v{version}")
    print(f"[3/3] 已打包插件压缩包：{zip_path}")
    print("")
    print("接下来操作：")
    print("  1) 打开 GitHub Desktop -> Commit to main -> Push origin（字幕库和网页立刻更新）")
    print(f"  2) 如果更新了插件，在 GitHub Releases 上传：{zip_path.name}")


if __name__ == "__main__":
    main()
