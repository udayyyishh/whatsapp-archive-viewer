"""Canonical chat schema, sender alias mapping, and deterministic ID utilities."""

from __future__ import annotations

import hashlib
import json
import mimetypes
import os
import re
import tempfile
import unicodedata
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

SCHEMA_VERSION = 1

# Invisible directional/formatting characters frequently emitted by WhatsApp exports.
_INVISIBLE_CHARS_RE = re.compile(r"[\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]")
_WHITESPACE_RE = re.compile(r"\s+")

_EXT_TO_TYPE_MIME: dict[str, tuple[str, str]] = {
    ".jpg": ("image", "image/jpeg"),
    ".jpeg": ("image", "image/jpeg"),
    ".png": ("image", "image/png"),
    ".gif": ("image", "image/gif"),
    ".webp": ("image", "image/webp"),
    ".bmp": ("image", "image/bmp"),
    ".heic": ("image", "image/heic"),
    ".svg": ("image", "image/svg+xml"),
    ".mp4": ("video", "video/mp4"),
    ".mov": ("video", "video/quicktime"),
    ".3gp": ("video", "video/3gpp"),
    ".mkv": ("video", "video/x-matroska"),
    ".webm": ("video", "video/webm"),
    ".avi": ("video", "video/x-msvideo"),
    ".opus": ("audio", "audio/ogg; codecs=opus"),
    ".ogg": ("audio", "audio/ogg"),
    ".mp3": ("audio", "audio/mpeg"),
    ".m4a": ("audio", "audio/mp4"),
    ".aac": ("audio", "audio/aac"),
    ".wav": ("audio", "audio/wav"),
    ".amr": ("audio", "audio/amr"),
    ".pdf": ("document", "application/pdf"),
    ".doc": ("document", "application/msword"),
    ".docx": ("document", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
    ".xls": ("document", "application/vnd.ms-excel"),
    ".xlsx": ("document", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
    ".ppt": ("document", "application/vnd.ms-powerpoint"),
    ".pptx": ("document", "application/vnd.openxmlformats-officedocument.presentationml.presentation"),
    ".txt": ("document", "text/plain"),
    ".csv": ("document", "text/csv"),
    ".vcf": ("document", "text/vcard"),
    ".zip": ("document", "application/zip"),
}


def clean_invisible_chars(value: str) -> str:
    """Remove WhatsApp directional marks and BOM, preserving normal whitespace."""
    return _INVISIBLE_CHARS_RE.sub("", value)


def parse_alias_args(alias_items: list[str] | None) -> dict[str, str]:
    """Parse 'Saved Name=Canonical Name' pairs into a casefolded lookup table."""
    aliases: dict[str, str] = {}
    if not alias_items:
        return aliases
    for item in alias_items:
        if "=" not in item:
            raise ValueError(f"Invalid alias '{item}'. Expected format: 'Saved Name=Canonical Name'")
        raw_key, raw_val = item.split("=", 1)
        key = _WHITESPACE_RE.sub(" ", clean_invisible_chars(raw_key)).strip()
        val = _WHITESPACE_RE.sub(" ", clean_invisible_chars(raw_val)).strip()
        if not key or not val:
            raise ValueError(f"Invalid alias '{item}'. Both sides of '=' must be non-empty.")
        aliases[unicodedata.normalize("NFC", key).casefold()] = unicodedata.normalize("NFC", val)
    return aliases


def resolve_sender(raw_sender: str | None, aliases: dict[str, str] | None = None) -> str | None:
    """Normalize a sender name and apply optional alias mapping."""
    if raw_sender is None:
        return None
    cleaned = _WHITESPACE_RE.sub(" ", clean_invisible_chars(raw_sender)).strip()
    if not cleaned:
        return None
    normalized = unicodedata.normalize("NFC", cleaned)
    if aliases:
        mapped = aliases.get(normalized.casefold())
        if mapped:
            return mapped
    return normalized


def minute_bucket(timestamp_ms: int) -> int:
    """Return integer epoch minute so ms-level SQLite and minute-level TXT match."""
    return int(timestamp_ms) // 60000


def normalize_text_for_id(text: str | None) -> str:
    """Canonicalize message text for cross-platform SHA-256 ID stability."""
    if not text:
        return ""
    cleaned = clean_invisible_chars(text)
    cleaned = cleaned.replace("\r\n", "\n").replace("\r", "\n")
    cleaned = cleaned.replace("\u202f", " ").replace("\u00a0", " ")
    return unicodedata.normalize("NFC", cleaned).strip()


def canonical_id_key(
    timestamp_ms: int,
    sender: str | None,
    msg_type: str,
    text: str,
    media: dict[str, Any] | None = None,
) -> tuple[int, str, str]:
    """Return the canonical tuple (minute_bucket, sender_key, body_key) for hashing."""
    m_bucket = minute_bucket(timestamp_ms)
    sender_key = (sender or "__system__").casefold()
    norm_text = normalize_text_for_id(text)

    if media and media.get("filename"):
        filename = Path(str(media["filename"])).name.casefold()
        body_key = f"media:{filename}|{norm_text}" if norm_text else f"media:{filename}"
    else:
        body_key = f"{msg_type}:{norm_text}" if msg_type == "system" else f"text:{norm_text}"

    return (m_bucket, sender_key, body_key)


def compute_message_id(
    timestamp_ms: int,
    sender: str | None,
    msg_type: str,
    text: str,
    media: dict[str, Any] | None = None,
    per_minute_seq: int = 0,
) -> str:
    """Compute a deterministic 16-char SHA-256 hex ID for deduplication."""
    m_bucket, sender_key, body_key = canonical_id_key(
        timestamp_ms=timestamp_ms,
        sender=sender,
        msg_type=msg_type,
        text=text,
        media=media,
    )
    payload = f"{m_bucket}|{sender_key}|{body_key}|{per_minute_seq}"
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:16]


class MessageIdGenerator:
    """Tracks per-minute duplicate payload occurrences to assign stable IDs."""

    def __init__(self) -> None:
        self._counts: Counter[tuple[int, str, str]] = Counter()

    def next_id(
        self,
        timestamp_ms: int,
        sender: str | None,
        msg_type: str,
        text: str,
        media: dict[str, Any] | None = None,
    ) -> str:
        key = canonical_id_key(
            timestamp_ms=timestamp_ms,
            sender=sender,
            msg_type=msg_type,
            text=text,
            media=media,
        )
        seq = self._counts[key]
        self._counts[key] = seq + 1
        payload = f"{key[0]}|{key[1]}|{key[2]}|{seq}"
        return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:16]


def guess_media_type(filename: str | None, mime_hint: str | None = None) -> tuple[str, str]:
    """Infer normalized message type ('image'|'video'|'audio'|'sticker'|'document') and MIME."""
    name = Path(filename).name if filename else ""
    lower_name = name.lower()
    ext = Path(lower_name).suffix

    if lower_name.startswith("stk-") and ext == ".webp":
        return ("sticker", "image/webp")

    if ext in _EXT_TO_TYPE_MIME:
        msg_type, mime = _EXT_TO_TYPE_MIME[ext]
        return (msg_type, mime_hint or mime)

    guessed_mime, _ = mimetypes.guess_type(name)
    mime = mime_hint or guessed_mime or "application/octet-stream"
    if mime.startswith("image/"):
        return ("sticker" if ext == ".webp" and "sticker" in lower_name else "image", mime)
    if mime.startswith("video/"):
        return ("video", mime)
    if mime.startswith("audio/"):
        return ("audio", mime)
    return ("document", mime)


def build_media_object(
    filename: str,
    relative_path: str | None = None,
    mime_type: str | None = None,
) -> tuple[str, dict[str, str]]:
    """Build normalized media metadata dict and return (inferred_msg_type, media_dict)."""
    clean_name = Path(filename).name
    inferred_type, resolved_mime = guess_media_type(clean_name, mime_hint=mime_type)
    rel_path = (relative_path or f"media/{clean_name}").replace("\\", "/")
    return inferred_type, {
        "filename": clean_name,
        "mimeType": resolved_mime,
        "relativePath": rel_path,
    }


def build_message(
    msg_id: str,
    timestamp_ms: int,
    sender: str | None,
    msg_type: str,
    text: str,
    reply_to: dict[str, Any] | None = None,
    reactions: list[dict[str, str]] | None = None,
    media: dict[str, str] | None = None,
    source: str = "txt",
) -> dict[str, Any]:
    """Create a normalized message record matching the PWA JSON schema."""
    return {
        "id": msg_id,
        "timestamp": int(timestamp_ms),
        "sender": sender,
        "type": msg_type,
        "text": text,
        "replyTo": reply_to,
        "reactions": reactions or [],
        "media": media,
        "source": source,
    }


def extract_participants(messages: list[dict[str, Any]]) -> list[str]:
    """Return sorted unique non-null sender names in deterministic order."""
    seen: dict[str, str] = {}
    for msg in messages:
        sender = msg.get("sender")
        if sender and sender.casefold() not in seen:
            seen[sender.casefold()] = sender
    return list(seen.values())


def build_document(
    chat_title: str,
    messages: list[dict[str, Any]],
    participants: list[str] | None = None,
    exported_at: str | None = None,
) -> dict[str, Any]:
    """Wrap normalized messages into the top-level chat_data.json envelope."""
    sorted_msgs = sorted(messages, key=lambda m: (m["timestamp"], m["id"]))
    resolved_participants = participants if participants is not None else extract_participants(sorted_msgs)
    return {
        "version": SCHEMA_VERSION,
        "chatTitle": chat_title,
        "participants": resolved_participants,
        "exportedAt": exported_at or datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "messages": sorted_msgs,
    }


def apply_aliases_to_messages(
    messages: list[dict[str, Any]],
    aliases: dict[str, str] | None = None,
) -> list[dict[str, Any]]:
    """Re-map sender names (and reply/reaction senders) and recompute deterministic IDs."""
    ordered = sorted(messages, key=lambda m: m["timestamp"])
    id_gen = MessageIdGenerator()
    old_to_new_id: dict[str, str] = {}
    updated: list[dict[str, Any]] = []

    for msg in ordered:
        sender = resolve_sender(msg.get("sender"), aliases)
        new_id = id_gen.next_id(
            timestamp_ms=msg["timestamp"],
            sender=sender,
            msg_type=msg["type"],
            text=msg.get("text", ""),
            media=msg.get("media"),
        )
        old_to_new_id[msg["id"]] = new_id

        reply_to = msg.get("replyTo")
        if reply_to:
            reply_to = {
                "id": old_to_new_id.get(reply_to.get("id", ""), reply_to.get("id")),
                "sender": resolve_sender(reply_to.get("sender"), aliases),
                "snippet": reply_to.get("snippet", ""),
            }

        reactions = [
            {
                "emoji": r["emoji"],
                "sender": resolve_sender(r.get("sender"), aliases) or "",
            }
            for r in msg.get("reactions", [])
        ]

        updated.append(
            build_message(
                msg_id=new_id,
                timestamp_ms=msg["timestamp"],
                sender=sender,
                msg_type=msg["type"],
                text=msg.get("text", ""),
                reply_to=reply_to,
                reactions=reactions,
                media=msg.get("media"),
                source=msg.get("source", "txt"),
            )
        )

    return updated


def merge_documents(
    base_doc: dict[str, Any],
    incoming_doc: dict[str, Any],
    aliases: dict[str, str] | None = None,
) -> tuple[dict[str, Any], dict[str, int]]:
    """Merge incoming_doc into base_doc, deduplicating by deterministic message ID."""
    base_messages = base_doc.get("messages", [])
    incoming_messages = incoming_doc.get("messages", [])

    if aliases:
        base_messages = apply_aliases_to_messages(base_messages, aliases)
        incoming_messages = apply_aliases_to_messages(incoming_messages, aliases)

    by_id: dict[str, dict[str, Any]] = {}
    for msg in base_messages:
        by_id[msg["id"]] = msg

    added = 0
    skipped = 0
    for msg in incoming_messages:
        mid = msg["id"]
        if mid in by_id:
            skipped += 1
            # Preserve richer metadata (e.g., reactions/replyTo) if SQLite record exists alongside TXT
            existing = by_id[mid]
            if not existing.get("reactions") and msg.get("reactions"):
                existing["reactions"] = msg["reactions"]
            if not existing.get("replyTo") and msg.get("replyTo"):
                existing["replyTo"] = msg["replyTo"]
            continue
        by_id[mid] = msg
        added += 1

    merged_messages = sorted(by_id.values(), key=lambda m: (m["timestamp"], m["id"]))
    title = base_doc.get("chatTitle") or incoming_doc.get("chatTitle") or "Chat Archive"
    merged_doc = build_document(chat_title=title, messages=merged_messages)
    stats = {
        "existing": len(base_messages),
        "incoming": len(incoming_messages),
        "added": added,
        "skipped": skipped,
        "total": len(merged_messages),
    }
    return merged_doc, stats


def write_document_atomic(output_path: Path, document: dict[str, Any], pretty: bool = False) -> None:
    """Atomically write JSON document to disk using a temporary file in the same directory."""
    output_path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".tmp_chat_", suffix=".json", dir=str(output_path.parent))
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
            if pretty:
                json.dump(document, handle, ensure_ascii=False, indent=2)
            else:
                json.dump(document, handle, ensure_ascii=False, separators=(",", ":"))
        os.replace(tmp_path, output_path)
    except BaseException:
        if tmp_path.exists():
            tmp_path.unlink(missing_ok=True)
        raise
