"""Mode B parser: Decrypted Android msgstore.db (+ optional wa.db) extractor."""

from __future__ import annotations

import sqlite3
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

# WhatsApp Android message_type integers -> normalized message types.
_SQLITE_TYPE_MAP: dict[int, str] = {
    0: "text",
    1: "image",
    2: "audio",
    3: "video",
    4: "document",
    5: "text",  # location
    7: "system",
    8: "system",  # call log
    9: "document",
    10: "system",  # missed call
    11: "system",  # waiting for message
    13: "image",   # gif
    15: "system",  # deleted/revoked
    16: "text",    # live location
    20: "sticker",
    42: "image",   # view-once image
    43: "video",   # view-once video
    82: "audio",   # view-once audio
}


def _table_columns(conn: sqlite3.Connection, table: str) -> set[str]:
    rows = conn.execute(f"PRAGMA table_info({table})").fetchall()
    return {row[1] for row in rows}


def _table_exists(conn: sqlite3.Connection, table: str) -> bool:
    row = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",
        (table,),
    ).fetchone()
    return row is not None


def _load_wa_contacts(wa_db_path: Path | None) -> dict[str, str]:
    """Load JID -> display_name lookup from optional wa.db."""
    contacts: dict[str, str] = {}
    if wa_db_path is None or not wa_db_path.exists():
        return contacts
    conn = sqlite3.connect(f"file:{wa_db_path}?mode=ro", uri=True)
    try:
        if not _table_exists(conn, "wa_contacts"):
            return contacts
        cols = _table_columns(conn, "wa_contacts")
        name_expr = "COALESCE(NULLIF(display_name, ''), NULLIF(wa_name, ''), jid)"
        if "wa_name" not in cols:
            name_expr = "COALESCE(NULLIF(display_name, ''), jid)"
        for jid, name in conn.execute(f"SELECT jid, {name_expr} FROM wa_contacts WHERE jid IS NOT NULL"):
            if jid and name:
                contacts[str(jid)] = str(name)
    finally:
        conn.close()
    return contacts


def list_sqlite_chats(db_path: Path, wa_db_path: Path | None = None) -> list[dict[str, Any]]:
    """List available chats in a decrypted msgstore.db sorted by message count."""
    if not db_path.exists():
        raise FileNotFoundError(f"SQLite database not found: {db_path}")
    contacts = _load_wa_contacts(wa_db_path)
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    try:
        if _table_exists(conn, "message") and _table_exists(conn, "chat") and _table_exists(conn, "jid"):
            rows = conn.execute(
                """
                SELECT c._id AS chat_id, j.raw_string AS jid, c.subject AS subject,
                       COUNT(m._id) AS message_count, MAX(m.timestamp) AS last_ts
                FROM chat c
                JOIN jid j ON j._id = c.jid_row_id
                LEFT JOIN message m ON m.chat_row_id = c._id
                GROUP BY c._id, j.raw_string, c.subject
                ORDER BY message_count DESC
                """
            ).fetchall()
            return [
                {
                    "chat_id": row["chat_id"],
                    "jid": row["jid"],
                    "name": row["subject"] or contacts.get(row["jid"]) or row["jid"].split("@")[0],
                    "message_count": row["message_count"],
                    "last_ts": row["last_ts"],
                }
                for row in rows
            ]

        if _table_exists(conn, "messages"):
            rows = conn.execute(
                """
                SELECT key_remote_jid AS jid, COUNT(_id) AS message_count, MAX(timestamp) AS last_ts
                FROM messages
                WHERE key_remote_jid IS NOT NULL
                GROUP BY key_remote_jid
                ORDER BY message_count DESC
                """
            ).fetchall()
            return [
                {
                    "chat_id": None,
                    "jid": row["jid"],
                    "name": contacts.get(row["jid"]) or row["jid"].split("@")[0],
                    "message_count": row["message_count"],
                    "last_ts": row["last_ts"],
                }
                for row in rows
            ]

        raise ValueError("Unsupported msgstore.db schema: neither 'message' nor 'messages' table found.")
    finally:
        conn.close()


def _resolve_target_chat(
    conn: sqlite3.Connection,
    target_jid: str | None,
    target_contact: str | None,
    contacts: dict[str, str],
) -> tuple[int, str, str]:
    """Locate (chat_id, jid, display_title) in modern msgstore.db."""
    rows = conn.execute(
        """
        SELECT c._id AS chat_id, j.raw_string AS jid, c.subject AS subject
        FROM chat c
        JOIN jid j ON j._id = c.jid_row_id
        """
    ).fetchall()

    if target_jid:
        needle = target_jid.strip().casefold()
        for row in rows:
            jid = str(row["jid"])
            if jid.casefold() == needle or jid.split("@")[0].casefold() == needle:
                title = row["subject"] or contacts.get(jid) or jid.split("@")[0]
                return (int(row["chat_id"]), jid, title)
        raise ValueError(f"JID '{target_jid}' not found in msgstore.db")

    if target_contact:
        needle = target_contact.strip().casefold()
        for row in rows:
            jid = str(row["jid"])
            name = (row["subject"] or contacts.get(jid) or "").casefold()
            if needle in name or needle == jid.split("@")[0].casefold():
                title = row["subject"] or contacts.get(jid) or target_contact
                return (int(row["chat_id"]), jid, title)
        raise ValueError(f"Contact '{target_contact}' not found in msgstore.db")

    raise ValueError("Provide either --jid or --contact when extracting from msgstore.db")


def _extract_modern_schema(
    conn: sqlite3.Connection,
    contacts: dict[str, str],
    target_jid: str | None,
    target_contact: str | None,
    my_name: str,
    aliases: dict[str, str] | None,
    media_prefix: str,
) -> dict[str, Any]:
    chat_id, chat_jid, chat_title = _resolve_target_chat(conn, target_jid, target_contact, contacts)
    canonical_me = resolve_sender(my_name, aliases) or "Me"
    fallback_peer = resolve_sender(target_contact or contacts.get(chat_jid) or chat_title, aliases) or chat_title

    msg_cols = _table_columns(conn, "message")
    has_media_table = _table_exists(conn, "message_media")
    has_quoted_table = _table_exists(conn, "message_quoted")
    has_reaction_table = (
        _table_exists(conn, "message_add_on") and _table_exists(conn, "message_add_on_reaction")
    )

    jid_map: dict[int, str] = {}
    for row in conn.execute("SELECT _id, raw_string FROM jid"):
        jid_map[int(row["_id"])] = str(row["raw_string"])

    media_by_row: dict[int, sqlite3.Row] = {}
    if has_media_table:
        m_cols = _table_columns(conn, "message_media")
        file_col = "file_path" if "file_path" in m_cols else "media_name"
        mime_col = "mime_type" if "mime_type" in m_cols else "NULL AS mime_type"
        name_col = "media_name" if "media_name" in m_cols else "NULL AS media_name"
        cap_col = "media_caption" if "media_caption" in m_cols else "NULL AS media_caption"
        for row in conn.execute(
            f"""
            SELECT message_row_id, {file_col} AS file_path, {mime_col}, {name_col}, {cap_col}
            FROM message_media
            WHERE message_row_id IN (SELECT _id FROM message WHERE chat_row_id = ?)
            """,
            (chat_id,),
        ):
            media_by_row[int(row["message_row_id"])] = row

    quoted_by_row: dict[int, sqlite3.Row] = {}
    if has_quoted_table:
        q_cols = _table_columns(conn, "message_quoted")
        parent_col = "parent_message_row_id" if "parent_message_row_id" in q_cols else "NULL AS parent_message_row_id"
        q_text_col = "text_data" if "text_data" in q_cols else "NULL AS text_data"
        q_from_me_col = "from_me" if "from_me" in q_cols else "0 AS from_me"
        q_sender_col = "sender_jid_row_id" if "sender_jid_row_id" in q_cols else "NULL AS sender_jid_row_id"
        for row in conn.execute(
            f"""
            SELECT message_row_id, {parent_col}, {q_text_col}, {q_from_me_col}, {q_sender_col}
            FROM message_quoted
            WHERE message_row_id IN (SELECT _id FROM message WHERE chat_row_id = ?)
            """,
            (chat_id,),
        ):
            quoted_by_row[int(row["message_row_id"])] = row

    reactions_by_parent: dict[int, list[dict[str, str]]] = {}
    if has_reaction_table:
        a_cols = _table_columns(conn, "message_add_on")
        r_cols = _table_columns(conn, "message_add_on_reaction")
        sender_col = "sender_jid_row_id" if "sender_jid_row_id" in a_cols else "NULL AS sender_jid_row_id"
        from_me_col = "from_me" if "from_me" in a_cols else "0 AS from_me"
        emoji_col = "reaction" if "reaction" in r_cols else "emoji"
        for row in conn.execute(
            f"""
            SELECT a.parent_message_row_id, a.{from_me_col}, a.{sender_col}, r.{emoji_col} AS reaction
            FROM message_add_on a
            JOIN message_add_on_reaction r ON r.message_add_on_row_id = a._id
            WHERE a.chat_row_id = ? AND r.{emoji_col} IS NOT NULL AND r.{emoji_col} != ''
            """,
            (chat_id,),
        ):
            parent_id = int(row["parent_message_row_id"])
            if row["from_me"]:
                reactor = canonical_me
            else:
                sjid = jid_map.get(row["sender_jid_row_id"] or -1, chat_jid)
                reactor = resolve_sender(contacts.get(sjid) or fallback_peer, aliases) or fallback_peer
            reactions_by_parent.setdefault(parent_id, []).append(
                {"emoji": str(row["reaction"]), "sender": reactor}
            )

    text_col = "text_data" if "text_data" in msg_cols else "NULL AS text_data"
    sender_col = "sender_jid_row_id" if "sender_jid_row_id" in msg_cols else "NULL AS sender_jid_row_id"
    type_col = "message_type" if "message_type" in msg_cols else "0 AS message_type"
    from_me_col = "from_me" if "from_me" in msg_cols else "0 AS from_me"

    rows = conn.execute(
        f"""
        SELECT _id, timestamp, {from_me_col}, {sender_col}, {type_col}, {text_col}
        FROM message
        WHERE chat_row_id = ?
        ORDER BY timestamp ASC, _id ASC
        """,
        (chat_id,),
    ).fetchall()

    id_gen = MessageIdGenerator()
    row_id_to_msg_id: dict[int, str] = {}
    messages: list[dict[str, Any]] = []

    for row in rows:
        row_id = int(row["_id"])
        ts_ms = int(row["timestamp"] or 0)
        raw_type = int(row["message_type"] or 0)
        msg_type = _SQLITE_TYPE_MAP.get(raw_type, "text")

        if msg_type == "system":
            sender = None
        elif row["from_me"]:
            sender = canonical_me
        else:
            sjid = jid_map.get(row["sender_jid_row_id"] or -1, chat_jid)
            raw_peer = contacts.get(sjid) or (sjid.split("@")[0] if sjid != chat_jid else fallback_peer)
            sender = resolve_sender(raw_peer, aliases) or fallback_peer

        text = clean_invisible_chars(str(row["text_data"] or "")).strip()
        media = None
        media_row = media_by_row.get(row_id)
        if media_row is not None:
            raw_path = media_row["file_path"] or media_row["media_name"]
            if raw_path:
                clean_rel = str(raw_path).replace("\\", "/").lstrip("/")
                if not clean_rel.startswith(f"{media_prefix}/"):
                    clean_rel = f"{media_prefix.rstrip('/')}/{clean_rel}"
                inferred_type, media = build_media_object(
                    Path(clean_rel).name,
                    relative_path=clean_rel,
                    mime_type=media_row["mime_type"],
                )
                if msg_type == "text":
                    msg_type = inferred_type
            if not text and media_row["media_caption"]:
                text = clean_invisible_chars(str(media_row["media_caption"])).strip()

        reply_to = None
        q_row = quoted_by_row.get(row_id)
        if q_row is not None:
            parent_row_id = q_row["parent_message_row_id"]
            if q_row["from_me"]:
                q_sender = canonical_me
            else:
                q_jid = jid_map.get(q_row["sender_jid_row_id"] or -1, chat_jid)
                q_sender = resolve_sender(contacts.get(q_jid) or fallback_peer, aliases) or fallback_peer
            q_snippet = clean_invisible_chars(str(q_row["text_data"] or "")).strip()[:100]
            reply_to = {
                "id": row_id_to_msg_id.get(int(parent_row_id)) if parent_row_id is not None else None,
                "sender": q_sender,
                "snippet": q_snippet,
            }

        msg_id = id_gen.next_id(ts_ms, sender, msg_type, text, media)
        row_id_to_msg_id[row_id] = msg_id

        messages.append(
            build_message(
                msg_id=msg_id,
                timestamp_ms=ts_ms,
                sender=sender,
                msg_type=msg_type,
                text=text,
                reply_to=reply_to,
                reactions=reactions_by_parent.get(row_id, []),
                media=media,
                source="sqlite",
            )
        )

    return build_document(chat_title=fallback_peer, messages=messages)


def _extract_legacy_schema(
    conn: sqlite3.Connection,
    contacts: dict[str, str],
    target_jid: str | None,
    target_contact: str | None,
    my_name: str,
    aliases: dict[str, str] | None,
    media_prefix: str,
) -> dict[str, Any]:
    jids = [r[0] for r in conn.execute("SELECT DISTINCT key_remote_jid FROM messages WHERE key_remote_jid IS NOT NULL")]
    chosen_jid = None
    if target_jid:
        needle = target_jid.strip().casefold()
        chosen_jid = next((j for j in jids if j.casefold() == needle or j.split("@")[0].casefold() == needle), None)
    elif target_contact:
        needle = target_contact.strip().casefold()
        chosen_jid = next(
            (j for j in jids if needle in contacts.get(j, "").casefold() or needle == j.split("@")[0].casefold()),
            None,
        )
    if not chosen_jid:
        raise ValueError("Matching chat JID not found in legacy messages table.")

    canonical_me = resolve_sender(my_name, aliases) or "Me"
    fallback_peer = resolve_sender(target_contact or contacts.get(chosen_jid) or chosen_jid.split("@")[0], aliases)
    cols = _table_columns(conn, "messages")
    quoted_col = "quoted_row_id" if "quoted_row_id" in cols else "NULL AS quoted_row_id"

    rows = conn.execute(
        f"""
        SELECT _id, timestamp, key_from_me, data, media_wa_type, media_name, media_mime_type, media_caption, {quoted_col}
        FROM messages
        WHERE key_remote_jid = ?
        ORDER BY timestamp ASC, _id ASC
        """,
        (chosen_jid,),
    ).fetchall()

    id_gen = MessageIdGenerator()
    row_id_to_msg_id: dict[int, str] = {}
    row_id_to_meta: dict[int, tuple[str | None, str]] = {}
    messages: list[dict[str, Any]] = []

    for row in rows:
        row_id = int(row["_id"])
        ts_ms = int(row["timestamp"] or 0)
        raw_type = int(row["media_wa_type"] or 0)
        msg_type = _SQLITE_TYPE_MAP.get(raw_type, "text")
        sender = None if msg_type == "system" else (canonical_me if row["key_from_me"] else fallback_peer)
        text = clean_invisible_chars(str(row["data"] or row["media_caption"] or "")).strip()

        media = None
        if row["media_name"]:
            clean_name = Path(str(row["media_name"])).name
            inferred_type, media = build_media_object(
                clean_name,
                relative_path=f"{media_prefix.rstrip('/')}/{clean_name}",
                mime_type=row["media_mime_type"],
            )
            if msg_type == "text":
                msg_type = inferred_type

        reply_to = None
        if row["quoted_row_id"]:
            qid = int(row["quoted_row_id"])
            if qid in row_id_to_msg_id:
                q_sender, q_snippet = row_id_to_meta[qid]
                reply_to = {"id": row_id_to_msg_id[qid], "sender": q_sender, "snippet": q_snippet}

        msg_id = id_gen.next_id(ts_ms, sender, msg_type, text, media)
        row_id_to_msg_id[row_id] = msg_id
        row_id_to_meta[row_id] = (sender, text[:100])
        messages.append(
            build_message(
                msg_id=msg_id,
                timestamp_ms=ts_ms,
                sender=sender,
                msg_type=msg_type,
                text=text,
                reply_to=reply_to,
                media=media,
                source="sqlite",
            )
        )

    return build_document(chat_title=fallback_peer or "Chat Archive", messages=messages)


def parse_sqlite_db(
    db_path: Path,
    jid: str | None = None,
    contact: str | None = None,
    my_name: str = "Me",
    wa_db_path: Path | None = None,
    aliases: dict[str, str] | None = None,
    media_prefix: str = "media",
) -> dict[str, Any]:
    """Extract full chat history for a target JID/contact from decrypted msgstore.db."""
    if not db_path.exists():
        raise FileNotFoundError(f"SQLite database not found: {db_path}")

    contacts = _load_wa_contacts(wa_db_path)
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    try:
        if _table_exists(conn, "message") and _table_exists(conn, "chat") and _table_exists(conn, "jid"):
            return _extract_modern_schema(
                conn=conn,
                contacts=contacts,
                target_jid=jid,
                target_contact=contact,
                my_name=my_name,
                aliases=aliases,
                media_prefix=media_prefix,
            )
        if _table_exists(conn, "messages"):
            return _extract_legacy_schema(
                conn=conn,
                contacts=contacts,
                target_jid=jid,
                target_contact=contact,
                my_name=my_name,
                aliases=aliases,
                media_prefix=media_prefix,
            )
        raise ValueError("Unsupported msgstore.db schema.")
    finally:
        conn.close()
