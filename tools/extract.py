"""Unified CLI for extracting, normalizing, and merging WhatsApp chat exports."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from parsers.schema import (
    merge_documents,
    parse_alias_args,
    write_document_atomic,
)
from parsers.sqlite_parser import list_sqlite_chats, parse_sqlite_db
from parsers.txt_parser import parse_txt_or_zip


def _build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Extract and normalize WhatsApp chats (.txt, .zip, or decrypted msgstore.db) into JSON."
    )
    parser.add_argument(
        "--input",
        "-i",
        type=Path,
        required=True,
        help="Path to WhatsApp .txt, .zip, or decrypted msgstore.db",
    )
    parser.add_argument(
        "--out",
        "-o",
        type=Path,
        default=Path("output/chat_data.json"),
        help="Destination normalized JSON path (default: output/chat_data.json)",
    )
    parser.add_argument(
        "--merge",
        "--append",
        dest="merge",
        action="store_true",
        help="Merge newly parsed messages into an existing --out (or --base) JSON without duplicates",
    )
    parser.add_argument(
        "--base",
        type=Path,
        default=None,
        help="Optional existing chat_data.json to merge into (defaults to --out when --merge is set)",
    )
    parser.add_argument(
        "--alias",
        action="append",
        default=[],
        metavar="SAVED=CANONICAL",
        help="Map a saved sender name to a canonical name (repeatable, e.g. --alias 'Alexander=Alex')",
    )
    parser.add_argument("--title", type=str, default=None, help="Override chatTitle in output JSON")
    parser.add_argument("--pretty", action="store_true", help="Pretty-print JSON output")

    # Mode A (.txt / .zip) options
    parser.add_argument(
        "--date-format",
        choices=("auto", "dmy", "mdy"),
        default="auto",
        help="Date order for numeric .txt timestamps (default: auto)",
    )
    parser.add_argument(
        "--extract-media",
        type=Path,
        default=None,
        help="Directory to extract media files into when reading a .zip export",
    )

    # Mode B (msgstore.db) options
    parser.add_argument("--jid", type=str, default=None, help="Target chat JID in msgstore.db")
    parser.add_argument("--contact", type=str, default=None, help="Target contact name or phone fragment in msgstore.db")
    parser.add_argument("--my-name", type=str, default="Me", help="Canonical sender name for from_me=1 in msgstore.db")
    parser.add_argument("--wa-db", type=Path, default=None, help="Optional wa.db path for contact name resolution")
    parser.add_argument(
        "--list-chats",
        action="store_true",
        help="List available chats in msgstore.db and exit",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = _build_arg_parser()
    args = parser.parse_args(argv)

    aliases = parse_alias_args(args.alias)
    suffix = args.input.suffix.lower()

    if args.list_chats:
        if suffix not in (".db", ".sqlite", ".sqlite3"):
            parser.error("--list-chats is only supported for SQLite databases (.db)")
        chats = list_sqlite_chats(args.input, wa_db_path=args.wa_db)
        for chat in chats[:50]:
            print(f"{chat['message_count']:>7} msgs | {chat['jid']} | {chat['name']}")
        return 0

    if suffix in (".db", ".sqlite", ".sqlite3"):
        incoming_doc = parse_sqlite_db(
            db_path=args.input,
            jid=args.jid,
            contact=args.contact,
            my_name=args.my_name,
            wa_db_path=args.wa_db,
            aliases=aliases,
        )
    elif suffix in (".txt", ".zip"):
        incoming_doc = parse_txt_or_zip(
            input_path=args.input,
            chat_title=args.title,
            aliases=aliases,
            date_format=args.date_format,
            media_out_dir=args.extract_media,
        )
    else:
        parser.error(f"Unsupported input extension '{args.input.suffix}'. Expected .txt, .zip, or .db")
        return 2

    if args.title:
        incoming_doc["chatTitle"] = args.title

    base_path = args.base or args.out
    if args.merge and base_path.exists():
        base_doc = json.loads(base_path.read_text(encoding="utf-8"))
        final_doc, stats = merge_documents(base_doc, incoming_doc, aliases=aliases)
        write_document_atomic(args.out, final_doc, pretty=args.pretty)
        print(
            f"Merged into {args.out}: +{stats['added']} added, "
            f"{stats['skipped']} duplicates skipped, {stats['total']} total messages."
        )
    else:
        write_document_atomic(args.out, incoming_doc, pretty=args.pretty)
        print(f"Extracted {len(incoming_doc['messages'])} messages -> {args.out}")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
