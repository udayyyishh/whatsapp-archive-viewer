# WhatsApp Archive PWA — Architecture & Implementation Plan

An offline-first, searchable, WhatsApp-style Progressive Web App (PWA) viewer paired with modular Python chat extractors and a mock data generator. Hosted as an empty viewer shell so the user can import their chat export once on their phone, browse 100,000+ messages smoothly offline via IndexedDB, and incrementally merge new exports without duplicates.

---

## 1. Recommended Tech Stack

| Layer | Technology | Rationale |
| :--- | :--- | :--- |
| **Data Ingestion & Mock Tools** | **Python 3.10+ (Standard Library only)** (`sqlite3`, `zipfile`, `re`, `hashlib`, `json`, `argparse`, `datetime`, `pathlib`) | Zero external `pip` dependencies; handles large `msgstore.db` databases and `.zip` exports cleanly out of the box. |
| **PWA Frontend** | **Zero-build Vanilla HTML5 + Modern CSS + ES Modules (`type="module"`)** | Lightweight, zero `node_modules` or build pipeline, easy to audit for privacy, and deploys directly to GitHub Pages. |
| **Concurrency & Virtualization** | **Web Workers** (`worker.js`) + **Custom Variable-Height Virtual Scroller** (`ResizeObserver` + height cache) | Keeps 100k+ message parsing, ZIP extraction, deduplication, and keyword search off the main UI thread for 60fps mobile scrolling. |
| **Offline ZIP Extraction** | **Locally vendored `fflate`** (~8 KB ES module) | Extracts WhatsApp `.zip` exports and bundled media completely offline in the browser with zero external CDN requests. |
| **Client Storage & Hashing** | **IndexedDB** + **Web Crypto API** (`crypto.subtle.digest`) | Persists metadata, chunked messages, and media blobs offline across sessions; computes matching SHA-256 deduplication IDs client-side. |
| **Offline Shell & Install** | **PWA (`manifest.webmanifest` + Service Worker `sw.js`)** | Relative `./` paths support GitHub Pages subpaths and "Add to Home Screen" / "Install App" on iOS and Android. |

---

## 2. Project Directory Structure

```text
WhatsAppArchivePWA/
├── PLAN.md                      # This architecture & implementation plan
├── .gitignore                   # Blocks *.db, *.crypt*, *.txt, *.zip, chat_data.json, media/
├── .nojekyll                    # Ensures GitHub Pages serves all static files cleanly
├── README.md                    # Local extraction CLI usage, privacy notes, & phone PWA install guide
├── tools/
│   ├── extract.py               # Unified CLI: Mode A (.txt/.zip), Mode B (msgstore.db), --merge
│   ├── mock_generator.py        # Generates 50,000+ realistic dummy messages + overlapping mock .txt fixture
│   └── parsers/
│       ├── __init__.py
│       ├── schema.py            # Canonical message builder & deterministic SHA-256 ID logic
│       ├── txt_parser.py        # Mode A: Android/iOS .txt & .zip parser
│       └── sqlite_parser.py     # Mode B: Decrypted Android msgstore.db (+ optional wa.db) parser
├── docs/                        # GitHub Pages static root (strictly an empty viewer shell)
│   ├── index.html
│   ├── manifest.webmanifest
│   ├── sw.js                    # Service Worker precaching app shell with relative ./ paths
│   ├── icons/                   # PWA app icons (192x192, 512x512)
│   ├── styles/
│   │   ├── tokens.css           # WhatsApp Light & Dark mode CSS variables
│   │   └── app.css              # Mobile-first chat layout, bubbles, sticky date pills, media players
│   ├── vendor/
│   │   └── fflate.min.js        # Local zero-CDN ZIP reader
│   └── src/
│       ├── main.js              # App bootstrap, theme toggle, "View as..." perspective flip
│       ├── db.js                # IndexedDB wrapper (meta, chunked messages, mediaBlobs)
│       ├── virtualizer.js       # 60fps variable-height virtual scroller + mobile height scaling
│       ├── renderer.js          # Bubbles, date dividers, reply previews, reactions, media lightbox
│       ├── search.js            # Keyword search Prev/Next navigation + Year/Month/Date picker
│       ├── parser-txt.js        # Browser port of Mode A parser + SHA-256 deterministic IDs
│       └── worker.js            # Web Worker for JSON/ZIP/TXT parsing, search, & merge deduplication
└── tests/
    └── test_parsers.py          # unittest suite for Mode A, Mode B (synthetic SQLite), & --merge
```

---

## 3. Normalized JSON Schema

### Top-Level Wrapper (`chat_data.json`)
```json
{
  "version": 1,
  "chatTitle": "Alex & Sam",
  "participants": ["Alex", "Sam"],
  "exportedAt": "2026-12-15T10:30:00Z",
  "messages": []
}
```

### Single Message Object
```json
{
  "id": "8f3a91c04b7e2d10",
  "timestamp": 1713984060412,
  "sender": "Alex",
  "type": "text",
  "text": "Still working on that idea?\nSending the photo now.",
  "replyTo": {
    "id": "4c10e8a29f01b334",
    "sender": "Sam",
    "snippet": "Wait till you see this!"
  },
  "reactions": [
    { "emoji": "💛", "sender": "Sam" },
    { "emoji": "😂", "sender": "Alex" }
  ],
  "media": {
    "filename": "IMG-20240424-WA0001.jpg",
    "mimeType": "image/jpeg",
    "relativePath": "media/IMG-20240424-WA0001.jpg"
  },
  "source": "sqlite"
}
```

### Field Definitions & Deterministic ID Design

| Field | Type | Description |
| :--- | :--- | :--- |
| `id` | `string` (16-char hex) | Deterministic SHA-256 prefix computed from `minuteEpoch \| normalizedSender \| canonicalBodyOrMediaName \| perMinuteSeq`. Using the **minute bucket** ensures `msgstore.db` (millisecond precision) and `.txt` exports (minute precision) generate identical IDs for deduplication, while `perMinuteSeq` prevents collisions on repeated identical messages sent within the same minute. |
| `timestamp` | `number` (Unix ms) | Chronological epoch timestamp in milliseconds (`:00.000` or `:ss.000` when sourced from `.txt`). |
| `sender` | `string \| null` | Display name of the sender, or `null` for `system` notices. |
| `type` | `string` | One of `"text"`, `"image"`, `"video"`, `"audio"`, `"document"`, `"sticker"`, `"system"`. |
| `text` | `string` | UTF-8 message body or media caption (preserves `\n` multi-line formatting; `""` if empty). |
| `replyTo` | `object \| null` | `{ "id", "sender", "snippet" }` linking to the quoted message so clicking scrolls to it. |
| `reactions` | `array` | Array of `{ "emoji", "sender" }` objects (`[]` if none). |
| `media` | `object \| null` | `{ "filename", "mimeType", "relativePath" }` when media is attached, else `null`. |
| `source` | `string` | Origin marker: `"sqlite"`, `"txt"`, or `"mock"`. |

---

## 4. Phased Implementation Plan

### Phase 1: Mock Generator & Python Parsers
1. **Privacy & Schema Core:**
   - Create strict `.gitignore` (and root exclusions) blocking `*.db`, `*.db-wal`, `*.db-shm`, `*.crypt*`, `*.txt`, `*.zip`, `chat_data.json`, `*_chat.json`, `media/`, and `exports/`.
   - Implement `tools/parsers/schema.py` for canonical message normalization and SHA-256 deterministic ID generation.
2. **Mock Data Generator (`tools/mock_generator.py`):**
   - Generate **50,000+** realistic dummy messages spanning 3 years (multi-line text, emojis, links, system events, quoted replies referencing prior IDs, reactions, and media placeholders with optional sample SVG/WAV fixtures).
   - Optionally emit a companion `.txt` export fixture (containing overlapping + newer messages) to stress-test Mode A parsing and `--merge` deduplication.
3. **Python Extractors & CLI (`tools/extract.py`):**
   - **Mode A (`txt_parser.py`):** Parse `.txt` and `.zip` exports across Android (`DD/MM/YY, HH:MM - ...`, `MM/DD/YY, h:mm am/pm - ...`) and iOS (`[DD/MM/YY, HH:MM:SS] ...`) formats, handling `\u202f` narrow spaces, `\u200e`/`\u200f` marks, multi-line continuations, system lines, `<Media omitted>`, and attached media extraction.
   - **Mode B (`sqlite_parser.py`):** Extract full chat history for a target contact/JID from decrypted Android `msgstore.db` (`message`, `chat`, `jid`, `message_media`, `message_quoted`, `message_add_on` reactions, optional `wa.db`) without the 40,000-message export limit.
   - **CLI Merge & Alias Mapping (`--merge`, `--alias`):** Append/merge new exports into an existing `chat_data.json`, apply repeatable `--alias "Saved Name=Canonical Name"` sender mappings before hashing so `normalizedSender` stays consistent across phones, deduplicate by `id`, sort chronologically, and write atomically.
4. **Tests:** Add `tests/test_parsers.py` (`unittest`) covering Mode A variants, Mode B on a synthetic SQLite DB, and `--merge` deduplication.

### Phase 2: Virtualized PWA Viewer & IndexedDB
1. **Authentic WhatsApp Mobile-First UI:**
   - Light & Dark themes via CSS custom properties (`tokens.css`, `app.css`).
   - Bubble tails, date pill dividers + floating sticky date header, clickable quoted-reply previews, reaction badges, and inline media rendering (image lightbox, HTML5 video, voice-note/audio player).
2. **60fps Virtual Scroller (`virtualizer.js`):**
   - Render only the visible viewport + small overscan buffer (~60–80 DOM nodes).
   - Dynamic height cache backed by `ResizeObserver` + scroll-anchoring to prevent layout jitter.
   - Scroll-offset scaling safeguard so 100,000+ messages stay scrollable below mobile browsers' max CSS element height limits (e.g., iOS Safari ~16.7M px).
3. **Perspective Flip, Search & Date Jump:**
   - **"View as..."** header toggle to switch which participant renders as `"Me"` (right-aligned green bubbles) in O(1) without rewriting IndexedDB.
   - **Web Worker Search (`worker.js`, `search.js`):** Fast full-text search with match highlighting and Prev/Next navigation.
   - **Date Jump:** Year / Month / Date picker powered by a precomputed `YYYY-MM-DD -> firstMessageIndex` map.
4. **IndexedDB Persistence (`db.js`):**
   - Store chat metadata, chunked message batches for low-memory loading, and `mediaBlobs` for offline playback.

### Phase 3: Client-Side Merge/Deduplication & GitHub Pages Deployment
1. **Browser `.txt` / `.zip` Parser & Deduplicator (`parser-txt.js` + `worker.js`):**
   - Port Mode A parsing and SHA-256 deterministic IDs to JavaScript using locally bundled `fflate` inside the Web Worker.
   - **"Import Chat"** welcome flow (`chat_data.json` + media `.zip`/folder, or raw `.txt`/`.zip`).
   - **"Merge New Export (.txt/.zip)"** button with a quick sender-alias mapping step (mapping saved contact names in the new export to existing canonical participants so `normalizedSender` stays consistent), deduplicate against existing IDs, insert new messages chronologically, store new media blobs in IndexedDB, and show an import summary (`+X added, Y duplicates skipped`).
2. **PWA & GitHub Pages Deployment:**
   - Configure `manifest.webmanifest`, relative-path `sw.js` offline precaching, and `.nojekyll`.
   - Stress-test with the 50,000+ mock dataset and mock merge exports.
   - Document local Python extraction and phone installation steps in `README.md`.
   - *Hosting Note:* Hosting the empty `docs/` shell in a dedicated public GitHub Pages repository enables free GitHub Pages hosting with zero personal data included.
