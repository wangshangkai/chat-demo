#!/usr/bin/env python3
"""把 DeepSeek 分享链接转换为 chat-demo 可导入的历史会话 ZIP。

只使用 Python 标准库。生成的文件可直接通过
设置 -> 数据管理 -> 导入历史对话 导入。
"""

from __future__ import annotations

import argparse
import gzip
import json
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from datetime import datetime, timezone
from pathlib import Path

SHARE_HOST = "chat.deepseek.com"
SHARE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{6,64}$")
API_URL = f"https://{SHARE_HOST}/api/v0/share/content"
EXPORT_FORMAT_VERSION = 3
MAX_BYTES = 8 * 1024 * 1024
TIMEOUT_SECONDS = 30
FALLBACK_TITLE = "分享的对话"

MESSAGE_STATUSES = {
    "WIP",
    "FINISHED",
    "CONTENT_FILTER",
    "FAILED",
    "INCOMPLETE",
    "CONTEXT_LENGTH_EXCEEDED",
    "TIMEOUT",
}
SEARCH_STATUSES = {"WIP", "FINISHED", "FAILED"}
FIND_STATUSES = {"WIP", "FINISHED", "NO_RESULT", "FAILED"}
TIP_STYLES = {"INFO", "WARNING", "CAUTION"}


class ShareImportError(Exception):
    pass


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def to_iso(value, fallback=None):
    """Unix 秒 / ISO 字符串 -> 归档格式的 UTC 时间。"""
    if value is None:
        return fallback
    if isinstance(value, bool):
        return fallback
    if isinstance(value, (int, float)):
        seconds = float(value)
        if seconds > 1e12:
            seconds /= 1000
        try:
            moment = datetime.fromtimestamp(seconds, tz=timezone.utc)
        except (OverflowError, OSError, ValueError):
            return fallback
        return moment.isoformat(timespec="milliseconds").replace("+00:00", "Z")
    if isinstance(value, str):
        text = value.strip()
        if not text:
            return fallback
        try:
            moment = datetime.fromisoformat(text.replace("Z", "+00:00"))
        except ValueError:
            return fallback
        if moment.tzinfo is None:
            moment = moment.replace(tzinfo=timezone.utc)
        return moment.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace(
            "+00:00", "Z"
        )
    return fallback


def as_int(value, default=None):
    if isinstance(value, bool) or not isinstance(value, int):
        return default
    return value if value >= 0 else default


def as_str(value, default=""):
    return value if isinstance(value, str) else default


def nullable_str(value):
    return value if isinstance(value, str) else None


def optional_int(obj, key):
    value = as_int(obj.get(key))
    return {key: value} if value is not None else {}


def status_of(value, allowed, default):
    return value if isinstance(value, str) and value in allowed else default


def parse_share_link(raw: str) -> str:
    text = (raw or "").strip()
    if not text:
        raise ShareImportError("请输入分享链接。")
    match = re.search(r"https?://[^\s<>\"']+", text)
    if match:
        text = match.group(0)
    if SHARE_ID_RE.fullmatch(text):
        return text

    parsed = urllib.parse.urlparse(text)
    if parsed.scheme not in ("http", "https"):
        raise ShareImportError("分享链接必须以 http:// 或 https:// 开头。")
    if (parsed.hostname or "").lower() != SHARE_HOST:
        raise ShareImportError("只支持 chat.deepseek.com 的分享链接。")

    query_id = urllib.parse.parse_qs(parsed.query).get("share_id", [""])[0]
    if SHARE_ID_RE.fullmatch(query_id):
        return query_id

    path_match = re.fullmatch(r"/share/([A-Za-z0-9_-]{6,64})/?", parsed.path)
    if path_match:
        return path_match.group(1)
    raise ShareImportError("链接中没有找到有效的分享 ID。")


def fetch_share_content(share_id: str) -> dict:
    url = f"{API_URL}?share_id={urllib.parse.quote(share_id)}"
    request = urllib.request.Request(
        url,
        headers={
            "User-Agent": (
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                "AppleWebKit/537.36 (KHTML, like Gecko) "
                "Chrome/131.0.0.0 Safari/537.36"
            ),
            "Referer": f"https://{SHARE_HOST}/share/{share_id}",
            "Accept": "application/json, text/plain, */*",
            "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
            "Accept-Encoding": "identity",
            "Connection": "close",
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=TIMEOUT_SECONDS) as response:
            data = response.read(MAX_BYTES + 1)
    except urllib.error.HTTPError as error:
        if error.code == 404:
            raise ShareImportError("分享不存在或已过期。") from error
        if error.code == 429:
            raise ShareImportError("请求过于频繁或触发风控，请稍后重试。") from error
        raise ShareImportError(f"分享接口返回 HTTP {error.code}。") from error
    except urllib.error.URLError as error:
        raise ShareImportError(f"无法连接分享接口：{error.reason}") from error
    except TimeoutError as error:
        raise ShareImportError("请求分享接口超时。") from error

    if len(data) > MAX_BYTES:
        raise ShareImportError("分享内容过大，已停止导入。")
    if data[:2] == b"\x1f\x8b":
        try:
            data = gzip.decompress(data)
        except OSError as error:
            raise ShareImportError("分享内容解压失败。") from error
    try:
        return json.loads(data.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise ShareImportError("分享接口没有返回 JSON，可能被风控拦截或分享已过期。") from error


def extract_biz_data(payload: dict) -> dict:
    if not isinstance(payload, dict):
        raise ShareImportError("分享内容格式不正确。")
    if payload.get("code") not in (None, 0):
        raise ShareImportError(f"分享接口返回错误：{payload.get('msg') or payload.get('code')}")
    data = payload.get("data")
    if not isinstance(data, dict):
        data = payload
    if data.get("biz_code") not in (None, 0):
        raise ShareImportError(
            f"分享不存在或已被删除：{data.get('biz_msg') or data.get('biz_code')}"
        )
    biz = data.get("biz_data")
    return biz if isinstance(biz, dict) else data


def normalize_search_result(item):
    if not isinstance(item, dict):
        return None
    result = {
        "url": as_str(item.get("url")),
        "title": as_str(item.get("title")),
        "snippet": as_str(item.get("snippet")),
        "published_at": to_iso(item.get("published_at")),
        "site_name": nullable_str(item.get("site_name")),
    }
    if "site_icon" in item:
        result["site_icon"] = nullable_str(item.get("site_icon"))
    return result


def normalize_file(item, message_time):
    if not isinstance(item, dict):
        return None
    file_id = item.get("id", item.get("file_id"))
    if not isinstance(file_id, str) or not file_id:
        return None
    return {
        "id": file_id,
        "file_name": as_str(item.get("file_name")),
        "file_size": as_int(item.get("file_size"), 0),
        "token_usage": as_int(item.get("token_usage")),
        "inserted_at": to_iso(item.get("inserted_at"), message_time),
        "export_path": None,
        "is_image": item.get("is_image") is True,
        "width": as_int(item.get("width")),
        "height": as_int(item.get("height")),
    }


def normalize_fragment(item, message_time):
    if not isinstance(item, dict):
        return None
    kind = item.get("type")
    if not isinstance(kind, str):
        return None
    kind = kind.upper()

    if kind in ("REQUEST", "RESPONSE", "TEMPLATE_RESPONSE"):
        return {"type": kind, "content": as_str(item.get("content"))}

    if kind == "THINK":
        return {
            "type": kind,
            "content": as_str(item.get("content")),
            "elapsed_secs": item.get("elapsed_secs")
            if isinstance(item.get("elapsed_secs"), (int, float))
            and not isinstance(item.get("elapsed_secs"), bool)
            else None,
        }

    if kind in ("TIP", "CONTENT_RISK"):
        return {
            "type": kind,
            "content": as_str(item.get("content")),
            "style": status_of(item.get("style"), TIP_STYLES, "INFO"),
        }

    if kind == "PARTIAL_FILE_READ":
        ratio = item.get("ratio")
        if isinstance(ratio, (int, float)) and not isinstance(ratio, bool) and 0 <= ratio <= 100:
            return {"type": kind, "ratio": ratio}
        return None

    if kind == "TOOL_SEARCH":
        queries = []
        for query in item.get("queries") or []:
            if isinstance(query, str):
                queries.append(query)
            elif isinstance(query, dict) and isinstance(query.get("query"), str):
                queries.append(query["query"])
        results = [
            result
            for result in (normalize_search_result(entry) for entry in item.get("results") or [])
            if result is not None
        ]
        fragment = {"type": kind, "queries": queries, "results": results}
        if isinstance(item.get("status"), str) and item["status"] in SEARCH_STATUSES:
            fragment["status"] = item["status"]
        fragment.update(optional_int(item, "stage_id"))
        fragment.update(optional_int(item, "group_id"))
        return fragment

    if kind == "TOOL_OPEN":
        source = item.get("result") if isinstance(item.get("result"), dict) else item
        fragment = {
            "type": kind,
            "status": status_of(item.get("status"), SEARCH_STATUSES, "FINISHED"),
            "url": nullable_str(source.get("url")),
            "title": nullable_str(source.get("title")),
            "published_at": to_iso(source.get("published_at")),
        }
        for key in ("snippet", "site_name"):
            if key in source:
                fragment[key] = nullable_str(source.get(key))
        fragment.update(optional_int(item, "stage_id"))
        fragment.update(optional_int(item, "group_id"))
        return fragment

    if kind == "TOOL_FIND":
        fragment = {
            "type": kind,
            "status": status_of(item.get("status"), FIND_STATUSES, "FINISHED"),
        }
        if isinstance(item.get("pattern"), str):
            fragment["pattern"] = item["pattern"]
        fragment.update(optional_int(item, "stage_id"))
        fragment.update(optional_int(item, "group_id"))
        return fragment

    if kind == "READ_LINK":
        results = []
        for entry in item.get("results") or []:
            if not isinstance(entry, dict) or not isinstance(entry.get("signature"), str):
                continue
            result = {"signature": entry["signature"]}
            if isinstance(entry.get("url"), str):
                result["url"] = entry["url"]
            if isinstance(entry.get("title"), str) or entry.get("title") is None:
                result["title"] = entry.get("title")
            results.append(result)
        return {"type": kind, "results": results} if results else None

    if kind == "FILE":
        files = [
            file
            for file in (
                normalize_file(entry, message_time) for entry in item.get("files") or []
            )
            if file is not None
        ]
        return {"type": kind, "files": files} if files else None

    if kind == "TOOL_IMAGE_SEARCH":
        results = []
        for entry in item.get("results") or []:
            if not isinstance(entry, dict):
                continue
            results.append(
                {
                    "title": as_str(entry.get("title")),
                    "source_page_url": as_str(entry.get("source_page_url")),
                    "snippet": as_str(entry.get("snippet")),
                    "site_name": nullable_str(entry.get("site_name")),
                    "published_at": to_iso(entry.get("published_at")),
                }
            )
        fragment = {
            "type": kind,
            "status": status_of(item.get("status"), SEARCH_STATUSES, "FINISHED"),
            "results": results,
        }
        indexes = [as_int(value) for value in item.get("image_indexes") or []]
        indexes = [value for value in indexes if value is not None]
        if indexes:
            fragment["image_indexes"] = indexes
        fragment.update(optional_int(item, "stage_id"))
        fragment.update(optional_int(item, "group_id"))
        return fragment

    return None


def normalize_fragments(fragments, message_time):
    result = []
    for item in fragments or []:
        fragment = normalize_fragment(item, message_time)
        if fragment is not None:
            result.append(fragment)
    return result


def first_question_text(messages) -> str:
    for message in messages:
        if message["role"] != "USER":
            continue
        for fragment in message["fragments"]:
            if fragment["type"] == "REQUEST" and fragment["content"].strip():
                return fragment["content"]
    return ""


def conversation_title(messages) -> str:
    text = re.sub(r"\s+", " ", first_question_text(messages)).strip()
    if not text:
        return FALLBACK_TITLE
    return text[:120] + ("…" if len(text) > 120 else "")


def convert_share(share_id: str, payload: dict) -> dict:
    biz = extract_biz_data(payload)
    raw_messages = biz.get("messages")
    if not isinstance(raw_messages, list) or not raw_messages:
        raise ShareImportError("分享中没有可导入的对话内容。")

    prepared = []
    for raw in raw_messages:
        if not isinstance(raw, dict):
            continue
        role = raw.get("role")
        if not isinstance(role, str) or role.upper() not in ("USER", "ASSISTANT"):
            continue
        message_id = raw.get("message_id")
        if isinstance(message_id, bool) or not isinstance(message_id, int):
            continue
        inserted_at = to_iso(raw.get("inserted_at"), now_iso())
        prepared.append(
            {
                "id": message_id,
                "parent_id": raw.get("parent_id")
                if isinstance(raw.get("parent_id"), int)
                and not isinstance(raw.get("parent_id"), bool)
                else None,
                "role": role.upper(),
                "status": status_of(raw.get("status"), MESSAGE_STATUSES, "FINISHED"),
                "thinking_enabled": raw.get("thinking_enabled") is True,
                "search_enabled": raw.get("search_enabled") is True,
                "accumulated_token_usage": as_int(raw.get("accumulated_token_usage"), 0),
                "inserted_at": inserted_at,
                "fragments": normalize_fragments(raw.get("fragments"), inserted_at),
            }
        )

    prepared.sort(key=lambda message: message["id"])
    if not prepared:
        raise ShareImportError("分享中没有可导入的对话内容。")

    last_answer = -1
    for index, message in enumerate(prepared):
        if message["role"] == "ASSISTANT":
            last_answer = index
    if last_answer < 0:
        raise ShareImportError("分享中没有可导入的完整回答。")
    prepared = prepared[: last_answer + 1]

    seen = {}
    for message in prepared:
        if message["id"] in seen:
            raise ShareImportError("分享中的消息 ID 重复，无法导入。")
        parent_id = message["parent_id"]
        if parent_id is None:
            if message["role"] != "USER":
                raise ShareImportError("分享中的消息树结构不正确。")
        else:
            parent = seen.get(parent_id)
            if parent is None or parent_id >= message["id"]:
                raise ShareImportError("分享中的消息树结构不完整，无法导入。")
            if parent["role"] == message["role"]:
                raise ShareImportError("分享中的消息角色不连续，无法导入。")
        seen[message["id"]] = message

    session_id = f"share-{share_id}"
    times = [message["inserted_at"] for message in prepared]
    return {
        "id": session_id,
        "title": conversation_title(prepared),
        "pinned": False,
        "current_message_id": prepared[-1]["id"],
        "inserted_at": min(times),
        "updated_at": max(times),
        "messages": prepared,
    }


def build_index(session: dict) -> dict:
    return {
        "id": session["id"],
        "title": session["title"],
        "pinned": False,
        "message_count": len(session["messages"]),
        "inserted_at": session["inserted_at"],
        "updated_at": session["updated_at"],
    }


def json_bytes(value) -> bytes:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def write_zip(output: Path, session: dict) -> None:
    output.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr(
            "manifest.json", json_bytes({"export_format_version": EXPORT_FORMAT_VERSION})
        )
        archive.writestr(f"chat_sessions/{session['id']}.json", json_bytes(session))
        archive.writestr("chat_session_index.json", json_bytes([build_index(session)]))


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(
        description="把 DeepSeek 分享链接转换为 chat-demo 可导入的历史会话 ZIP。"
    )
    parser.add_argument("link", nargs="?", help="DeepSeek 分享链接或分享 ID")
    parser.add_argument("-o", "--output", help="输出 ZIP 路径")
    args = parser.parse_args(argv)

    link = args.link
    if not link:
        try:
            link = input("请输入 DeepSeek 分享链接: ").strip()
        except EOFError:
            link = ""

    try:
        share_id = parse_share_link(link)
        print(f"正在获取分享 {share_id} ...")
        payload = fetch_share_content(share_id)
        session = convert_share(share_id, payload)
        output = (
            Path(args.output)
            if args.output
            else Path.cwd() / f"deepseek_share-{share_id}.zip"
        )
        if output.is_dir():
            output = output / f"deepseek_share-{share_id}.zip"
        write_zip(output, session)
    except ShareImportError as error:
        print(f"错误：{error}", file=sys.stderr)
        return 1
    except OSError as error:
        print(f"错误：写入文件失败：{error}", file=sys.stderr)
        return 1

    print(f"标题：{session['title']}")
    print(f"消息数：{len(session['messages'])}")
    print(f"已生成：{output.resolve()}")
    print("请到 设置 → 数据管理 → 导入历史对话 选择该 ZIP。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
