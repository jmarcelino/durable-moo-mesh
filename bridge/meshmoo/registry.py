"""Pubkey registry: the bridge's identity authority and moderation ledger.

One row per MeshCore identity. The MOO moderates characters; this table
moderates identities. See docs/attestation.md for the design.
"""
from __future__ import annotations

import secrets
import sqlite3
import time
from dataclasses import dataclass

ACTIVE = "active"
GAGGED = "gagged"
NEWTED = "newted"
BANNED = "banned"
STATUSES = {ACTIVE, GAGGED, NEWTED, BANNED}

SCHEMA = """
CREATE TABLE IF NOT EXISTS identities (
  pubkey         TEXT PRIMARY KEY,
  character_name TEXT,
  password       TEXT,
  first_seen     REAL NOT NULL,
  last_seen      REAL NOT NULL,
  status         TEXT NOT NULL DEFAULT 'active',
  banned_by      TEXT,
  banned_at      REAL,
  note           TEXT,
  enrolled       INTEGER NOT NULL DEFAULT 0,
  ecc_pubkey     TEXT,
  cert           TEXT,
  network        TEXT,
  permissions    TEXT
);
"""


@dataclass
class Identity:
    pubkey: str
    character_name: str | None
    password: str | None
    first_seen: float
    last_seen: float
    status: str
    enrolled: bool
    banned_by: str | None = None
    banned_at: float | None = None
    note: str | None = None
    ecc_pubkey: str | None = None
    cert: str | None = None
    network: str | None = None
    permissions: str | None = None

    @property
    def short_key(self) -> str:
        return self.pubkey[:12]

    @property
    def display_name(self) -> str:
        return self.character_name or f"mesh-{self.short_key}"


class Registry:
    def __init__(self, db_path: str = ":memory:"):
        self.db = sqlite3.connect(db_path)
        self.db.row_factory = sqlite3.Row
        self.db.executescript(SCHEMA)

    def close(self) -> None:
        self.db.close()

    def _row_to_identity(self, row: sqlite3.Row) -> Identity:
        return Identity(
            pubkey=row["pubkey"],
            character_name=row["character_name"],
            password=row["password"],
            first_seen=row["first_seen"],
            last_seen=row["last_seen"],
            status=row["status"],
            enrolled=bool(row["enrolled"]),
            banned_by=row["banned_by"],
            banned_at=row["banned_at"],
            note=row["note"],
            ecc_pubkey=row["ecc_pubkey"],
            cert=row["cert"],
            network=row["network"],
            permissions=row["permissions"],
        )

    def get(self, pubkey: str) -> Identity | None:
        row = self.db.execute(
            "SELECT * FROM identities WHERE pubkey = ?", (pubkey,)
        ).fetchone()
        return self._row_to_identity(row) if row else None

    def ensure(self, pubkey: str) -> Identity:
        """Return the identity, creating it (with a bridge-managed MOO
        password) on first contact."""
        existing = self.get(pubkey)
        if existing:
            return existing
        now = time.time()
        self.db.execute(
            "INSERT INTO identities (pubkey, password, first_seen, last_seen)"
            " VALUES (?, ?, ?, ?)",
            (pubkey, secrets.token_urlsafe(12), now, now),
        )
        self.db.commit()
        return self.get(pubkey)  # type: ignore[return-value]

    def touch(self, pubkey: str) -> None:
        self.db.execute(
            "UPDATE identities SET last_seen = ? WHERE pubkey = ?",
            (time.time(), pubkey),
        )
        self.db.commit()

    def bind_character(self, pubkey: str, character_name: str) -> None:
        self.db.execute(
            "UPDATE identities SET character_name = ? WHERE pubkey = ?",
            (character_name, pubkey),
        )
        self.db.commit()

    def set_status(
        self, pubkey: str, status: str, by: str | None = None, note: str | None = None
    ) -> None:
        if status not in STATUSES:
            raise ValueError(f"unknown status {status!r}")
        if status == BANNED:
            self.db.execute(
                "UPDATE identities SET status = ?, banned_by = ?, banned_at = ?,"
                " note = ? WHERE pubkey = ?",
                (status, by, time.time(), note, pubkey),
            )
        else:
            self.db.execute(
                "UPDATE identities SET status = ? WHERE pubkey = ?", (status, pubkey)
            )
        self.db.commit()

    def set_enrollment(
        self,
        pubkey: str,
        ecc_pubkey: str,
        cert: str,
        network: str | None = None,
        permissions: str | None = None,
    ) -> None:
        """Closed-era enrollment: bind a CA-issued hardware certificate."""
        self.db.execute(
            "UPDATE identities SET enrolled = 1, ecc_pubkey = ?, cert = ?,"
            " network = ?, permissions = ? WHERE pubkey = ?",
            (ecc_pubkey, cert, network, permissions, pubkey),
        )
        self.db.commit()

    def list_all(self) -> list[Identity]:
        rows = self.db.execute(
            "SELECT * FROM identities ORDER BY last_seen DESC"
        ).fetchall()
        return [self._row_to_identity(r) for r in rows]

    def resolve(self, target: str) -> Identity | None:
        """Resolve a moderator target: full pubkey, pubkey prefix, or
        character name (case-insensitive)."""
        target = target.strip()
        exact = self.get(target.lower())
        if exact:
            return exact
        rows = self.list_all()
        by_name = [r for r in rows if (r.character_name or "").lower() == target.lower()]
        if len(by_name) == 1:
            return by_name[0]
        by_prefix = [r for r in rows if r.pubkey.startswith(target.lower())]
        if len(by_prefix) == 1:
            return by_prefix[0]
        return None
