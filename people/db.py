"""SQLite store shared by the capture process and the web server.

people   one row per identity (auto-created as "Người lạ #id", renamed in the web UI)
events   one row per pass in front of one camera (kept forever)
faces    face crops + SFace embeddings; up to REF_LIMIT per person are references,
         copied to people/<pid>/ and kept forever, the rest expire with captures/
plates   licence plates read near a person during an event; crops kept in plates/
"""
import os
import sqlite3
import threading
from pathlib import Path

import numpy as np

ROOT = Path(__file__).parent


def _load_env():
    """Every module imports db first: load .env here so settings read at import time
    (web.CHANNELS, CHANNEL_NAMES, homewatch...) see it under systemd too. Never overrides."""
    env = ROOT / ".env"
    if env.exists():
        for line in env.read_text(encoding="utf-8").splitlines():
            if "=" in line and not line.startswith("#"):
                k, v = line.split("=", 1)
                os.environ.setdefault(k.strip(), v.strip())


_load_env()
DB_PATH = Path(os.environ.get("PM_DB") or ROOT / "people.db")  # PM_DB: e.g. an anonymised copy for screenshots
CAPTURES = ROOT / "captures"
PEOPLE_DIR = ROOT / "people"
PLATES_DIR = ROOT / "plates"
# Live view: the web touches ch<N>.want while someone watches; capture then keeps ch<N>.jpg current.
LIVE_DIR = ROOT / "live"
# Photos of a person uploaded on the web (face crops), kept forever: faces.upload is the file name here.
UPLOADS_DIR = ROOT / "uploads"
LIVE_WANT_SECONDS = 15

SCHEMA = """
CREATE TABLE IF NOT EXISTS people (
    id INTEGER PRIMARY KEY,
    name TEXT,
    apartment TEXT,
    phone TEXT,
    note TEXT,
    created TEXT NOT NULL,
    last_seen TEXT
);
CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY,
    person_id INTEGER REFERENCES people(id) ON DELETE CASCADE,
    channel INTEGER NOT NULL,
    start TEXT NOT NULL,
    end TEXT NOT NULL,
    hits INTEGER,
    approach TEXT,          -- 'toward' / 'away' / NULL: movement relative to the camera
    direction TEXT,         -- 'in' / 'out' / NULL, derived from the channel setting
    context TEXT            -- path under captures/, removed after retention
);
CREATE INDEX IF NOT EXISTS events_person_start ON events(person_id, start);
CREATE INDEX IF NOT EXISTS events_start ON events(start);
CREATE TABLE IF NOT EXISTS faces (
    id INTEGER PRIMARY KEY,
    event_id INTEGER REFERENCES events(id) ON DELETE CASCADE,
    person_id INTEGER REFERENCES people(id) ON DELETE CASCADE,
    path TEXT,              -- under captures/, NULL once pruned
    ref_path TEXT,          -- under people/, set while this face is a reference
    w INTEGER,
    score REAL,
    quality REAL,
    emb BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS faces_person ON faces(person_id);
CREATE INDEX IF NOT EXISTS faces_ref ON faces(person_id) WHERE ref_path IS NOT NULL;
CREATE TABLE IF NOT EXISTS plates (
    id INTEGER PRIMARY KEY,
    event_id INTEGER REFERENCES events(id) ON DELETE CASCADE,
    person_id INTEGER REFERENCES people(id) ON DELETE CASCADE,
    channel INTEGER,
    ts TEXT,
    text TEXT,              -- normalised, editable
    raw TEXT,               -- OCR output before normalisation
    conf REAL,
    cx INTEGER, cy INTEGER, -- plate centre in the 1920x1080 frame
    parked INTEGER DEFAULT 0, -- seen at the same spot with other people: a parked bike
    crop TEXT               -- under plates/
);
CREATE INDEX IF NOT EXISTS plates_person ON plates(person_id);
CREATE INDEX IF NOT EXISTS plates_text ON plates(text);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
"""

_local = threading.local()


def conn() -> sqlite3.Connection:
    """One connection per thread; WAL lets the capture and web processes share the file."""
    c = getattr(_local, "conn", None)
    if c is None:
        c = sqlite3.connect(DB_PATH, timeout=30)
        c.row_factory = sqlite3.Row
        c.execute("PRAGMA journal_mode=WAL")
        c.execute("PRAGMA foreign_keys=ON")
        c.executescript(SCHEMA)
        # mask/hat: face covered? 1/0, NULL = unknown (e.g. infrared). upload: see UPLOADS_DIR.
        for col in ("mask INTEGER", "hat INTEGER", "upload TEXT"):
            try:
                c.execute(f"ALTER TABLE faces ADD COLUMN {col}")
            except sqlite3.OperationalError:
                pass
        # people.kind: NULL = a person (found by face), 'bird' = the parrot watched by the bird service.
        try:
            c.execute("ALTER TABLE people ADD COLUMN kind TEXT")
        except sqlite3.OperationalError:
            pass
        _local.conn = c
    return c


def emb_to_blob(v) -> bytes:
    return np.asarray(v, dtype=np.float32).tobytes()


def blob_to_emb(b) -> np.ndarray:
    return np.frombuffer(b, dtype=np.float32)


def get_setting(key, default=None):
    row = conn().execute("SELECT value FROM settings WHERE key=?", (key,)).fetchone()
    return row["value"] if row else default


def set_setting(key, value):
    c = conn()
    c.execute("INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", (key, value))
    c.commit()


def watch_ids():
    """People watched closely (Telegram on every appearance): set on the web page /watch,
    WATCH_PEOPLE in .env until the page is first used."""
    v = get_setting("watch_people")
    if v is None:
        v = os.environ.get("WATCH_PEOPLE", "")
    return [int(x) for x in v.split(",") if x.strip().isdigit()]


def set_watch(pid, on):
    ids = [i for i in watch_ids() if i != pid] + ([pid] if on else [])
    set_setting("watch_people", ",".join(map(str, ids)))


def work_hours():
    """WORK_HOURS, e.g. "06:00-20:00": arrivals count from its start; sightings outside it are after hours."""
    v = os.environ.get("WORK_HOURS", "")
    return tuple(v.split("-")) if v else ("00:00", "24:00")


def display_name(row) -> str:
    # UNNAMED_LABEL: the office calls them "Chưa rõ" — an unnamed face there is a colleague, not a stranger.
    return row["name"] or f"{os.environ.get('UNNAMED_LABEL', 'Người lạ')} #{row['id']}"
