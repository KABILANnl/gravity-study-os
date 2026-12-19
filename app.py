#!/usr/bin/env python3
"""
Gravity Study OS (v3.3) — Minimalist Local-First Daily Cockpit
Strictly READ-ONLY on local Gravity workspace (~/Gravity).
Zero third-party dependencies (Python 3 stdlib only).
"""

import csv
import json
import re
import shutil
import socket
import sqlite3
import sys
import threading
import time
from datetime import datetime, timedelta
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import urllib.error
import urllib.request
from datetime import timezone
from urllib.parse import parse_qs, urlparse

APP_DIR = Path(__file__).resolve().parent
STATIC_DIR = APP_DIR / "static"
DB_PATH = APP_DIR / "study_os.db"
BACKUP_DIR = APP_DIR / "backups"

SERVER_INSTANCE = None
SERVER_PORT = 8080

CORE_TRACKS = ["java-core", "sql-dbms", "lld", "dsa", "backend"]
LEVEL_CONFIG = {
    "part_time_4": {"label": "Part-Time 4", "total": 4, "deep": 3, "light": 1},
    "starter_6": {"label": "Starter 6", "total": 6, "deep": 5, "light": 1},
    "builder_9": {"label": "Builder 9", "total": 9, "deep": 5, "light": 4},
    "full_12": {"label": "Full 12", "total": 12, "deep": 5, "light": 7},
}

DEFAULT_SETTINGS = {
    "level": "starter_6",
    "cycle_minutes": "50",
    "break_minutes": "10",
    "lunch_minutes": "30",
    "bedtime": "23:00",
    "wake_time": "07:00",
    "cycle1_start_time": "08:00",
    "my_why": "",
    "gravity_path": "",
    "show_backend_track": "0",
    "drive_sync_url": "",
    "drive_sync_pin": "",
    "last_drive_sync": "",
}


def today_local_str() -> str:
    return datetime.now().strftime("%Y-%m-%d")


def now_hhmm() -> str:
    return datetime.now().strftime("%H:%M")


def now_utc_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def parse_ymd(val: str):
    if not val:
        return None
    s = val.strip()
    if s in ("-", "", "Never", "N/A"):
        return None
    try:
        return datetime.strptime(s, "%Y-%m-%d").date()
    except ValueError:
        return None


def get_lan_ip() -> str:
    """Detect local LAN IP (Ethernet/Wi-Fi) without sending external traffic."""
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        return ip or "127.0.0.1"
    except OSError:
        return "127.0.0.1"
    finally:
        s.close()


def rolling_db_backup(keep_days: int = 7) -> None:
    if not DB_PATH.is_file():
        return
    try:
        BACKUP_DIR.mkdir(parents=True, exist_ok=True)
        dest = BACKUP_DIR / f"study_os_{today_local_str()}.db"
        if not dest.exists():
            shutil.copy2(str(DB_PATH), str(dest))
        backups = sorted(BACKUP_DIR.glob("study_os_*.db"), reverse=True)
        for old in backups[keep_days:]:
            try:
                old.unlink()
            except OSError:
                pass
    except OSError:
        pass


def detect_gravity_root(configured_path: str = "") -> tuple:
    candidates = []
    if configured_path and configured_path.strip():
        candidates.append(Path(configured_path.strip()))
    candidates.append(APP_DIR.parent / "Gravity")
    candidates.append(APP_DIR.parent)
    candidates.append(Path.home() / "Gravity")

    seen = set()
    for cand in candidates:
        key = str(cand)
        if key in seen:
            continue
        seen.add(key)
        try:
            if (cand / "_trackers").is_dir():
                return cand, True
        except OSError:
            continue

    fallback = Path(configured_path.strip()) if configured_path and configured_path.strip() else (APP_DIR.parent / "Gravity")
    return fallback, False


def get_db() -> sqlite3.Connection:
    conn = sqlite3.connect(str(DB_PATH))
    conn.row_factory = sqlite3.Row
    return conn


def init_db() -> None:
    rolling_db_backup(7)
    conn = get_db()
    cur = conn.cursor()

    cur.execute("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)")

    cur.execute(
        """
        CREATE TABLE IF NOT EXISTS daily_logs (
            date TEXT PRIMARY KEY,
            level TEXT DEFAULT 'starter_6',
            low_energy_mode INTEGER DEFAULT 0,
            sprint_25_mode INTEGER DEFAULT 0,
            cycle1_start_time TEXT DEFAULT '08:00',
            lunch_after_cycle INTEGER DEFAULT 0,
            lunch_start_time TEXT DEFAULT '',
            lunch_duration INTEGER DEFAULT 30,
            cycles_done INTEGER DEFAULT 0,
            streak_mark TEXT DEFAULT '',
            sleep_7h INTEGER DEFAULT 0,
            tomorrow_first TEXT DEFAULT '',
            exercise_15m INTEGER DEFAULT 0,
            people_30m INTEGER DEFAULT 0,
            real_breaks INTEGER DEFAULT 0,
            real_food INTEGER DEFAULT 0,
            journal_10m INTEGER DEFAULT 0,
            feelings_feel TEXT DEFAULT '',
            feelings_means TEXT DEFAULT '',
            feelings_why TEXT DEFAULT '',
            day_score INTEGER,
            day_score_why TEXT DEFAULT '',
            reward_tier TEXT DEFAULT '',
            popups_text TEXT DEFAULT '',
            updated_at TEXT DEFAULT ''
        )
        """
    )

    existing_dl_cols = {row["name"] for row in cur.execute("PRAGMA table_info(daily_logs)").fetchall()}
    dl_migrations = {
        "level": "TEXT DEFAULT 'starter_6'",
        "low_energy_mode": "INTEGER DEFAULT 0",
        "sprint_25_mode": "INTEGER DEFAULT 0",
        "cycle1_start_time": "TEXT DEFAULT '08:00'",
        "lunch_after_cycle": "INTEGER DEFAULT 0",
        "lunch_start_time": "TEXT DEFAULT ''",
        "lunch_duration": "INTEGER DEFAULT 30",
        "cycles_done": "INTEGER DEFAULT 0",
        "streak_mark": "TEXT DEFAULT ''",
        "sleep_7h": "INTEGER DEFAULT 0",
        "tomorrow_first": "TEXT DEFAULT ''",
        "exercise_15m": "INTEGER DEFAULT 0",
        "people_30m": "INTEGER DEFAULT 0",
        "real_breaks": "INTEGER DEFAULT 0",
        "real_food": "INTEGER DEFAULT 0",
        "journal_10m": "INTEGER DEFAULT 0",
        "feelings_feel": "TEXT DEFAULT ''",
        "feelings_means": "TEXT DEFAULT ''",
        "feelings_why": "TEXT DEFAULT ''",
        "day_score": "INTEGER",
        "day_score_why": "TEXT DEFAULT ''",
        "reward_tier": "TEXT DEFAULT ''",
        "popups_text": "TEXT DEFAULT ''",
        "updated_at": "TEXT DEFAULT ''",
    }
    for col, col_def in dl_migrations.items():
        if col not in existing_dl_cols:
            cur.execute(f"ALTER TABLE daily_logs ADD COLUMN {col} {col_def}")

    cur.execute(
        """
        CREATE TABLE IF NOT EXISTS schedule_cycles (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            date TEXT NOT NULL,
            cycle_num INTEGER NOT NULL,
            title TEXT DEFAULT '',
            track TEXT DEFAULT '',
            cmd TEXT DEFAULT '',
            mode TEXT DEFAULT '',
            actual_start TEXT DEFAULT '',
            actual_end TEXT DEFAULT '',
            paused_min INTEGER DEFAULT 0,
            status TEXT DEFAULT 'pending',
            completed_at TEXT DEFAULT '',
            UNIQUE(date, cycle_num)
        )
        """
    )

    existing_sc_cols = {row["name"] for row in cur.execute("PRAGMA table_info(schedule_cycles)").fetchall()}
    for col, col_def in {
        "mode": "TEXT DEFAULT ''",
        "actual_start": "TEXT DEFAULT ''",
        "actual_end": "TEXT DEFAULT ''",
        "paused_min": "INTEGER DEFAULT 0",
        "updated_at": "TEXT DEFAULT ''",
    }.items():
        if col not in existing_sc_cols:
            cur.execute(f"ALTER TABLE schedule_cycles ADD COLUMN {col} {col_def}")

    cur.execute(
        """
        CREATE TABLE IF NOT EXISTS timer_state (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            date TEXT NOT NULL,
            mode TEXT DEFAULT 'focus',
            cycle_num INTEGER DEFAULT 1,
            running INTEGER DEFAULT 0,
            overflow INTEGER DEFAULT 0,
            overflow_start_ms INTEGER DEFAULT 0,
            pause_started_ms INTEGER DEFAULT 0,
            end_time_ms INTEGER DEFAULT 0,
            remaining_sec INTEGER DEFAULT 3000,
            updated_at_ms INTEGER DEFAULT 0
        )
        """
    )
    cur.execute(
        """
        INSERT OR IGNORE INTO timer_state (id, date, mode, cycle_num, running, overflow, overflow_start_ms, pause_started_ms, end_time_ms, remaining_sec, updated_at_ms)
        VALUES (1, ?, 'focus', 1, 0, 0, 0, 0, 0, 3000, ?)
        """,
        (today_local_str(), int(time.time() * 1000)),
    )

    cur.execute(
        """
        CREATE TABLE IF NOT EXISTS cycle5_misses (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            date TEXT NOT NULL,
            text TEXT NOT NULL,
            source TEXT DEFAULT 'manual',
            resolved INTEGER DEFAULT 0,
            created_at TEXT NOT NULL
        )
        """
    )

    cur.execute(
        """
        CREATE TABLE IF NOT EXISTS urge_tallies (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            date TEXT NOT NULL,
            trigger_type TEXT NOT NULL,
            note TEXT DEFAULT '',
            created_at TEXT NOT NULL
        )
        """
    )

    for k, v in DEFAULT_SETTINGS.items():
        cur.execute("INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)", (k, v))

    conn.commit()
    conn.close()


def load_settings(conn: sqlite3.Connection) -> dict:
    rows = conn.execute("SELECT key, value FROM settings").fetchall()
    data = dict(DEFAULT_SETTINGS)
    for r in rows:
        data[r["key"]] = r["value"]
    root, connected = detect_gravity_root(data.get("gravity_path", ""))
    data["resolved_gravity_path"] = str(root)
    data["gravity_connected"] = connected
    data["phone_url"] = f"http://{get_lan_ip()}:{SERVER_PORT}"
    return data


def load_timer_state(conn: sqlite3.Connection) -> dict:
    row = conn.execute("SELECT * FROM timer_state WHERE id = 1").fetchone()
    if not row:
        return {
            "date": today_local_str(),
            "mode": "focus",
            "cycle_num": 1,
            "running": False,
            "overflow": False,
            "overflow_start_ms": 0,
            "pause_started_ms": 0,
            "end_time_ms": 0,
            "remaining_sec": 3000,
            "updated_at_ms": int(time.time() * 1000),
        }
    d = dict(row)
    d["running"] = bool(d["running"])
    d["overflow"] = bool(d["overflow"])
    return d


# -------------------- Gravity v3.6 Read-Only Parsers --------------------

def read_text_ro(path: Path) -> str:
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            return f.read()
    except OSError:
        return ""


def parse_md_table(text: str) -> list:
    lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
    headers = None
    rows = []
    for ln in lines:
        if not ln.startswith("|"):
            continue
        parts = [c.strip() for c in ln.strip("|").split("|")]
        if headers is None:
            headers = parts
            continue
        if all(re.fullmatch(r":?-{2,}:?", p.replace(" ", "")) for p in parts if p):
            continue
        if len(parts) < len(headers):
            parts.extend([""] * (len(headers) - len(parts)))
        rows.append({headers[i]: parts[i] for i in range(len(headers))})
    return rows


def parse_learning_records(root: Path) -> tuple:
    lr_dir = root / "learning-records"
    meta_by_key = {}
    all_traps = []
    if not lr_dir.is_dir():
        return meta_by_key, all_traps

    topic_re = re.compile(r"\((java-core|sql-dbms|dsa|backend|lld|aptitude)\s*#(\d+)\)", re.IGNORECASE)
    meta_re = re.compile(
        r"Last Revised:\s*([^|]+)\|\s*Consecutive Hard Tests Since Revision:\s*(\d+)",
        re.IGNORECASE,
    )
    trap_re = re.compile(r"^-\s+\*\*\[(\d{4}-\d{2}-\d{2})\]\s*Trap.*?\*\*[:\s]*(.*)$", re.IGNORECASE)

    for md_file in sorted(lr_dir.glob("*.md")):
        if md_file.name.lower() == "readme.md":
            continue
        content = read_text_ro(md_file)
        if not content:
            continue
        lines = content.splitlines()
        line1 = lines[0].strip() if len(lines) > 0 else ""
        line2 = lines[1].strip() if len(lines) > 1 else ""

        track = ""
        topic_id = None
        m_topic = topic_re.search(line1)
        if m_topic:
            track = m_topic.group(1).lower()
            topic_id = int(m_topic.group(2))

        topic_name = re.sub(r"^#\s*Topic:\s*", "", line1, flags=re.IGNORECASE)
        topic_name = topic_re.sub("", topic_name).strip() or md_file.stem

        last_revised = "Never"
        consec_hard = 0
        m_meta = meta_re.search(line2)
        if m_meta:
            last_revised = m_meta.group(1).strip()
            consec_hard = int(m_meta.group(2))

        traps = []
        for ln in lines[2:]:
            s = ln.strip()
            if s.startswith("- **[") and "trap" in s.lower():
                m_trap = trap_re.match(s)
                trap_date = m_trap.group(1) if m_trap else ""
                traps.append({"date": trap_date, "raw": s[2:].strip()})
                all_traps.append(
                    {
                        "file": md_file.name,
                        "track": track,
                        "topic_id": topic_id,
                        "topic_name": topic_name,
                        "consec_hard": consec_hard,
                        "date": trap_date,
                        "text": s[2:].strip(),
                    }
                )

        if track and topic_id is not None:
            meta_by_key[(track, topic_id)] = {
                "file": md_file.name,
                "topic_name": topic_name,
                "last_revised": last_revised,
                "consec_hard": consec_hard,
                "traps": traps,
            }

    all_traps.sort(key=lambda x: (x["date"] or "0000-00-00", x["file"]), reverse=True)
    return meta_by_key, all_traps


def parse_core_trackers(root: Path, today_str: str, show_backend: bool = False) -> dict:
    today_date = parse_ymd(today_str) or datetime.now().date()
    lr_meta, all_traps = parse_learning_records(root)
    trackers_dir = root / "_trackers"

    rating_order = {"Hard": 0, "Pretest": 1, "Good": 2, "Easy": 3}

    shelf1_due = []
    shelf1_upcoming = []
    shelf2_roadmap = {}
    hard_count = 0
    rebuild_count = 0

    active_tracks = [t for t in CORE_TRACKS if (t != "backend" or show_backend)]
    track_counts = {}

    for track in CORE_TRACKS:
        md_path = trackers_dir / f"{track}.md"
        if not md_path.is_file():
            continue
        rows = parse_md_table(read_text_ro(md_path))
        track_counts[track] = len(rows)

        if track not in active_tracks:
            continue

        roadmap_items = []
        for row in rows:
            raw_id = row.get("#", "").strip()
            try:
                num_id = int(raw_id)
            except ValueError:
                continue
            id_padded = f"{num_id:02d}"
            topic = row.get("Topic", "").strip()
            last_tested = row.get("Last tested", "-").strip() or "-"
            rating = row.get("Rating", "Untested").strip() or "Untested"
            next_due = row.get("Next due", "-").strip() or "-"
            trap = row.get("Trap", "-").strip() or "-"
            source = row.get("Source", "-").strip() or "-"

            lr = lr_meta.get((track, num_id), {})
            consec_hard = int(lr.get("consec_hard", 0))
            last_revised = lr.get("last_revised", "Never")

            last_touch_date = parse_ymd(last_tested) or parse_ymd(last_revised)
            days_since_touch = (today_date - last_touch_date).days if last_touch_date else 0

            rebuild_required = (
                rating == "Hard"
                and (consec_hard >= 2 or (consec_hard >= 1 and days_since_touch >= 14))
            )

            is_shelf2 = rating.lower() in ("untested", "new", "")

            if is_shelf2 or rebuild_required:
                primary_cmd = f"/learn {track} #{id_padded}"
                primary_label = "Copy /learn"
            else:
                primary_cmd = f"/test {track} #{id_padded}"
                primary_label = "Copy /test"

            item = {
                "track": track,
                "id": num_id,
                "id_str": id_padded,
                "topic": topic,
                "last_tested": last_tested,
                "rating": rating,
                "next_due": next_due,
                "trap": trap,
                "source": source,
                "consec_hard": consec_hard,
                "rebuild_required": rebuild_required,
                "primary_cmd": primary_cmd,
                "primary_label": primary_label,
                "alt_cmd": f"/learn {track} #{id_padded}",
                "lr_file": lr.get("file", ""),
            }

            if is_shelf2:
                roadmap_items.append(item)
            else:
                if rating == "Hard":
                    hard_count += 1
                if rebuild_required:
                    rebuild_count += 1
                due_date = parse_ymd(next_due)
                if due_date is not None and due_date <= today_date:
                    item["overdue_days"] = (today_date - due_date).days
                    shelf1_due.append(item)
                else:
                    item["days_until"] = (due_date - today_date).days if due_date else None
                    shelf1_upcoming.append(item)

        roadmap_items.sort(key=lambda x: x["id"])
        if roadmap_items:
            shelf2_roadmap[track] = roadmap_items

    shelf1_due.sort(
        key=lambda x: (
            0 if x["rebuild_required"] else 1,
            rating_order.get(x["rating"], 4),
            x["next_due"] if x["next_due"] != "-" else "9999-99-99",
            x["track"],
            x["id"],
        )
    )
    shelf1_upcoming.sort(
        key=lambda x: (
            x["next_due"] if x["next_due"] != "-" else "9999-99-99",
            x["track"],
            x["id"],
        )
    )

    return {
        "shelf1_due": shelf1_due,
        "shelf1_upcoming": shelf1_upcoming,
        "shelf1_total": len(shelf1_due) + len(shelf1_upcoming),
        "shelf2_roadmap": shelf2_roadmap,
        "shelf2_total": sum(len(v) for v in shelf2_roadmap.values()),
        "hard_count": hard_count,
        "wip_alert": hard_count > 5,
        "rebuild_count": rebuild_count,
        "track_counts": track_counts,
        "show_backend": show_backend,
        "learning_traps": all_traps,
    }


def parse_dsa_vault(root: Path, today_str: str) -> dict:
    today_date = parse_ymd(today_str) or datetime.now().date()
    vault_path = root / "_trackers" / "dsa-vault.md"
    streaks_path = root / "_trackers" / "dsa-streaks.json"

    streaks_raw = {}
    if streaks_path.is_file():
        try:
            streaks_raw = json.loads(read_text_ro(streaks_path)) or {}
        except json.JSONDecodeError:
            streaks_raw = {}

    streaks = {}
    for k, v in streaks_raw.items():
        ks = str(k).strip()
        try:
            val = int(v)
        except (ValueError, TypeError):
            val = 0
        streaks[ks] = val
        if ks.isdigit():
            streaks[ks.zfill(4)] = val

    rows = parse_md_table(read_text_ro(vault_path)) if vault_path.is_file() else []
    items = []
    due_count = 0
    ide_required_count = 0
    visited_count = 0

    for row in rows:
        lc_id = row.get("LC_ID", "").strip()
        if not lc_id:
            continue
        lc_key = lc_id.zfill(4) if lc_id.isdigit() else lc_id
        streak = streaks.get(lc_id, streaks.get(lc_key, 0))
        code_in_ide = streak >= 2
        rating = row.get("Rating", "").strip() or "New"
        next_due = row.get("Next_Due", "-").strip() or "-"
        last_visited = row.get("Last_Visited", "-").strip() or "-"
        due_date = parse_ymd(next_due)
        is_due = due_date is not None and due_date <= today_date
        is_active = rating.lower() not in ("new", "untested", "") or last_visited != "-"

        if is_due:
            due_count += 1
        if code_in_ide:
            ide_required_count += 1
        if is_active:
            visited_count += 1

        items.append(
            {
                "num": row.get("#", "").strip(),
                "lc_id": lc_id,
                "problem": row.get("Problem", "").strip(),
                "pattern": row.get("Pattern", "").strip(),
                "tier": row.get("Tier", "").strip(),
                "difficulty": row.get("Difficulty", "").strip(),
                "last_visited": last_visited,
                "rating": rating,
                "next_due": next_due,
                "card_path": row.get("Card_Path", "").strip(),
                "streak": streak,
                "code_in_ide": code_in_ide,
                "is_due": is_due,
                "is_active": is_active,
                "cmd": f"/dsa {row.get('Pattern', '').strip()}".strip(),
            }
        )

    items.sort(
        key=lambda x: (
            0 if x["code_in_ide"] else 1,
            0 if x["is_due"] else 1,
            0 if x["is_active"] else 1,
            int(x["num"]) if x["num"].isdigit() else 9999,
        )
    )

    return {
        "total": len(items),
        "due_count": due_count,
        "ide_required_count": ide_required_count,
        "visited_count": visited_count,
        "items": items,
    }


def parse_lld_vault(root: Path, today_str: str) -> dict:
    today_date = parse_ymd(today_str) or datetime.now().date()
    vault_path = root / "_trackers" / "lld-vault.md"
    rows = parse_md_table(read_text_ro(vault_path)) if vault_path.is_file() else []
    items = []
    for row in rows:
        lid = row.get("ID", "").strip()
        if not lid:
            continue
        next_due = row.get("Next Due", "-").strip() or "-"
        due_date = parse_ymd(next_due)
        is_due = due_date is not None and due_date <= today_date
        items.append(
            {
                "num": row.get("#", "").strip(),
                "id": lid,
                "system": row.get("System", "").strip(),
                "tier": row.get("Tier", "").strip(),
                "last_built": row.get("Last Built", "-").strip() or "-",
                "rating": row.get("Rating", "New").strip() or "New",
                "next_due": next_due,
                "card": row.get("Card", "").strip(),
                "is_due": is_due,
                "cmd": "/mock lld",
            }
        )
    return {"total": len(items), "items": items}


def classify_log_bucket(mode: str, topics: str) -> str:
    m = mode.strip().lower()
    t = topics.strip().lower()
    if m in ("setup", "calibrate"):
        return ""
    if m == "mock":
        return "Mock"
    if m == "dsa" or "dsa" in t or "lc" in t:
        return "DSA"
    if m == "lld" or "lld" in t:
        return "LLD"
    return "Core"


def parse_session_log(root: Path, today_str: str) -> dict:
    log_path = root / "log.md"
    if not log_path.is_file():
        return {"today_entries": [], "recent_entries": [], "weekly_balance": {"Core": 0, "DSA": 0, "LLD": 0, "Mock": 0}}

    today_date = parse_ymd(today_str) or datetime.now().date()
    week_ago = today_date - timedelta(days=6)

    today_entries = []
    recent_entries = []
    balance = {"Core": 0, "DSA": 0, "LLD": 0, "Mock": 0}

    date_line_re = re.compile(r"^(\d{4}-\d{2}-\d{2})\s*\|")
    for raw in read_text_ro(log_path).splitlines():
        line = raw.strip()
        if not date_line_re.match(line):
            continue
        parts = [p.strip() for p in line.split("|")]
        if len(parts) < 4:
            continue
        entry_date = parts[0]
        mode = parts[1]
        topics = parts[2]
        ratings = parts[3]
        next_item = parts[4] if len(parts) > 4 else ""
        if next_item.lower().startswith("next:"):
            next_item = next_item[5:].strip()

        entry = {
            "date": entry_date,
            "mode": mode,
            "topics": topics,
            "ratings": ratings,
            "next": next_item,
            "bucket": classify_log_bucket(mode, topics),
        }
        recent_entries.append(entry)
        if entry_date == today_str:
            today_entries.append(entry)

        d = parse_ymd(entry_date)
        if d is not None and week_ago <= d <= today_date and entry["bucket"]:
            balance[entry["bucket"]] += 1

    recent_entries.reverse()
    today_entries.reverse()
    return {
        "today_entries": today_entries,
        "recent_entries": recent_entries[:20],
        "weekly_balance": balance,
    }


def parse_job_agent(root: Path) -> dict:
    ja_dir = root / "job-agent"
    apps_path = ja_dir / "applications.csv"
    queue_path = ja_dir / "approved_queue.json"

    apps_total = 0
    status_counts = {}
    recent_apps = []
    if apps_path.is_file():
        try:
            with open(apps_path, "r", encoding="utf-8", errors="replace", newline="") as f:
                rows = list(csv.DictReader(f))
                apps_total = len(rows)
                for r in rows:
                    st = (r.get("status") or "UNKNOWN").strip()
                    status_counts[st] = status_counts.get(st, 0) + 1
                recent_apps = [
                    {
                        "date": r.get("date", ""),
                        "company": r.get("company", ""),
                        "role": r.get("role", ""),
                        "tier": r.get("tier", ""),
                        "status": r.get("status", ""),
                    }
                    for r in rows[-6:]
                ]
                recent_apps.reverse()
        except OSError:
            pass

    queue_count = 0
    pending_jobs = []
    if queue_path.is_file():
        try:
            qdata = json.loads(read_text_ro(queue_path)) or {}
            jobs = qdata.get("jobs") or []
            queue_count = int(qdata.get("count", len(jobs)))
            for j in jobs[:8]:
                pending_jobs.append(
                    {
                        "id": j.get("id", ""),
                        "company": j.get("company", ""),
                        "role": j.get("role", ""),
                        "score": j.get("score", ""),
                        "tier": j.get("tier", ""),
                        "status": j.get("status", j.get("section", "")),
                    }
                )
        except json.JSONDecodeError:
            pass

    return {
        "available": apps_path.is_file() or queue_path.is_file(),
        "applications_total": apps_total,
        "status_counts": status_counts,
        "recent_apps": recent_apps,
        "queue_count": queue_count,
        "queue_jobs": pending_jobs,
    }


def build_gravity_payload(settings: dict, today_str: str) -> dict:
    root = Path(settings["resolved_gravity_path"])
    connected = bool(settings["gravity_connected"])
    show_backend = settings.get("show_backend_track", "0") == "1"

    if not connected:
        return {
            "connected": False,
            "path": str(root),
            "synced_at": now_hhmm(),
            "core": {
                "shelf1_due": [],
                "shelf1_upcoming": [],
                "shelf1_total": 0,
                "shelf2_roadmap": {},
                "shelf2_total": 0,
                "hard_count": 0,
                "wip_alert": False,
                "rebuild_count": 0,
                "track_counts": {},
                "show_backend": show_backend,
                "learning_traps": [],
            },
            "dsa": {"total": 0, "due_count": 0, "ide_required_count": 0, "visited_count": 0, "items": []},
            "lld": {"total": 0, "items": []},
            "log": {"today_entries": [], "recent_entries": [], "weekly_balance": {"Core": 0, "DSA": 0, "LLD": 0, "Mock": 0}},
            "job_agent": {"available": False, "applications_total": 0, "status_counts": {}, "recent_apps": [], "queue_count": 0, "queue_jobs": []},
        }

    return {
        "connected": True,
        "path": str(root),
        "synced_at": now_hhmm(),
        "core": parse_core_trackers(root, today_str, show_backend=show_backend),
        "dsa": parse_dsa_vault(root, today_str),
        "lld": parse_lld_vault(root, today_str),
        "log": parse_session_log(root, today_str),
        "job_agent": parse_job_agent(root),
    }


# -------------------- Day Logs, Pulse, Digest & Mobile Sync --------------------

def get_or_create_day_log(conn: sqlite3.Connection, date_str: str, settings: dict) -> dict:
    row = conn.execute("SELECT * FROM daily_logs WHERE date = ?", (date_str,)).fetchone()
    if not row:
        conn.execute(
            """
            INSERT INTO daily_logs (date, level, low_energy_mode, sprint_25_mode, cycle1_start_time, lunch_after_cycle, lunch_start_time, lunch_duration, sleep_7h, updated_at)
            VALUES (?, ?, 0, 0, ?, 0, '', ?, 1, '')
            """,
            (
                date_str,
                settings["level"],
                settings["cycle1_start_time"],
                int(settings.get("lunch_minutes", "30") or 30),
            ),
        )
        conn.commit()
        row = conn.execute("SELECT * FROM daily_logs WHERE date = ?", (date_str,)).fetchone()
    return dict(row)


def detect_missed_gap_dates(conn: sqlite3.Connection, today_str: str) -> list:
    today_date = parse_ymd(today_str) or datetime.now().date()
    row = conn.execute(
        "SELECT date FROM daily_logs WHERE date < ? AND (cycles_done > 0 OR streak_mark != '') ORDER BY date DESC LIMIT 1",
        (today_str,),
    ).fetchone()
    if not row:
        return []
    last_d = parse_ymd(row["date"])
    if not last_d:
        return []
    gap_days = (today_date - last_d).days - 1
    if gap_days < 2 or gap_days > 14:
        return []
    return [(last_d + timedelta(days=i)).strftime("%Y-%m-%d") for i in range(1, gap_days + 1)]


def compute_pulse(conn: sqlite3.Connection, today_str: str, gravity_payload: dict) -> dict:
    today_date = parse_ymd(today_str) or datetime.now().date()
    start_date = (today_date - timedelta(days=6)).strftime("%Y-%m-%d")

    logs = [
        dict(r)
        for r in conn.execute(
            "SELECT * FROM daily_logs WHERE date >= ? AND date <= ? ORDER BY date ASC",
            (start_date, today_str),
        ).fetchall()
    ]

    total_target = 0
    total_done = 0
    sleep_good_scores = []
    sleep_low_scores = []

    for lg in logs:
        lvl = LEVEL_CONFIG.get(lg.get("level") or "starter_6", LEVEL_CONFIG["starter_6"])
        target = lvl["total"]
        if lg.get("low_energy_mode"):
            target = max(1, (target + 1) // 2)
        if lg.get("streak_mark") in ("R", "EF"):
            continue
        total_target += target
        total_done += int(lg.get("cycles_done") or 0)
        if lg.get("day_score") is not None:
            if lg.get("sleep_7h"):
                sleep_good_scores.append(int(lg["day_score"]))
            else:
                sleep_low_scores.append(int(lg["day_score"]))

    hit_rate = round((total_done / total_target) * 100) if total_target > 0 else 0
    avg_sleep_good = round(sum(sleep_good_scores) / len(sleep_good_scores), 1) if sleep_good_scores else None
    avg_sleep_low = round(sum(sleep_low_scores) / len(sleep_low_scores), 1) if sleep_low_scores else None

    urges = [
        dict(r)
        for r in conn.execute(
            "SELECT trigger_type, COUNT(*) as cnt FROM urge_tallies WHERE date >= ? AND date <= ? GROUP BY trigger_type ORDER BY cnt DESC",
            (start_date, today_str),
        ).fetchall()
    ]
    total_urges = sum(u["cnt"] for u in urges)
    top_urge = None
    if urges and total_urges > 0:
        top_urge = {
            "trigger": urges[0]["trigger_type"],
            "count": urges[0]["cnt"],
            "pct": round((urges[0]["cnt"] / total_urges) * 100),
        }

    misses_7d = conn.execute(
        "SELECT COUNT(*) as cnt FROM cycle5_misses WHERE date >= ? AND date <= ?",
        (start_date, today_str),
    ).fetchone()["cnt"]

    done_cycles = conn.execute(
        "SELECT date, cycle_num, mode, paused_min FROM schedule_cycles WHERE date >= ? AND date <= ? AND status = 'done'",
        (start_date, today_str),
    ).fetchall()
    log_level_map = {lg["date"]: lg.get("level") or "starter_6" for lg in logs}
    deep_done_7d = 0
    light_done_7d = 0
    paused_7d = 0
    for c in done_cycles:
        paused_7d += int(c["paused_min"] or 0)
        m = (c["mode"] or "").lower()
        if m == "deep":
            deep_done_7d += 1
        elif m == "light":
            light_done_7d += 1
        else:
            lvl = LEVEL_CONFIG.get(log_level_map.get(c["date"], "starter_6"), LEVEL_CONFIG["starter_6"])
            if c["cycle_num"] <= lvl["deep"]:
                deep_done_7d += 1
            else:
                light_done_7d += 1

    return {
        "window": f"{start_date} to {today_str}",
        "cycles_done": total_done,
        "cycles_target": total_target,
        "hit_rate_pct": hit_rate,
        "deep_done_7d": deep_done_7d,
        "light_done_7d": light_done_7d,
        "paused_7d": paused_7d,
        "total_urges": total_urges,
        "top_urge": top_urge,
        "avg_score_sleep_7h": avg_sleep_good,
        "avg_score_sleep_low": avg_sleep_low,
        "weekly_balance": gravity_payload["log"]["weekly_balance"],
        "active_hard_count": gravity_payload["core"]["hard_count"],
        "rebuild_count": gravity_payload["core"]["rebuild_count"],
        "manual_misses_7d": misses_7d,
    }


def build_weekly_digest_md(pulse: dict) -> str:
    wb = pulse.get("weekly_balance") or {}
    urge_line = (
        f"{pulse['top_urge']['trigger']} ({pulse['top_urge']['pct']}%, {pulse['top_urge']['count']}/{pulse['total_urges']})"
        if pulse.get("top_urge")
        else "None logged"
    )
    sleep_line = (
        f"{pulse['avg_score_sleep_7h']} (7+h) vs {pulse['avg_score_sleep_low']} (<7h)"
        if pulse.get("avg_score_sleep_7h") is not None or pulse.get("avg_score_sleep_low") is not None
        else "Not enough Day Scores yet"
    )
    return "\n".join(
        [
            f"## Gravity Study OS — 7-Day Digest ({pulse['window']})",
            f"- **Cycles Hit:** {pulse['cycles_done']} / {pulse['cycles_target']} ({pulse['hit_rate_pct']}%)",
            f"- **Deep vs Light:** {pulse['deep_done_7d']} Deep · {pulse['light_done_7d']} Light ({pulse['paused_7d']}m mid-cycle pauses)",
            f"- **Gravity Balance (`log.md`):** Core {wb.get('Core', 0)} · DSA {wb.get('DSA', 0)} · LLD {wb.get('LLD', 0)} · Mock {wb.get('Mock', 0)}",
            f"- **#1 Urge Trigger:** {urge_line}",
            f"- **Sleep vs Day Score:** {sleep_line}",
            f"- **Gravity Queue Health:** {pulse['active_hard_count']} Active Hard · {pulse['rebuild_count']} Rebuild Required · {pulse['manual_misses_7d']} Cycle V flags",
        ]
    )


def get_streak_history(conn: sqlite3.Connection, today_str: str, days: int = 30) -> list:
    today_date = parse_ymd(today_str) or datetime.now().date()
    start_date = (today_date - timedelta(days=days - 1)).strftime("%Y-%m-%d")
    rows = {
        r["date"]: dict(r)
        for r in conn.execute(
            "SELECT date, streak_mark, cycles_done, level, low_energy_mode, sleep_7h, exercise_15m, people_30m, journal_10m FROM daily_logs WHERE date >= ? AND date <= ?",
            (start_date, today_str),
        ).fetchall()
    }
    out = []
    for i in range(days):
        d = (today_date - timedelta(days=days - 1 - i)).strftime("%Y-%m-%d")
        rec = rows.get(d, {})
        out.append(
            {
                "date": d,
                "mark": rec.get("streak_mark", ""),
                "cycles_done": rec.get("cycles_done", 0),
                "sleep": bool(rec.get("sleep_7h", 0)),
                "exercise": bool(rec.get("exercise_15m", 0)),
                "people": bool(rec.get("people_30m", 0)),
                "journal": bool(rec.get("journal_10m", 0)),
            }
        )
    return out


# -------------------- HTTP Request Handler --------------------


# -------------------- Google Drive Smart Auto-Sync (v3.2) --------------------

DRIVE_SYNC_LOCK = threading.Lock()
DRIVE_SYNC_TIMER = None


def export_active_days_for_sync(conn: sqlite3.Connection, lookback_days: int = 45) -> list:
    cutoff = (datetime.now().date() - timedelta(days=lookback_days)).strftime("%Y-%m-%d")
    logs = conn.execute("SELECT * FROM daily_logs WHERE date >= ? ORDER BY date ASC", (cutoff,)).fetchall()
    out = []
    for lg in logs:
        d_str = lg["date"]
        cycs = [
            dict(r)
            for r in conn.execute(
                "SELECT cycle_num, title, mode, status, actual_start, actual_end, paused_min, updated_at FROM schedule_cycles WHERE date = ? ORDER BY cycle_num ASC",
                (d_str,),
            ).fetchall()
        ]
        has_act = bool(
            (lg["streak_mark"] or "").strip()
            or (int(lg["sleep_7h"] if lg["sleep_7h"] is not None else 1) == 0 and (lg["updated_at"] or "").strip())
            or (lg["tomorrow_first"] or "").strip()
            or any(c.get("status") == "done" or (c.get("title") or "").strip() for c in cycs)
        )
        if not has_act:
            continue
        out.append(
            {
                "date": d_str,
                "level": lg["level"] or "starter_6",
                "low_energy_mode": int(lg["low_energy_mode"] or 0),
                "streak_mark": lg["streak_mark"] or "",
                "sleep_7h": int(lg["sleep_7h"] or 0),
                "tomorrow_first": lg["tomorrow_first"] or "",
                "updated_at": lg["updated_at"] or "",
                "cycles": cycs,
            }
        )
    return out


def merge_days_into_db(conn: sqlite3.Connection, settings: dict, days_in: list) -> tuple:
    imported_days = 0
    imported_cycles = 0
    fallback_iso = now_utc_iso()

    for d_obj in days_in or []:
        d_str = str(d_obj.get("date") or "").strip()
        if not parse_ymd(d_str):
            continue
        cycles_in = d_obj.get("cycles") or []
        has_activity = bool(
            str(d_obj.get("streak_mark") or "").strip()
            or (d_obj.get("sleep_7h") is not None and int(d_obj.get("sleep_7h")) == 0 and str(d_obj.get("updated_at") or "").strip())
            or str(d_obj.get("tomorrow_first") or "").strip()
            or any((c.get("status") == "done" or str(c.get("title") or "").strip()) for c in cycles_in)
        )
        if not has_activity:
            continue

        ex_log = get_or_create_day_log(conn, d_str, settings)
        ex_ts = str(ex_log.get("updated_at") or "")
        inc_ts = str(d_obj.get("updated_at") or "")
        inc_newer = bool(inc_ts and (not ex_ts or inc_ts >= ex_ts))

        updates = []
        params = []
        if inc_newer:
            if d_obj.get("level"):
                updates.append("level = ?")
                params.append(str(d_obj["level"]))
            if "low_energy_mode" in d_obj and d_obj["low_energy_mode"] is not None:
                updates.append("low_energy_mode = ?")
                params.append(int(d_obj["low_energy_mode"]))
            if "streak_mark" in d_obj and d_obj["streak_mark"] is not None:
                updates.append("streak_mark = ?")
                params.append(str(d_obj["streak_mark"]))
            if "sleep_7h" in d_obj and d_obj["sleep_7h"] is not None:
                updates.append("sleep_7h = ?")
                params.append(int(d_obj["sleep_7h"]))
            if d_obj.get("tomorrow_first"):
                updates.append("tomorrow_first = ?")
                params.append(str(d_obj["tomorrow_first"]))
            updates.append("updated_at = ?")
            params.append(inc_ts or fallback_iso)
        else:
            # Fill only missing fields if existing is newer or timestamps absent
            if not ex_log.get("streak_mark") and d_obj.get("streak_mark"):
                updates.append("streak_mark = ?")
                params.append(str(d_obj["streak_mark"]))
            if ex_log.get("sleep_7h") is None and d_obj.get("sleep_7h") is not None:
                updates.append("sleep_7h = ?")
                params.append(int(d_obj.get("sleep_7h")))
            if not ex_log.get("tomorrow_first") and d_obj.get("tomorrow_first"):
                updates.append("tomorrow_first = ?")
                params.append(str(d_obj["tomorrow_first"]))

        if updates:
            params.append(d_str)
            conn.execute(f"UPDATE daily_logs SET {', '.join(updates)} WHERE date = ?", params)

        for cyc in cycles_in:
            c_num = int(cyc.get("cycle_num", 0))
            if c_num < 1 or c_num > 12:
                continue
            ex_row = conn.execute(
                "SELECT * FROM schedule_cycles WHERE date = ? AND cycle_num = ?", (d_str, c_num)
            ).fetchone()
            ex = dict(ex_row) if ex_row else {}
            c_ex_ts = str(ex.get("updated_at") or "")
            c_inc_ts = str(cyc.get("updated_at") or "")
            c_inc_newer = bool(c_inc_ts and (not c_ex_ts or c_inc_ts >= c_ex_ts))

            if c_inc_newer:
                title = str(cyc.get("title") if cyc.get("title") is not None else ex.get("title", "")).strip()
                mode = str(cyc.get("mode") or ex.get("mode") or "").strip().lower()
                actual_start = str(cyc.get("actual_start") or ex.get("actual_start") or "").strip()
                actual_end = str(cyc.get("actual_end") or ex.get("actual_end") or "").strip()
                status = str(cyc.get("status") or ex.get("status") or "pending").strip()
                final_ts = c_inc_ts
            else:
                title = str(ex.get("title") or cyc.get("title") or "").strip()
                mode = str(ex.get("mode") or cyc.get("mode") or "").strip().lower()
                actual_start = str(ex.get("actual_start") or cyc.get("actual_start") or "").strip()
                actual_end = str(ex.get("actual_end") or cyc.get("actual_end") or "").strip()
                status = "done" if (ex.get("status") == "done" or cyc.get("status") == "done") else "pending"
                final_ts = c_ex_ts or c_inc_ts

            paused_min = max(int(cyc.get("paused_min") or 0), int(ex.get("paused_min") or 0))
            completed_at = actual_end or now_hhmm() if status == "done" else ""

            conn.execute(
                """
                INSERT INTO schedule_cycles (date, cycle_num, title, track, cmd, mode, actual_start, actual_end, paused_min, status, completed_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(date, cycle_num) DO UPDATE SET
                    title = excluded.title,
                    mode = excluded.mode,
                    actual_start = excluded.actual_start,
                    actual_end = excluded.actual_end,
                    paused_min = excluded.paused_min,
                    status = excluded.status,
                    completed_at = excluded.completed_at,
                    updated_at = excluded.updated_at
                """,
                (d_str, c_num, title, ex.get("track", ""), ex.get("cmd", ""), mode, actual_start, actual_end, paused_min, status, completed_at, final_ts),
            )
            if cyc.get("status") == "done":
                imported_cycles += 1

        done_cnt = conn.execute(
            "SELECT COUNT(*) as c FROM schedule_cycles WHERE date = ? AND status = 'done'",
            (d_str,),
        ).fetchone()["c"]
        if done_cnt > 0 or int(ex_log.get("cycles_done") or 0) == 0:
            conn.execute("UPDATE daily_logs SET cycles_done = ? WHERE date = ?", (done_cnt, d_str))
        imported_days += 1

    return imported_days, imported_cycles


def perform_drive_sync() -> dict:
    with DRIVE_SYNC_LOCK:
        conn = get_db()
        try:
            settings = load_settings(conn)
            url = (settings.get("drive_sync_url") or "").strip()
            pin = (settings.get("drive_sync_pin") or "").strip()
            if not url or not pin:
                return {"ok": False, "error": "Drive Sync URL or PIN not configured"}

            local_days = export_active_days_for_sync(conn, 45)
            payload = json.dumps({"pin": pin, "action": "sync", "days": local_days}).encode("utf-8")
            req = urllib.request.Request(
                url,
                data=payload,
                headers={"Content-Type": "text/plain; charset=utf-8"},
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=12) as resp:
                raw = resp.read().decode("utf-8", errors="replace")
            data = json.loads(raw)
            if not data.get("ok"):
                return {"ok": False, "error": data.get("error") or "Drive sync rejected"}

            merged_days, merged_cycles = merge_days_into_db(conn, settings, data.get("days") or [])
            synced_hhmm = now_hhmm()
            conn.execute(
                "INSERT INTO settings (key, value) VALUES ('last_drive_sync', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                (synced_hhmm,),
            )
            conn.commit()
            return {"ok": True, "synced_at": synced_hhmm, "merged_days": merged_days, "merged_cycles": merged_cycles}
        except (urllib.error.URLError, TimeoutError, ValueError, OSError) as exc:
            return {"ok": False, "error": str(exc)}
        finally:
            conn.close()


def trigger_bg_drive_sync(delay_sec: float = 1.5) -> None:
    global DRIVE_SYNC_TIMER
    if DRIVE_SYNC_TIMER is not None:
        try:
            DRIVE_SYNC_TIMER.cancel()
        except Exception:
            pass
    t = threading.Timer(delay_sec, perform_drive_sync)
    t.daemon = True
    DRIVE_SYNC_TIMER = t
    t.start()


class StudyOSHandler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        pass

    def _cors_headers(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")

    def do_OPTIONS(self):
        self.send_response(204)
        self._cors_headers()
        self.end_headers()

    def _send_json(self, payload: dict, status: int = 200):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self._cors_headers()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _read_json(self) -> dict:
        length = int(self.headers.get("Content-Length", "0") or "0")
        if length <= 0:
            return {}
        raw = self.rfile.read(length)
        try:
            return json.loads(raw.decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            return {}

    def _serve_static(self, rel_path: str):
        if rel_path in ("", "/"):
            rel_path = "index.html"
        rel_path = rel_path.lstrip("/")
        target = (STATIC_DIR / rel_path).resolve()
        if not str(target).startswith(str(STATIC_DIR.resolve())) or not target.is_file():
            self.send_error(HTTPStatus.NOT_FOUND, "File not found")
            return
        ext_map = {
            ".html": "text/html; charset=utf-8",
            ".css": "text/css; charset=utf-8",
            ".js": "application/javascript; charset=utf-8",
            ".json": "application/manifest+json; charset=utf-8",
            ".svg": "image/svg+xml",
            ".png": "image/png",
        }
        ctype = ext_map.get(target.suffix.lower(), "application/octet-stream")
        data = target.read_bytes()
        self.send_response(200)
        self._cors_headers()
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        parsed = urlparse(self.path)
        path = parsed.path
        qs = parse_qs(parsed.query)
        date_str = (qs.get("date") or [today_local_str()])[0]

        if not path.startswith("/api/"):
            self._serve_static(path)
            return

        conn = get_db()
        try:
            settings = load_settings(conn)

            if path == "/api/health":
                self._send_json(
                    {
                        "ok": True,
                        "version": "3.3",
                        "date": date_str,
                        "phone_url": settings["phone_url"],
                        "gravity_connected": settings["gravity_connected"],
                    }
                )
                return

            if path == "/api/timer":
                self._send_json({"ok": True, "timer": load_timer_state(conn)})
                return

            if path == "/api/bootstrap":
                day_log = get_or_create_day_log(conn, date_str, settings)
                cycles = [
                    dict(r)
                    for r in conn.execute(
                        "SELECT * FROM schedule_cycles WHERE date = ? ORDER BY cycle_num ASC", (date_str,)
                    ).fetchall()
                ]
                misses = [
                    dict(r)
                    for r in conn.execute(
                        "SELECT * FROM cycle5_misses WHERE resolved = 0 OR date = ? ORDER BY resolved ASC, id DESC LIMIT 40",
                        (date_str,),
                    ).fetchall()
                ]
                urges_today = [
                    dict(r)
                    for r in conn.execute(
                        "SELECT * FROM urge_tallies WHERE date = ? ORDER BY id DESC", (date_str,)
                    ).fetchall()
                ]
                gravity = build_gravity_payload(settings, date_str)
                pulse = compute_pulse(conn, date_str, gravity)
                streak = get_streak_history(conn, date_str, 30)
                missed_gap_dates = detect_missed_gap_dates(conn, date_str)
                min_prev = ( (parse_ymd(date_str) or datetime.now().date()) - timedelta(days=3) ).strftime("%Y-%m-%d")
                yp_row = conn.execute(
                    "SELECT date, tomorrow_first FROM daily_logs WHERE date < ? AND date >= ? AND TRIM(tomorrow_first) != '' ORDER BY date DESC LIMIT 1",
                    (date_str, min_prev),
                ).fetchone()
                yesterday_plan = {"date": yp_row["date"], "topic": yp_row["tomorrow_first"].strip()} if yp_row else None
                self._send_json(
                    {
                        "date": date_str,
                        "yesterday_plan": yesterday_plan,
                        "settings": settings,
                        "levels": LEVEL_CONFIG,
                        "day_log": day_log,
                        "cycles": cycles,
                        "misses": misses,
                        "urges_today": urges_today,
                        "gravity": gravity,
                        "pulse": pulse,
                        "streak": streak,
                        "missed_gap_dates": missed_gap_dates,
                        "timer": load_timer_state(conn),
                    }
                )
                return

            if path == "/api/gravity":
                gravity = build_gravity_payload(settings, date_str)
                pulse = compute_pulse(conn, date_str, gravity)
                self._send_json({"gravity": gravity, "pulse": pulse})
                return

            if path == "/api/weekly-digest":
                gravity = build_gravity_payload(settings, date_str)
                pulse = compute_pulse(conn, date_str, gravity)
                self._send_json({"ok": True, "markdown": build_weekly_digest_md(pulse)})
                return

            if path == "/api/day-detail":
                row_log = conn.execute("SELECT * FROM daily_logs WHERE date = ?", (date_str,)).fetchone()
                cycles = [
                    dict(r)
                    for r in conn.execute(
                        "SELECT cycle_num, title, mode, status, actual_start, actual_end, paused_min FROM schedule_cycles WHERE date = ? ORDER BY cycle_num ASC",
                        (date_str,),
                    ).fetchall()
                ]
                self._send_json({"ok": True, "date": date_str, "day_log": dict(row_log) if row_log else None, "cycles": cycles})
                return

            self._send_json({"error": "Not found"}, 404)
        finally:
            try:
                conn.close()
            except Exception:
                pass

    def do_POST(self):
        parsed = urlparse(self.path)
        path = parsed.path
        body = self._read_json()

        if path == "/api/shutdown":
            self._send_json({"ok": True, "message": "Shutting down Gravity Study OS server..."})
            if SERVER_INSTANCE is not None:
                threading.Thread(target=SERVER_INSTANCE.shutdown, daemon=True).start()
            return

        conn = get_db()
        try:
            settings = load_settings(conn)

            if path == "/api/timer":
                cur_t = load_timer_state(conn)
                date_str = str(body.get("date") or cur_t.get("date") or today_local_str())
                mode = str(body.get("mode", cur_t["mode"]))
                cycle_num = int(body.get("cycle_num", cur_t["cycle_num"]))
                running = 1 if body.get("running", cur_t["running"]) else 0
                overflow = 1 if body.get("overflow", cur_t["overflow"]) else 0
                overflow_start_ms = int(body.get("overflow_start_ms", cur_t["overflow_start_ms"]))
                pause_started_ms = int(body.get("pause_started_ms", cur_t["pause_started_ms"]))
                end_time_ms = int(body.get("end_time_ms", cur_t["end_time_ms"]))
                remaining_sec = int(body.get("remaining_sec", cur_t["remaining_sec"]))
                now_ms = int(time.time() * 1000)

                conn.execute(
                    """
                    UPDATE timer_state
                    SET date=?, mode=?, cycle_num=?, running=?, overflow=?, overflow_start_ms=?, pause_started_ms=?, end_time_ms=?, remaining_sec=?, updated_at_ms=?
                    WHERE id = 1
                    """,
                    (date_str, mode, cycle_num, running, overflow, overflow_start_ms, pause_started_ms, end_time_ms, remaining_sec, now_ms),
                )
                conn.commit()
                self._send_json({"ok": True, "timer": load_timer_state(conn)})
                return

            if path == "/api/drive-sync":
                conn.close()
                result = perform_drive_sync()
                self._send_json(result)
                return

            if path == "/api/sync-import":
                days_in = body.get("days") or []
                imported_days, imported_cycles = merge_days_into_db(conn, settings, days_in)
                conn.commit()
                if settings.get("drive_sync_url") and settings.get("drive_sync_pin"):
                    trigger_bg_drive_sync(1.0)
                self._send_json({"ok": True, "imported_days": imported_days, "imported_cycles": imported_cycles})
                return

            if path == "/api/settings":
                allowed = set(DEFAULT_SETTINGS.keys())
                for k, v in body.items():
                    if k in allowed:
                        conn.execute(
                            "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                            (k, str(v)),
                        )
                date_str = body.get("date") or today_local_str()
                if "level" in body and body["level"] in LEVEL_CONFIG:
                    get_or_create_day_log(conn, date_str, settings)
                    conn.execute("UPDATE daily_logs SET level = ? WHERE date = ?", (body["level"], date_str))
                conn.commit()
                self._send_json({"ok": True, "settings": load_settings(conn)})
                return

            if path == "/api/day-log":
                date_str = body.get("date") or today_local_str()
                get_or_create_day_log(conn, date_str, settings)
                allowed_fields = {
                    "level", "low_energy_mode", "sprint_25_mode", "cycle1_start_time",
                    "lunch_after_cycle", "lunch_start_time", "lunch_duration",
                    "cycles_done", "streak_mark", "sleep_7h", "tomorrow_first",
                    "exercise_15m", "people_30m", "real_breaks", "real_food",
                    "journal_10m", "feelings_feel", "feelings_means", "feelings_why",
                    "day_score", "day_score_why", "reward_tier", "popups_text",
                }
                updates, params = [], []
                for k, v in body.items():
                    if k in allowed_fields:
                        updates.append(f"{k} = ?")
                        params.append(v)
                if updates:
                    updates.append("updated_at = ?")
                    params.append(now_utc_iso())
                    params.append(date_str)
                    conn.execute(f"UPDATE daily_logs SET {', '.join(updates)} WHERE date = ?", params)
                    conn.commit()
                    if settings.get("drive_sync_url") and settings.get("drive_sync_pin"):
                        trigger_bg_drive_sync(1.5)
                anchor_str = body.get("anchor_date") or today_local_str()
                day_log = get_or_create_day_log(conn, date_str, settings)
                gravity = build_gravity_payload(settings, anchor_str)
                self._send_json(
                    {
                        "ok": True,
                        "day_log": day_log,
                        "pulse": compute_pulse(conn, anchor_str, gravity),
                        "streak": get_streak_history(conn, anchor_str, 30),
                        "missed_gap_dates": detect_missed_gap_dates(conn, anchor_str),
                    }
                )
                return

            if path == "/api/resume-clean":
                date_str = body.get("date") or today_local_str()
                missed = body.get("missed_dates") or []
                now_iso = datetime.now().isoformat(timespec="seconds")
                for md in missed:
                    if parse_ymd(str(md)):
                        conn.execute(
                            """
                            INSERT INTO daily_logs (date, level, streak_mark, updated_at)
                            VALUES (?, ?, 'R', ?)
                            ON CONFLICT(date) DO UPDATE SET
                                streak_mark = CASE WHEN streak_mark = '' THEN 'R' ELSE streak_mark END,
                                updated_at = excluded.updated_at
                            """,
                            (str(md), settings["level"], now_iso),
                        )
                conn.commit()
                gravity = build_gravity_payload(settings, date_str)
                self._send_json(
                    {
                        "ok": True,
                        "missed_gap_dates": [],
                        "streak": get_streak_history(conn, date_str, 30),
                        "pulse": compute_pulse(conn, date_str, gravity),
                    }
                )
                return

            if path == "/api/cycle":
                date_str = body.get("date") or today_local_str()
                cycle_num = int(body.get("cycle_num", 1))
                existing_row = conn.execute(
                    "SELECT * FROM schedule_cycles WHERE date = ? AND cycle_num = ?", (date_str, cycle_num)
                ).fetchone()
                ex = dict(existing_row) if existing_row else {}

                title = str(body["title"]).strip() if "title" in body else ex.get("title", "")
                track = str(body["track"]).strip() if "track" in body else ex.get("track", "")
                cmd = str(body["cmd"]).strip() if "cmd" in body else ex.get("cmd", "")
                mode = str(body["mode"]).strip().lower() if "mode" in body else ex.get("mode", "")
                actual_start = str(body["actual_start"]).strip() if "actual_start" in body else ex.get("actual_start", "")
                actual_end = str(body["actual_end"]).strip() if "actual_end" in body else ex.get("actual_end", "")
                paused_min = int(body["paused_min"]) if "paused_min" in body else int(ex.get("paused_min") or 0)
                if "add_paused_min" in body:
                    paused_min = int(ex.get("paused_min") or 0) + max(0, int(body["add_paused_min"]))
                status = str(body["status"]).strip() if "status" in body else ex.get("status", "pending")
                completed_at = now_hhmm() if status == "done" else ""

                ts_utc = now_utc_iso()
                conn.execute(
                    """
                    INSERT INTO schedule_cycles (date, cycle_num, title, track, cmd, mode, actual_start, actual_end, paused_min, status, completed_at, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(date, cycle_num) DO UPDATE SET
                        title = excluded.title,
                        track = excluded.track,
                        cmd = excluded.cmd,
                        mode = excluded.mode,
                        actual_start = excluded.actual_start,
                        actual_end = excluded.actual_end,
                        paused_min = excluded.paused_min,
                        status = excluded.status,
                        completed_at = excluded.completed_at,
                        updated_at = excluded.updated_at
                    """,
                    (date_str, cycle_num, title, track, cmd, mode, actual_start, actual_end, paused_min, status, completed_at, ts_utc),
                )
                done_cnt = conn.execute(
                    "SELECT COUNT(*) as c FROM schedule_cycles WHERE date = ? AND status = 'done'",
                    (date_str,),
                ).fetchone()["c"]
                get_or_create_day_log(conn, date_str, settings)
                conn.execute("UPDATE daily_logs SET cycles_done = ?, updated_at = ? WHERE date = ?", (done_cnt, ts_utc, date_str))
                conn.commit()
                if settings.get("drive_sync_url") and settings.get("drive_sync_pin"):
                    trigger_bg_drive_sync(1.5)

                cycles = [
                    dict(r)
                    for r in conn.execute(
                        "SELECT * FROM schedule_cycles WHERE date = ? ORDER BY cycle_num ASC", (date_str,)
                    ).fetchall()
                ]
                self._send_json({"ok": True, "cycles": cycles, "cycles_done": done_cnt})
                return

            if path == "/api/schedule-add":
                date_str = body.get("date") or today_local_str()
                title = str(body.get("title", "")).strip()
                track = str(body.get("track", "")).strip()
                cmd = str(body.get("cmd", "")).strip()
                day_log = get_or_create_day_log(conn, date_str, settings)
                lvl = LEVEL_CONFIG.get(day_log["level"], LEVEL_CONFIG["starter_6"])
                max_c = lvl["total"]
                if day_log.get("low_energy_mode"):
                    max_c = max(1, (max_c + 1) // 2)

                existing = {
                    r["cycle_num"]: dict(r)
                    for r in conn.execute("SELECT * FROM schedule_cycles WHERE date = ?", (date_str,)).fetchall()
                }
                chosen = None
                for n in range(1, max_c + 1):
                    rec = existing.get(n)
                    if not rec or (not rec["title"] and rec["status"] == "pending"):
                        chosen = n
                        break
                if chosen is None:
                    chosen = min(max_c, 12)

                conn.execute(
                    """
                    INSERT INTO schedule_cycles (date, cycle_num, title, track, cmd, status, completed_at)
                    VALUES (?, ?, ?, ?, ?, 'pending', '')
                    ON CONFLICT(date, cycle_num) DO UPDATE SET
                        title = excluded.title,
                        track = excluded.track,
                        cmd = excluded.cmd
                    """,
                    (date_str, chosen, title, track, cmd),
                )
                conn.commit()
                cycles = [
                    dict(r)
                    for r in conn.execute(
                        "SELECT * FROM schedule_cycles WHERE date = ? ORDER BY cycle_num ASC", (date_str,)
                    ).fetchall()
                ]
                self._send_json({"ok": True, "assigned_cycle": chosen, "cycles": cycles})
                return

            if path == "/api/misses":
                date_str = body.get("date") or today_local_str()
                action = body.get("action", "add")
                if action == "toggle":
                    mid = int(body.get("id", 0))
                    conn.execute(
                        "UPDATE cycle5_misses SET resolved = CASE WHEN resolved = 1 THEN 0 ELSE 1 END WHERE id = ?",
                        (mid,),
                    )
                elif action == "delete":
                    mid = int(body.get("id", 0))
                    conn.execute("DELETE FROM cycle5_misses WHERE id = ?", (mid,))
                else:
                    text = str(body.get("text", "")).strip()
                    source = str(body.get("source", "manual")).strip()
                    if text:
                        conn.execute(
                            "INSERT INTO cycle5_misses (date, text, source, resolved, created_at) VALUES (?, ?, ?, 0, ?)",
                            (date_str, text, source, datetime.now().isoformat(timespec="seconds")),
                        )
                conn.commit()
                misses = [
                    dict(r)
                    for r in conn.execute(
                        "SELECT * FROM cycle5_misses WHERE resolved = 0 OR date = ? ORDER BY resolved ASC, id DESC LIMIT 40",
                        (date_str,),
                    ).fetchall()
                ]
                self._send_json({"ok": True, "misses": misses})
                return

            if path == "/api/urges":
                date_str = body.get("date") or today_local_str()
                trigger = str(body.get("trigger_type", "Phone / Reels")).strip()
                note = str(body.get("note", "")).strip()
                conn.execute(
                    "INSERT INTO urge_tallies (date, trigger_type, note, created_at) VALUES (?, ?, ?, ?)",
                    (date_str, trigger, note, datetime.now().isoformat(timespec="seconds")),
                )
                conn.commit()
                urges_today = [
                    dict(r)
                    for r in conn.execute(
                        "SELECT * FROM urge_tallies WHERE date = ? ORDER BY id DESC", (date_str,)
                    ).fetchall()
                ]
                gravity = build_gravity_payload(settings, date_str)
                self._send_json(
                    {
                        "ok": True,
                        "urges_today": urges_today,
                        "pulse": compute_pulse(conn, date_str, gravity),
                    }
                )
                return

            self._send_json({"error": "Not found"}, 404)
        finally:
            conn.close()


def run_server(port: int = 8080):
    global SERVER_INSTANCE, SERVER_PORT
    SERVER_PORT = port
    init_db()
    # Bind to 0.0.0.0 so phone on same home router (Ethernet PC + Wi-Fi phone) can connect
    server = ThreadingHTTPServer(("0.0.0.0", port), StudyOSHandler)
    SERVER_INSTANCE = server
    print(f"Gravity Study OS v3.3 running at http://127.0.0.1:{port} (LAN: http://{get_lan_ip()}:{port})", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    p = 8080
    if len(sys.argv) > 1 and sys.argv[1].isdigit():
        p = int(sys.argv[1])
    run_server(p)
