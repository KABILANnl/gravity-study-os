# Gravity Study OS

Local-first study execution cockpit and offline-capable mobile PWA for structured SDE-1 interview preparation. Built with zero external backend dependencies (Python 3 stdlib + SQLite + vanilla HTML/CSS/JS) and automatic 2-way PC ↔ Phone sync via Google Drive.

## Architecture

```text
Windows PC (Local)                          Android Phone (PWA)
  app.py + SQLite (study_os.db)               GitHub Pages (/docs) + localStorage
         │                                            │
         └────── HTTPS 2-Way Sync (PIN-locked) ───────┘
                              │
                Google Apps Script (LockService)
                              │
              Google Drive (study-os-sync.json)
```

- **Local-First PC App (`app.py`, `static/`):** Runs on `127.0.0.1:8080` using Python 3 `ThreadingHTTPServer` + SQLite with rolling 7-day DB backups, server-owned Pomodoro timer (`BroadcastChannel` multi-tab sync), 30-day interactive streak grid (`X`, `½`, `EF`, `R`, `O`), and a strictly read-only mirror of a local study workspace (`~/Gravity`).
- **Offline Phone PWA (`docs/`):** Served via GitHub Pages with a network-first Service Worker (`sw.js`), Screen Wake Lock during active cycles, `localStorage` timer persistence across reloads, and an offline retry queue.
- **Zero-Cost Conflict-Safe Sync (`drive-sync/Gravity-Drive-Sync.js`):** Uses Google Apps Script (`LockService.getScriptLock()`) reading/writing a single `study-os-sync.json` file in private Google Drive. Avoids CORS preflight via `text/plain;charset=utf-8` and merges records at the **per-cycle** granularity using UTC `updated_at` timestamps (last-write-wins per cycle, never overwriting untouched fields or another device's completed cycles).

## Repository Layout

```text
├── app.py                        # Local HTTP server, SQLite schema/migrations, Drive sync client
├── static/                       # PC web UI (HTML/CSS/JS)
├── start-study-os.ps1            # Windows launcher (auto-detects Python + opens browser)
├── Start-StudyOS.bat / Stop-StudyOS.bat
├── docs/                         # Phone PWA served via GitHub Pages (index.html, manifest.json, sw.js)
└── drive-sync/
    └── Gravity-Drive-Sync.js     # Google Apps Script bridge template (set your own SECRET_PIN)
```

## Quick Start

1. **Run PC Cockpit:**
   ```powershell
   python app.py
   # Opens at http://127.0.0.1:8080 (creates local study_os.db automatically)
   ```
2. **Optional 2-Way Phone Sync:**
   - Deploy `drive-sync/Gravity-Drive-Sync.js` as a Google Apps Script Web App (`Execute as: Me`, `Who has access: Anyone`) after changing `SECRET_PIN`.
   - Paste your Web App URL and PIN into **Settings** on both the PC app and the hosted Phone PWA (`docs/`).
3. **Privacy Note:** `study_os.db`, `backups/`, your Apps Script URL, and your PIN are excluded via `.gitignore` and remain strictly local to your devices.
