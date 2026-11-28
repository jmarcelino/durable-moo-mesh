"""Prepare MOO output for the air: strip ANSI, word-wrap to radio size."""
from __future__ import annotations

import re

ANSI_RE = re.compile(r"\x1b\[[0-9;:]*[A-Za-z]")
CONTROL_RE = re.compile(r"[\x00-\x08\x0b-\x1f]")


def sanitize(text: str) -> str:
    text = ANSI_RE.sub("", text)
    text = CONTROL_RE.sub("", text)
    return text.replace("\r\n", "\n").replace("\r", "\n")


def _wrap_line(line: str, limit: int) -> list[str]:
    """Word-wrap one logical line; hard-split words longer than the limit."""
    if len(line) <= limit:
        return [line] if line else []
    pieces: list[str] = []
    current = ""
    for word in line.split(" "):
        while len(word) > limit:
            if current:
                pieces.append(current)
                current = ""
            pieces.append(word[:limit])
            word = word[limit:]
        candidate = f"{current} {word}" if current else word
        if len(candidate) <= limit:
            current = candidate
        else:
            if current:
                pieces.append(current)
            current = word
    if current:
        pieces.append(current)
    return pieces


def chunk_text(text: str, limit: int = 140) -> list[str]:
    """Split arbitrary MOO output into radio-sized chunks, one per line of
    wrapped text. Empty output yields no chunks."""
    chunks: list[str] = []
    for line in sanitize(text).split("\n"):
        chunks.extend(_wrap_line(line.rstrip(), limit))
    return [c for c in chunks if c.strip()]
