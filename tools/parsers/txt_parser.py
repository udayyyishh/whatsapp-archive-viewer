"""Mode A parser: WhatsApp .txt and .zip exports (Android & iOS)."""

from __future__ import annotations

import re
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .schema import (
    MessageIdGenerator,
    build_document,
    build_media_object,
    build_message,
    clean_invisible_chars,
    resolve_sender,
)

# Android: "12/05/2023, 21:41 - Sender: body" or "12/05/23, 9:41 pm - body"
_ANDROID_LINE_RE = re.compile(
    r"^(\d{1,4}[./-]\d{1,2}[./-]\d{1,4}),\s+"
    r"(\d{1,2}:\d{2}(?::\d{2})?(?:\s*[ap]\.?m\.?)?)\s+-\s+(.*)$",
    re.IGNORECASE,
)

# iOS: "[12/05/23, 9:41:05 PM] Sender: body" or "[2023-05-12, 21:41:05] body"
_IOS_LINE_RE = re.compile(
    r"^\[(\d{1,4}[./-]\d{1,2}[./-]\d{1,4}),\s+"
    r"(\d{1,2}:\d{2}(?::\d{2})?(?:\s*[ap]\.?m\.?)?)\]\s+(.*)$",
    re.IGNORECASE,
)

# Media attachments in .txt exports
_ANDROID_ATTACHED_RE = re.compile(r"^(.+?)\s*\(file attached\)\s*$", re.IGNORECASE)
_IOS_ATTACHED_RE = re.compile(r"^<attached:\s*(.+?)>\s*$", re.IGNORECASE)

_OMITTED_MAP = {
    "<media omitted>": ("document", "[Media omitted]"),
    "image omitted": ("image", "[Image omitted]"),
    "video omitted": ("video", "[Video omitted]"),
    "audio omitted": ("audio", "[Audio omitted]"),
    "sticker omitted": ("sticker", "[Sticker omitted]"),
    "gif omitted": ("image", "[GIF omitted]"),
    "document omitted": ("document", "[Document omitted]"),
    "contact card omitted": ("document", "[Contact omitted]"),
}

_SYSTEM_PHRASES = (
    "end-to-end encrypted",
    "changed the subject",
    "changed this group",
    "changed the group",
    "changed their phone number",
    "security code changed",
    "created group",
    "joined using",
    "added ",
    "removed ",
    "left",
    "you were added",
    "messages to this chat",
    "disappearing messages",
)


def _detect_day_first(date_tokens: list[str], preference: str = "auto") -> bool:
    if preference == "dmy":
        return True
    if preference == "mdy":
        return False

    for token in date_tokens[:500]:
        parts = re.split(r"[./-]", token)
        if len(parts) != 3 or len(parts[0]) == 4:
            continue
        first, second = int(parts[0]), int(parts[1])
        if first > 12:
            return True
        if second > 12:
            return False
    return True


def _parse_timestamp_ms(date_str: str, time_str: str, day_first: bool, tz: timezone = timezone.utc) -> int:
    parts = [int(p) for p in re.split(r"[./-]", date_str)]
    if len(str(re.split(r"[./-]", date_str)[0])) == 4:
        year, month, day = parts[0], parts[1], parts[2]
    else:
        a, b, y = parts
        year = 2000 + y if y < 100 else y
        day, month = (a, b) if day_first else (b, a)

    norm_time = clean_invisible_chars(time_str).replace("\u202f", " ").replace("\u00a0", " ").strip().lower()
    norm_time = norm_time.replace(".", "")
    ampm = None
    if norm_time.endswith("am") or norm_time.endswith("pm"):
        ampm = norm_time[-2:]
        norm_time = norm_time[:-2].strip()

    t_parts = [int(x) for x in norm_time.split(":")]
    hour = t_parts[0]
    minute = t_parts[1]
    second = t_parts[2] if len(t_parts) > 2 else 0

    if ampm == "pm" and hour < 12:
        hour += 12
    elif ampm == "am" and hour == 12:
        hour = 0

    dt = datetime(year, month, day, hour, minute, second, tzinfo=tz)
    return int(dt.timestamp() * 1000)


def _split_sender_and_body(rest: str) -> tuple[str | None, str]:
    """Separate 'Sender: Body' from system notices that may contain colons."""
    colon_idx = rest.find(": ")
    if colon_idx == -1:
        if rest.endswith(":"):
            candidate = rest[:-1].strip()
            if candidate and not any(p in candidate.lower() for p in _SYSTEM_PHRASES):
                return candidate, ""
        return None, rest

    candidate = rest[:colon_idx].strip()
    lower_cand = candidate.lower()
    if not candidate or len(candidate) > 64 or any(p in lower_cand for p in _SYSTEM_PHRASES):
        return None, rest
    return candidate, rest[colon_idx + 2 :]


def _interpret_body(
    raw_body: str,
    sender: str | None,
    media_prefix: str = "media",
) -> tuple[str, str, dict[str, str] | None]:
    """Extract normalized message type, caption/text, and media metadata."""
    lines = raw_body.splitlines()
    if not lines:
        return ("system" if sender is None else "text", "", None)

    first_clean = clean_invisible_chars(lines[0]).strip()
    lower_first = first_clean.lower()

    if sender is None:
        return ("system", clean_invisible_chars(raw_body).strip(), None)

    if lower_first in _OMITTED_MAP:
        omitted_type, label = _OMITTED_MAP[lower_first]
        extra = "\n".join(lines[1:]).strip()
        text = f"{label}\n{extra}".strip() if extra else label
        return (omitted_type, text, None)

    for pattern in (_ANDROID_ATTACHED_RE, _IOS_ATTACHED_RE):
        match = pattern.match(first_clean)
        if match:
            filename = clean_invisible_chars(match.group(1)).strip()
            rel_path = f"{media_prefix.rstrip('/')}/{Path(filename).name}"
            msg_type, media = build_media_object(filename, relative_path=rel_path)
            caption = "\n".join(lines[1:]).strip()
            return (msg_type, caption, media)

    # Handle inline "<attached: ...>" on a trailing line
    for idx, line in enumerate(lines):
        cleaned_line = clean_invisible_chars(line).strip()
        for pattern in (_ANDROID_ATTACHED_RE, _IOS_ATTACHED_RE):
            match = pattern.match(cleaned_line)
            if match:
                filename = clean_invisible_chars(match.group(1)).strip()
                rel_path = f"{media_prefix.rstrip('/')}/{Path(filename).name}"
                msg_type, media = build_media_object(filename, relative_path=rel_path)
                remaining = [l for j, l in enumerate(lines) if j != idx]
                return (msg_type, "\n".join(remaining).strip(), media)

    return ("text", clean_invisible_chars(raw_body).strip(), None)


def parse_txt_content(
    content: str,
    chat_title: str = "Chat Archive",
    aliases: dict[str, str] | None = None,
    date_format: str = "auto",
    media_prefix: str = "media",
) -> dict[str, Any]:
    """Parse raw WhatsApp .txt export content into the normalized chat document."""
    raw_lines = content.replace("\r\n", "\n").replace("\r", "\n").split("\n")

    matched_entries: list[tuple[str, str, str]] = []
    date_tokens: list[str] = []

    for raw_line in raw_lines:
        line = clean_invisible_chars(raw_line).replace("\u202f", " ").replace("\u00a0", " ")
        stripped = line.lstrip()
        match = _IOS_LINE_RE.match(stripped) or _ANDROID_LINE_RE.match(stripped)
        if match:
            date_tok, time_tok, rest = match.groups()
            date_tokens.append(date_tok)
            matched_entries.append((date_tok, time_tok, rest))
        elif matched_entries:
            prev_date, prev_time, prev_rest = matched_entries[-1]
            matched_entries[-1] = (prev_date, prev_time, f"{prev_rest}\n{raw_line}")

    day_first = _detect_day_first(date_tokens, preference=date_format)
    id_gen = MessageIdGenerator()
    messages: list[dict[str, Any]] = []

    for date_tok, time_tok, rest in matched_entries:
        ts_ms = _parse_timestamp_ms(date_tok, time_tok, day_first=day_first)
        raw_sender, raw_body = _split_sender_and_body(rest)
        sender = resolve_sender(raw_sender, aliases) if raw_sender is not None else None
        msg_type, text, media = _interpret_body(raw_body, sender, media_prefix=media_prefix)
        msg_id = id_gen.next_id(ts_ms, sender, msg_type, text, media)
        messages.append(
            build_message(
                msg_id=msg_id,
                timestamp_ms=ts_ms,
                sender=sender,
                msg_type=msg_type,
                text=text,
                media=media,
                source="txt",
            )
        )

    return build_document(chat_title=chat_title, messages=messages)


def parse_txt_or_zip(
    input_path: Path,
    chat_title: str | None = None,
    aliases: dict[str, str] | None = None,
    date_format: str = "auto",
    media_out_dir: Path | None = None,
) -> dict[str, Any]:
    """Parse a WhatsApp .txt file or .zip archive (optionally extracting attached media)."""
    if not input_path.exists():
        raise FileNotFoundError(f"Input file not found: {input_path}")

    if input_path.suffix.lower() == ".zip":
        with zipfile.ZipFile(input_path, "r") as zf:
            txt_members = [
                info
                for info in zf.infolist()
                if not info.is_dir() and info.filename.lower().endswith(".txt")
            ]
            if not txt_members:
                raise ValueError(f"No .txt chat export found inside ZIP archive: {input_path}")

            # Prefer _chat.txt (iOS) or WhatsApp Chat*.txt (Android)
            txt_members.sort(
                key=lambda info: (
                    0 if Path(info.filename).name.lower() == "_chat.txt" else 1,
                    len(info.filename),
                )
            )
            chosen_txt = txt_members[0]
            content = zf.read(chosen_txt).decode("utf-8-sig", errors="replace")
            resolved_title = chat_title or input_path.stem.replace("WhatsApp Chat with ", "").strip() or "Chat Archive"
            doc = parse_txt_content(content, chat_title=resolved_title, aliases=aliases, date_format=date_format)

            if media_out_dir is not None:
                media_out_dir.mkdir(parents=True, exist_ok=True)
                target_root = media_out_dir.resolve()
                for info in zf.infolist():
                    if info.is_dir() or info.filename == chosen_txt.filename:
                        continue
                    safe_name = Path(info.filename).name
                    if not safe_name:
                        continue
                    dest = (target_root / safe_name).resolve()
                    if dest.parent != target_root:
                        continue
                    with zf.open(info, "r") as src, open(dest, "wb") as dst:
                        dst.write(src.read())
            return doc

    content = input_path.read_text(encoding="utf-8-sig", errors="replace")
    resolved_title = chat_title or input_path.stem.replace("WhatsApp Chat with ", "").strip() or "Chat Archive"
    return parse_txt_content(content, chat_title=resolved_title, aliases=aliases, date_format=date_format)
