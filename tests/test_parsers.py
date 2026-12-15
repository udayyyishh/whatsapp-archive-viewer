"""Unit tests for schema, mock generator, Mode A (.txt/.zip), Mode B (SQLite), and merge/aliases."""

from __future__ import annotations

import json
import sqlite3
import sys
import tempfile
import unittest
import zipfile
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))

import extract  # noqa: E402
from mock_generator import generate_mock_dataset, write_mock_txt_fixture  # noqa: E402
from parsers.schema import merge_documents, parse_alias_args  # noqa: E402
from parsers.sqlite_parser import list_sqlite_chats, parse_sqlite_db  # noqa: E402
from parsers.txt_parser import parse_txt_content, parse_txt_or_zip  # noqa: E402


def _create_synthetic_msgstore(db_path: Path, wa_db_path: Path) -> None:
    conn = sqlite3.connect(db_path)
    conn.executescript(
        """
        CREATE TABLE jid (_id INTEGER PRIMARY KEY, raw_string TEXT);
        CREATE TABLE chat (_id INTEGER PRIMARY KEY, jid_row_id INTEGER, subject TEXT);
        CREATE TABLE message (
            _id INTEGER PRIMARY KEY,
            chat_row_id INTEGER,
            from_me INTEGER,
            sender_jid_row_id INTEGER,
            timestamp INTEGER,
            message_type INTEGER,
            text_data TEXT
        );
        CREATE TABLE message_media (
            message_row_id INTEGER,
            file_path TEXT,
            mime_type TEXT,
            media_name TEXT,
            media_caption TEXT
        );
        CREATE TABLE message_quoted (
            message_row_id INTEGER,
            parent_message_row_id INTEGER,
            from_me INTEGER,
            sender_jid_row_id INTEGER,
            text_data TEXT
        );
        CREATE TABLE message_add_on (
            _id INTEGER PRIMARY KEY,
            chat_row_id INTEGER,
            parent_message_row_id INTEGER,
            from_me INTEGER,
            sender_jid_row_id INTEGER
        );
        CREATE TABLE message_add_on_reaction (
            message_add_on_row_id INTEGER,
            reaction TEXT
        );
        """
    )

    conn.execute("INSERT INTO jid VALUES (1, '15550001111@s.whatsapp.net')")
    conn.execute("INSERT INTO chat VALUES (10, 1, NULL)")

    ts1 = int(datetime(2024, 5, 12, 21, 40, 15, 250000, tzinfo=timezone.utc).timestamp() * 1000)
    ts2 = int(datetime(2024, 5, 12, 21, 41, 42, 900000, tzinfo=timezone.utc).timestamp() * 1000)
    ts3 = int(datetime(2024, 5, 12, 21, 42, 5, 100000, tzinfo=timezone.utc).timestamp() * 1000)

    conn.execute(
        "INSERT INTO message VALUES (100, 10, 1, NULL, ?, 0, 'Hey Sam, ready for testing?')",
        (ts1,),
    )
    conn.execute(
        "INSERT INTO message VALUES (101, 10, 0, 1, ?, 1, 'Yes! Sending photo')",
        (ts2,),
    )
    conn.execute(
        "INSERT INTO message_media VALUES (101, 'Media/WhatsApp Images/IMG-20240512-WA0001.jpg', 'image/jpeg', 'IMG-20240512-WA0001.jpg', NULL)"
    )
    conn.execute(
        "INSERT INTO message VALUES (102, 10, 1, NULL, ?, 0, 'Looks awesome!')",
        (ts3,),
    )
    conn.execute(
        "INSERT INTO message_quoted VALUES (102, 101, 0, 1, 'Yes! Sending photo')"
    )
    conn.execute("INSERT INTO message_add_on VALUES (501, 10, 102, 0, 1)")
    conn.execute("INSERT INTO message_add_on_reaction VALUES (501, '💛')")
    conn.commit()
    conn.close()

    waconn = sqlite3.connect(wa_db_path)
    waconn.executescript(
        """
        CREATE TABLE wa_contacts (jid TEXT, display_name TEXT, wa_name TEXT);
        INSERT INTO wa_contacts VALUES ('15550001111@s.whatsapp.net', 'Sam', 'Sam');
        """
    )
    waconn.commit()
    waconn.close()


class ParserTests(unittest.TestCase):
    def test_android_and_ios_txt_parsing(self) -> None:
        android_txt = (
            "12/05/2024, 21:40 - Messages and calls are end-to-end encrypted.\n"
            "12/05/2024, 9:41\u202fpm - Alex: First line\n"
            "Second line here\n"
            "12/05/2024, 21:42 - Sam: IMG-20240512-WA0001.jpg (file attached)\n"
            "Caption text\n"
            "12/05/2024, 21:43 - Alex: <Media omitted>\n"
        )
        doc = parse_txt_content(android_txt, chat_title="Alex & Sam")
        msgs = doc["messages"]
        self.assertEqual(len(msgs), 4)
        self.assertEqual(msgs[0]["type"], "system")
        self.assertIsNone(msgs[0]["sender"])
        self.assertEqual(msgs[1]["text"], "First line\nSecond line here")
        self.assertEqual(msgs[2]["type"], "image")
        self.assertEqual(msgs[2]["media"]["filename"], "IMG-20240512-WA0001.jpg")
        self.assertEqual(msgs[2]["text"], "Caption text")
        self.assertEqual(msgs[3]["text"], "[Media omitted]")

        ios_txt = (
            "\u200e[12/05/24, 9:41:05 PM] \u200eAlex: Hello from iOS\n"
            "\u200e[12/05/24, 9:42:10 PM] \u200eSam: \u200e<attached: 00000002-AUDIO-2024-05-12.opus>\n"
            "[12/05/24, 9:43:00 PM] Sam: \u200eimage omitted\n"
        )
        ios_doc = parse_txt_content(ios_txt, chat_title="iOS Chat")
        self.assertEqual(len(ios_doc["messages"]), 3)
        self.assertEqual(ios_doc["messages"][1]["type"], "audio")
        self.assertEqual(ios_doc["messages"][1]["media"]["filename"], "00000002-AUDIO-2024-05-12.opus")
        self.assertEqual(ios_doc["messages"][2]["type"], "image")
        self.assertEqual(ios_doc["messages"][2]["text"], "[Image omitted]")

    def test_zip_extraction_and_media_output(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)
            zip_path = tmp_dir / "WhatsApp Chat with Sam.zip"
            media_dir = tmp_dir / "media_out"
            with zipfile.ZipFile(zip_path, "w") as zf:
                zf.writestr(
                    "_chat.txt",
                    "12/05/2024, 21:40 - Alex: IMG-20240512-WA0001.jpg (file attached)\n",
                )
                zf.writestr("IMG-20240512-WA0001.jpg", b"fake-jpeg-bytes")

            doc = parse_txt_or_zip(zip_path, media_out_dir=media_dir)
            self.assertEqual(len(doc["messages"]), 1)
            self.assertTrue((media_dir / "IMG-20240512-WA0001.jpg").exists())

    def test_sqlite_extraction_and_cross_mode_merge_with_aliases(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)
            db_path = tmp_dir / "msgstore.db"
            wa_db_path = tmp_dir / "wa.db"
            _create_synthetic_msgstore(db_path, wa_db_path)

            chats = list_sqlite_chats(db_path, wa_db_path)
            self.assertEqual(chats[0]["message_count"], 3)
            self.assertEqual(chats[0]["name"], "Sam")

            sqlite_doc = parse_sqlite_db(
                db_path=db_path,
                contact="Sam",
                my_name="Alex",
                wa_db_path=wa_db_path,
            )
            self.assertEqual(len(sqlite_doc["messages"]), 3)
            self.assertEqual(sqlite_doc["messages"][1]["media"]["filename"], "IMG-20240512-WA0001.jpg")
            self.assertEqual(sqlite_doc["messages"][2]["replyTo"]["id"], sqlite_doc["messages"][1]["id"])
            self.assertEqual(sqlite_doc["messages"][2]["reactions"], [{"emoji": "💛", "sender": "Sam"}])

            # Simulate friend's .txt export with different saved contact names ("Alexander", "Sammy")
            # overlapping message #1 ("Hey Sam, ready for testing?") and message #3 ("Looks awesome!")
            # plus a brand-new message and two identical "ok"s in the same minute.
            friend_txt = tmp_dir / "friend_export.txt"
            friend_txt.write_text(
                "12/05/2024, 21:40 - Alexander: Hey Sam, ready for testing?\n"
                "12/05/2024, 21:42 - Alexander: Looks awesome!\n"
                "12/05/2024, 21:45 - Sammy: ok\n"
                "12/05/2024, 21:45 - Sammy: ok\n",
                encoding="utf-8",
            )

            base_json = tmp_dir / "chat_data.json"
            base_json.write_text(json.dumps(sqlite_doc), encoding="utf-8")

            rc = extract.main(
                [
                    "--input",
                    str(friend_txt),
                    "--out",
                    str(base_json),
                    "--merge",
                    "--alias",
                    "Alexander=Alex",
                    "--alias",
                    "Sammy=Sam",
                ]
            )
            self.assertEqual(rc, 0)

            merged = json.loads(base_json.read_text(encoding="utf-8"))
            self.assertEqual(len(merged["messages"]), 5)
            self.assertEqual(merged["participants"], ["Alex", "Sam"])
            # Ensure rich SQLite metadata survived the TXT overlap merge
            looks_awesome = next(m for m in merged["messages"] if m["text"] == "Looks awesome!")
            self.assertEqual(looks_awesome["reactions"], [{"emoji": "💛", "sender": "Sam"}])
            self.assertIsNotNone(looks_awesome["replyTo"])

    def test_mock_generator_and_dedup_merge(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)
            doc = generate_mock_dataset(count=300, years=1.0, seed=7)
            self.assertEqual(len(doc["messages"]), 300)
            self.assertEqual(doc["participants"], ["Alex", "Sam"])

            txt_path = tmp_dir / "overlap.txt"
            write_mock_txt_fixture(doc, txt_path, overlap_count=50, extra_new_count=10)
            aliases = parse_alias_args(["Alexander=Alex"])
            incoming = parse_txt_or_zip(txt_path, aliases=aliases)
            merged, stats = merge_documents(doc, incoming, aliases=aliases)
            self.assertEqual(stats["skipped"], 50)
            self.assertEqual(stats["added"], 10)
            self.assertEqual(len(merged["messages"]), 310)


if __name__ == "__main__":
    unittest.main(verbosity=2)
