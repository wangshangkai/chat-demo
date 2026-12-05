#!/usr/bin/env python3
"""从 DeepSeek 历史导出 ZIP 中按时间挑选前 N 个会话，生成新的 ZIP。"""

from __future__ import annotations

import argparse
import json
import shutil
import sys
import unicodedata
import zipfile
from datetime import datetime
from pathlib import Path

MANIFEST = "manifest.json"
INDEX = "chat_session_index.json"
SESSIONS_DIR = "chat_sessions/"
PAGE_SIZE = 20
TITLE_COLUMNS = 72


class ExportToolError(Exception):
    pass


def clip(text: str, columns: int = TITLE_COLUMNS) -> str:
    width = 0
    result = []
    for char in text:
        char_width = 2 if unicodedata.east_asian_width(char) in ("W", "F") else 1
        if width + char_width > columns:
            return "".join(result) + "…"
        result.append(char)
        width += char_width
    return "".join(result)


def parse_time(value) -> float:
    if not isinstance(value, str):
        return float("-inf")
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return float("-inf")


def display_time(value) -> str:
    stamp = parse_time(value)
    if stamp == float("-inf"):
        return ""
    return datetime.fromtimestamp(stamp).strftime("%Y-%m-%d %H:%M")


def session_id_of(entry: dict) -> str:
    session_id = entry.get("id")
    if not isinstance(session_id, str) or not session_id:
        raise ExportToolError("会话索引中存在无效的会话 ID。")
    if "/" in session_id or "\\" in session_id or session_id in (".", ".."):
        raise ExportToolError(f"会话 ID 包含非法字符：{session_id}")
    return session_id


def load_index(archive: zipfile.ZipFile) -> list[dict]:
    try:
        data = json.loads(archive.read(INDEX).decode("utf-8"))
    except KeyError as error:
        raise ExportToolError(f"ZIP 中缺少 {INDEX}。") from error
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise ExportToolError(f"{INDEX} 不是有效的 JSON。") from error
    if not isinstance(data, list) or not data:
        raise ExportToolError(f"{INDEX} 中没有会话。")
    for entry in data:
        if not isinstance(entry, dict):
            raise ExportToolError(f"{INDEX} 中存在无效条目。")
        session_id_of(entry)
    return data


def sort_entries(entries: list[dict], field: str, order: str) -> list[dict]:
    key = "updated_at" if field == "updated" else "inserted_at"
    return sorted(
        entries,
        key=lambda entry: parse_time(entry.get(key)),
        reverse=order == "desc",
    )


def show_page(entries: list[dict], start: int, end: int) -> None:
    for position, entry in enumerate(entries[start:end], start=start + 1):
        title = entry.get("title")
        if not isinstance(title, str) or not title.strip():
            title = "(无标题)"
        date = display_time(entry.get("updated_at"))
        print(f"[{position:>3}] {date}  {clip(title.strip())}")


def choose_count(entries: list[dict]) -> int | None:
    total = len(entries)
    shown = 0
    while True:
        if shown == 0 or (shown < total and shown < len(entries)):
            end = min(shown + PAGE_SIZE, total)
            show_page(entries, shown, end)
            shown = end
        if shown >= total:
            prompt = f"\n已显示全部 {total} 个会话。\n请输入要导出的数量，直接回车导出全部："
        else:
            next_end = min(shown + PAGE_SIZE, total)
            prompt = (
                f"\n已显示 1-{shown} / 共 {total} 个会话\n"
                f"继续显示第 {shown + 1}-{next_end} 个？输入 y 继续；\n"
                "也可以直接输入数字，导出前 N 个；直接回车结束："
            )
        try:
            raw = input(prompt).strip()
        except EOFError:
            return None
        if raw.lower() in ("q", "quit", "exit"):
            return None
        if raw == "":
            return total if shown >= total else None
        if raw.lower() in ("y", "yes"):
            if shown >= total:
                print("已经显示全部会话。")
            continue
        if raw.lower() in ("a", "all"):
            return total
        if raw.isdigit():
            count = int(raw)
            if count <= 0:
                print("请输入大于 0 的数字。")
                continue
            if count > total:
                print(f"输入数量超过会话总数 {total}，将导出全部会话。")
                return total
            return count
        print("输入无效，请输入 y、数字或 q。")


def copy_entry(
    source: zipfile.ZipFile,
    target: zipfile.ZipFile,
    info: zipfile.ZipInfo,
) -> None:
    out_info = zipfile.ZipInfo(info.filename, date_time=info.date_time)
    out_info.compress_type = info.compress_type
    out_info.external_attr = info.external_attr
    with source.open(info) as src, target.open(out_info, "w") as dst:
        shutil.copyfileobj(src, dst, 1024 * 1024)


def build_archive(source_path: Path, output_path: Path, entries: list[dict], count: int) -> None:
    selected = entries[:count]
    selected_ids = [session_id_of(entry) for entry in selected]
    selected_set = set(selected_ids)

    with zipfile.ZipFile(source_path, "r") as source:
        try:
            manifest = source.read(MANIFEST)
        except KeyError as error:
            raise ExportToolError(f"ZIP 中缺少 {MANIFEST}。") from error

        session_files: dict[str, bytes] = {}
        for session_id in selected_ids:
            path = f"{SESSIONS_DIR}{session_id}.json"
            try:
                session_files[session_id] = source.read(path)
            except KeyError as error:
                raise ExportToolError(f"ZIP 中缺少会话文件：{path}") from error

        image_infos = []
        for info in source.infolist():
            if info.is_dir():
                continue
            for session_id in selected_set:
                if info.filename.startswith(f"{SESSIONS_DIR}{session_id}_files/"):
                    image_infos.append(info)
                    break

        output_path.parent.mkdir(parents=True, exist_ok=True)
        with zipfile.ZipFile(output_path, "w") as target:
            target.writestr(MANIFEST, manifest, compress_type=zipfile.ZIP_DEFLATED)
            for session_id in selected_ids:
                target.writestr(
                    f"{SESSIONS_DIR}{session_id}.json",
                    session_files[session_id],
                    compress_type=zipfile.ZIP_DEFLATED,
                )
            index_data = json.dumps(selected, ensure_ascii=False, separators=(",", ":")).encode(
                "utf-8"
            )
            target.writestr(INDEX, index_data, compress_type=zipfile.ZIP_DEFLATED)
            for info in image_infos:
                copy_entry(source, target, info)


def default_output(input_path: Path, count: int) -> Path:
    return input_path.with_name(f"{input_path.stem}-first{count}.zip")


def confirm_overwrite(output_path: Path, force: bool) -> bool:
    if not output_path.exists() or force:
        return True
    if not sys.stdin.isatty():
        raise ExportToolError("输出文件已存在，使用 --force 覆盖。")
    answer = input(f"输出文件已存在：{output_path}\n覆盖？[y/N] ").strip().lower()
    return answer in ("y", "yes")


def run(args) -> int:
    input_value = args.path
    if not input_value:
        try:
            input_value = input("请输入 DeepSeek 导出的 ZIP 路径: ").strip()
        except EOFError:
            input_value = ""
    if not input_value:
        raise ExportToolError("未输入 ZIP 路径。")

    input_path = Path(input_value).expanduser()
    if not input_path.is_file():
        raise ExportToolError(f"文件不存在：{input_path}")
    if input_path.suffix.lower() != ".zip":
        raise ExportToolError("请输入 .zip 文件。")

    with zipfile.ZipFile(input_path, "r") as archive:
        entries = sort_entries(load_index(archive), args.sort, args.order)

    total = len(entries)
    if args.count is not None:
        if args.count <= 0:
            raise ExportToolError("数量必须大于 0。")
        count = min(args.count, total)
        if args.count > total:
            print(f"输入数量超过会话总数 {total}，将导出全部会话。")
    else:
        count = choose_count(entries)
        if count is None:
            print("已取消，没有生成文件。")
            return 0

    output_path = (
        Path(args.output).expanduser() if args.output else default_output(input_path, count)
    )
    if output_path.resolve() == input_path.resolve():
        raise ExportToolError("输出文件不能与输入文件相同。")
    if not confirm_overwrite(output_path, args.force):
        print("已取消，没有覆盖文件。")
        return 0

    build_archive(input_path, output_path, entries, count)
    print(f"\n已导出 {count} 个会话。")
    print(f"输出文件：{output_path.resolve()}")
    print("可直接通过 设置 → 数据管理 → 导入历史对话 导入。")
    return 0


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(
        description="从 DeepSeek 历史导出 ZIP 中按时间挑选前 N 个会话。"
    )
    parser.add_argument("path", nargs="?", help="DeepSeek 导出的 ZIP 文件")
    parser.add_argument("count", nargs="?", type=int, help="导出前 N 个会话")
    parser.add_argument("-o", "--output", help="输出 ZIP 路径")
    parser.add_argument(
        "--sort",
        choices=("updated", "created"),
        default="updated",
        help="排序字段，默认 updated",
    )
    parser.add_argument(
        "--order",
        choices=("desc", "asc"),
        default="desc",
        help="排序方向，默认 desc",
    )
    parser.add_argument("--force", action="store_true", help="输出文件存在时直接覆盖")
    args = parser.parse_args(argv)

    try:
        return run(args)
    except ExportToolError as error:
        print(f"错误：{error}", file=sys.stderr)
        return 1
    except zipfile.BadZipFile as error:
        print("错误：文件不是有效的 ZIP。", file=sys.stderr)
        return 1
    except OSError as error:
        print(f"错误：读写文件失败：{error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
