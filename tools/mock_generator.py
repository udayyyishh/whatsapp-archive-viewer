"""Generate a realistic 50,000+ message mock chat dataset for stress testing."""

from __future__ import annotations

import argparse
import random
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from parsers.schema import (
    MessageIdGenerator,
    build_document,
    build_media_object,
    build_message,
    write_document_atomic,
)

_SINGLE_LINES = [
    "Hey! Did you get home safe?",
    "Wait till you see this 😂",
    "Just pushed the update, check it out: https://example.com/demo",
    "Coffee at 5? I'm bringing snacks.",
    "Haha no way, you actually did that!",
    "Give me 10 mins, wrapping up a call.",
    "Okay that made my whole day 💛",
    "Can you send that photo again?",
    "Listening to that playlist right now 🎧",
    "Wait what?! Tell me everything.",
    "On my way now!",
    "Good morning ☀️ hope today goes smoothly.",
    "ok",
    "sounds good to me 👍",
    "Let's test the search with keyword: stardust-archive.",
]

_MULTI_LINES = [
    "Quick checklist for the weekend:\n1. Pick up film rolls\n2. Try that new bakery\n3. Finish the side project",
    "Thought about what you said earlier.\nHonestly, it makes total sense now.\nLet's talk more tonight!",
    "Look at this sunset view from the terrace:\nColors went from gold to deep purple in five minutes.",
    "Notes from today:\n- Keep everything offline\n- Zero server uploads\n- Fast scroll on mobile",
]

_REACTIONS = ["💛", "😂", "❤️", "👍", "🔥", "😮", "🥹"]

_SYSTEM_EVENTS = [
    "Messages and calls are end-to-end encrypted. No one outside of this chat, not even WhatsApp, can read or listen to them.",
    "Missed voice call",
    "Missed video call",
]


def _format_android_txt_line(ts_ms: int, sender: str | None, text: str, media_name: str | None) -> str:
    dt = datetime.fromtimestamp(ts_ms / 1000.0, tz=timezone.utc)
    stamp = dt.strftime("%d/%m/%Y, %H:%M")
    body = f"{media_name} (file attached)" if media_name else text
    if media_name and text:
        body = f"{body}\n{text}"
    if sender is None:
        return f"{stamp} - {body}"
    return f"{stamp} - {sender}: {body}"


def generate_mock_dataset(
    count: int = 50000,
    years: float = 3.0,
    seed: int = 42,
    participants: tuple[str, str] = ("Alex", "Sam"),
    chat_title: str = "Alex & Sam",
) -> dict:
    """Create a realistic normalized chat document with `count` messages."""
    rng = random.Random(seed)
    end_ms = int(datetime(2026, 12, 15, 12, 0, 0, tzinfo=timezone.utc).timestamp() * 1000)
    span_ms = int(years * 365 * 24 * 60 * 60 * 1000)
    start_ms = end_ms - span_ms
    avg_step_ms = max(1000, span_ms // max(1, count))

    id_gen = MessageIdGenerator()
    messages: list[dict] = []

    current_ms = start_ms
    # First message is an authentic encryption system notice.
    first_id = id_gen.next_id(current_ms, None, "system", _SYSTEM_EVENTS[0], None)
    messages.append(
        build_message(
            msg_id=first_id,
            timestamp_ms=current_ms,
            sender=None,
            msg_type="system",
            text=_SYSTEM_EVENTS[0],
            source="mock",
        )
    )

    media_counter = 1
    for i in range(1, count):
        # Cluster messages in realistic bursts with occasional multi-hour gaps.
        if rng.random() < 0.18:
            current_ms += rng.randint(avg_step_ms, avg_step_ms * 4)
        else:
            current_ms += rng.randint(1500, 90000)
        if current_ms > end_ms:
            current_ms = start_ms + int((i / count) * span_ms)

        sender = participants[0] if rng.random() < 0.5 else participants[1]
        other = participants[1] if sender == participants[0] else participants[0]
        roll = rng.random()

        media = None
        msg_type = "text"
        text = ""
        reply_to = None

        if roll < 0.01:
            msg_type = "system"
            sender = None
            text = rng.choice(_SYSTEM_EVENTS[1:])
        elif roll < 0.11:
            day_tag = datetime.fromtimestamp(current_ms / 1000.0, tz=timezone.utc).strftime("%Y%m%d")
            media_roll = rng.random()
            if media_roll < 0.55:
                filename = f"IMG-{day_tag}-WA{media_counter:04d}.jpg"
                text = "Look at this!" if rng.random() < 0.35 else ""
            elif media_roll < 0.78:
                filename = f"PTT-{day_tag}-WA{media_counter:04d}.opus"
            elif media_roll < 0.90:
                filename = f"VID-{day_tag}-WA{media_counter:04d}.mp4"
                text = "Quick clip from earlier" if rng.random() < 0.25 else ""
            elif media_roll < 0.96:
                filename = f"STK-{day_tag}-WA{media_counter:04d}.webp"
            else:
                filename = f"DOC-{day_tag}-WA{media_counter:04d}.pdf"
                text = "itinerary.pdf"
            media_counter += 1
            msg_type, media = build_media_object(filename)
        elif roll < 0.27:
            text = rng.choice(_MULTI_LINES)
        else:
            text = rng.choice(_SINGLE_LINES)

        if msg_type != "system" and len(messages) > 5 and rng.random() < 0.14:
            target = messages[rng.randint(max(0, len(messages) - 25), len(messages) - 1)]
            if target["sender"] is not None:
                snippet = target["text"] or (target["media"]["filename"] if target["media"] else "")
                reply_to = {
                    "id": target["id"],
                    "sender": target["sender"],
                    "snippet": snippet[:80],
                }

        reactions = []
        if msg_type != "system" and rng.random() < 0.09:
            reactions.append({"emoji": rng.choice(_REACTIONS), "sender": other})

        msg_id = id_gen.next_id(current_ms, sender, msg_type, text, media)
        messages.append(
            build_message(
                msg_id=msg_id,
                timestamp_ms=current_ms,
                sender=sender,
                msg_type=msg_type,
                text=text,
                reply_to=reply_to,
                reactions=reactions,
                media=media,
                source="mock",
            )
        )

    return build_document(
        chat_title=chat_title,
        messages=messages,
        participants=list(participants),
    )


def write_mock_txt_fixture(
    doc: dict,
    txt_out: Path,
    overlap_count: int = 200,
    extra_new_count: int = 50,
    alias_from: str = "Alex",
    alias_to: str = "Alexander",
) -> None:
    """Write a companion .txt export containing overlap + new messages for merge testing."""
    msgs = doc["messages"]
    tail = msgs[-overlap_count:] if overlap_count > 0 else []
    lines: list[str] = []

    for msg in tail:
        sender = msg["sender"]
        if sender == alias_from:
            sender = alias_to
        media_name = msg["media"]["filename"] if msg.get("media") else None
        lines.append(_format_android_txt_line(msg["timestamp"], sender, msg["text"], media_name))

    last_ts = msgs[-1]["timestamp"] if msgs else int(time.time() * 1000)
    for idx in range(extra_new_count):
        last_ts += 60000
        sender = alias_to if idx % 2 == 0 else doc["participants"][1]
        lines.append(_format_android_txt_line(last_ts, sender, f"Fresh follow-up message #{idx + 1}", None))

    txt_out.parent.mkdir(parents=True, exist_ok=True)
    txt_out.write_text("\n".join(lines) + "\n", encoding="utf-8")


def main() -> int:
    parser = argparse.ArgumentParser(description="Generate mock WhatsApp chat JSON for testing.")
    parser.add_argument("--count", type=int, default=50000, help="Number of messages to generate (default: 50000)")
    parser.add_argument("--years", type=float, default=3.0, help="Time span in years (default: 3.0)")
    parser.add_argument("--seed", type=int, default=42, help="PRNG seed (default: 42)")
    parser.add_argument(
        "--out",
        type=Path,
        default=Path("output/mock_chat_data.json"),
        help="Output JSON path (default: output/mock_chat_data.json)",
    )
    parser.add_argument(
        "--txt-fixture",
        type=Path,
        default=None,
        help="Optional companion .txt export path with overlapping + new messages",
    )
    parser.add_argument("--pretty", action="store_true", help="Pretty-print JSON output")
    args = parser.parse_args()

    t0 = time.perf_counter()
    doc = generate_mock_dataset(count=args.count, years=args.years, seed=args.seed)
    t_gen = time.perf_counter() - t0

    t1 = time.perf_counter()
    write_document_atomic(args.out, doc, pretty=args.pretty)
    t_write = time.perf_counter() - t1

    if args.txt_fixture:
        write_mock_txt_fixture(doc, args.txt_fixture)

    size_mb = args.out.stat().st_size / (1024 * 1024)
    print(
        f"Generated {len(doc['messages']):,} messages in {t_gen:.2f}s | "
        f"wrote {args.out} ({size_mb:.2f} MB) in {t_write:.2f}s"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
