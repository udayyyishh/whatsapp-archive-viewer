# WhatsApp Archive PWA

An offline-first, searchable, WhatsApp-style Progressive Web App (PWA) viewer paired with zero-dependency Python chat extractors. Host the empty `docs/` viewer shell on GitHub Pages, import your chat archive once on your phone into IndexedDB, and keep it updated offline by merging new WhatsApp `.txt`/`.zip` exports directly in the browser.

---

## 1. Local Python Extraction & Stress Testing

Requires **Python 3.10+** (standard library only—no `pip install` needed).

### Mode A: Standard WhatsApp Export (`.txt` or `.zip`)
```bash
python tools/extract.py \
  --input "exports/WhatsApp Chat with Sam.zip" \
  --extract-media output/media \
  --out output/chat_data.json
```

### Mode B: Full Android `msgstore.db` (No 40,000-Message Limit)
1. List available chats in your decrypted `msgstore.db`:
   ```bash
   python tools/extract.py --input msgstore.db --wa-db wa.db --list-chats
   ```
2. Extract the full history for your target contact/JID:
   ```bash
   python tools/extract.py \
     --input msgstore.db \
     --wa-db wa.db \
     --contact "Sam" \
     --my-name "Alex" \
     --out output/chat_data.json
   ```

### Incremental CLI Merge & Sender Alias Mapping
If you later merge an export from another phone where saved contact names differ, map them with repeatable `--alias "Saved Name=Canonical Name"` flags so SHA-256 deduplication IDs match:
```bash
python tools/extract.py \
  --input exports/new_export.zip \
  --out output/chat_data.json \
  --merge \
  --alias "Sammy=Sam" \
  --alias "Alexander=Alex"
```

### Mock Data Generator & Unit Tests
```bash
# Run unit tests
python -m unittest discover -s tests -v

# Generate 50,000 dummy messages + overlapping .txt fixture inside output/ (gitignored)
python tools/mock_generator.py --count 50000 --out output/mock_chat_data.json --txt-fixture output/mock_overlap.txt
```

---

## 2. Privacy & GitHub Pages Deployment

The `docs/` folder is strictly an **empty viewer shell**—zero chat data is ever bundled into the repository.

- **Privacy Guardrails:** `.gitignore` blocks `*.db`, `*.db-wal`, `*.db-shm`, `*.crypt*`, `*.txt`, `*.zip`, `chat_data.json`, `*_chat.json`, `media/`, and `output/`. Run `git status` before every push to confirm no personal files are staged.
- **GitHub Pages Setup:**
  1. Ensure `docs/` is hosted in a repository with GitHub Pages enabled (**Settings → Pages → Deploy from branch → `main` / `/docs`**). *(Note: GitHub Pages on private repositories requires a paid GitHub plan; if your main repo is private, mirror only `WhatsAppArchivePWA/docs/` + `.nojekyll` to a separate public repo—it contains zero personal data.)*
  2. All asset paths in `docs/` (`manifest.webmanifest`, `sw.js`, icons, scripts, styles) are strictly relative (`./`), so it works cleanly under `https://<username>.github.io/<repo>/`.

### Local Preview
```bash
python -m http.server 8765 --directory docs
```
Open `http://127.0.0.1:8765/` in your browser.

---

## 3. Installing & Updating on a Phone

1. **Install as App:**
   - **Android (Chrome):** Open your GitHub Pages URL → tap **⋮ → Install app** (or *Add to Home screen*).
   - **iOS (Safari):** Open the URL → tap **Share → Add to Home Screen**.
2. **Initial Import (Once):**
   - Open the installed app → tap **Choose Chat File** and select `chat_data.json` (plus optional media files via **Attach Media Files**). Everything is saved locally in IndexedDB and works completely offline afterward.
   - Use **View as** in the top bar to flip which participant appears on the right.
3. **Merge New Exports Offline:**
   - Export a new chat from WhatsApp (`.txt` or `.zip` with media).
   - Tap **⋮ → Merge New Export (.txt / .zip)**.
   - If any sender names differ from existing participants, map them in the **Map Sender Names** dialog (e.g., `Alexander → Alex`) and tap **Apply & Merge**. Duplicates are skipped automatically and new messages + media are saved to IndexedDB.
