"""Per-user session: one mesh identity <-> one MOO character.

Handles lazy MOO login (auto-provisioning a character on first contact),
gag filtering, and airtime shaping: MOO output is chunked and paced, with a
"more" pager so a room description never becomes a radio flood.
"""
from __future__ import annotations

import asyncio
import logging
import re
from collections.abc import Awaitable, Callable

from .chunker import chunk_text
from .config import Config
from .moo_client import MooClient
from .registry import GAGGED, Registry

log = logging.getLogger(__name__)

MooFactory = Callable[[Callable[[str], Awaitable[None]], Callable[[], Awaitable[None]]], MooClient]
SendDm = Callable[[str, str], Awaitable[None]]

_NAME_RE = re.compile(r"[^A-Za-z0-9]")


def moo_name(contact_name: str | None, pubkey: str) -> str:
    """Derive a MOO-safe character name from a mesh contact name."""
    base = _NAME_RE.sub("", contact_name or "")
    if len(base) < 3:
        base = f"Mesh{pubkey[:4]}"
    return base[:16].capitalize()


class UserSession:
    def __init__(
        self,
        pubkey: str,
        registry: Registry,
        config: Config,
        moo_factory: MooFactory,
        send_dm: SendDm,
    ):
        self.pubkey = pubkey
        self.registry = registry
        self.config = config
        self.moo_factory = moo_factory
        self.send_dm = send_dm
        self.moo: MooClient | None = None
        self.pager: list[str] = []
        self._flush_lock = asyncio.Lock()
        self._gag_notice_sent = False
        self._disconnect_notified = False

    async def handle_input(self, text: str, desired_name: str | None = None) -> None:
        text = text.strip()
        if not text:
            return
        if text.lower() == "more":
            await self._flush()
            return
        identity = self.registry.get(self.pubkey)
        if identity and identity.status == GAGGED:
            if not self._gag_notice_sent:
                await self._send("You are gagged; your lines are not being delivered.")
                self._gag_notice_sent = True
            return
        self._gag_notice_sent = False
        if not await self._ensure_connected(identity, desired_name):
            return
        assert self.moo is not None
        try:
            self.moo.send_line(text)
        except ConnectionError:
            await self._drop_moo()
            await self._send("*** Lost the MOO connection; that line was not delivered. Send again to reconnect.")

    async def close(self, reason: str | None = None) -> None:
        if reason:
            await self._send(f"*** {reason}")
        await self._drop_moo()

    # -- MOO side -----------------------------------------------------------

    async def _ensure_connected(self, identity, desired_name: str | None) -> bool:
        if self.moo is not None and self.moo.connected:
            return True
        if identity is None or identity.password is None:
            log.error("session for unregistered pubkey %s", self.pubkey[:12])
            return False
        first_contact = identity.character_name is None
        candidate = identity.character_name or moo_name(desired_name, self.pubkey)
        moo = self.moo_factory(self._on_moo_output, self._on_moo_close)
        try:
            await moo.connect()
        except OSError:
            await self._send("*** The MOO is unreachable right now; try again later.")
            return False
        ok, final_name = await moo.login(candidate, identity.password, create=first_contact)
        if not ok:
            await moo.close()
            await self._send("*** The world refused the login; a moderator may have newted this character.")
            return False
        if first_contact:
            self.registry.bind_character(self.pubkey, final_name)
            await self._send(
                f"*** Welcome to the MOO, {final_name}. This character is now bound to your radio key."
            )
        self.moo = moo
        self._disconnect_notified = False
        return True

    async def _drop_moo(self) -> None:
        moo, self.moo = self.moo, None
        if moo is not None:
            await moo.close()

    async def _on_moo_output(self, text: str) -> None:
        chunks = chunk_text(text, self.config.chunk_size)
        if not chunks:
            return
        self.pager.extend(chunks)
        await self._flush()

    async def _on_moo_close(self) -> None:
        if self.moo is not None and not self._disconnect_notified:
            self._disconnect_notified = True
            await self._send("*** Disconnected from the MOO. Send anything to reconnect.")
        self.moo = None

    # -- Mesh side ----------------------------------------------------------

    async def _flush(self) -> None:
        async with self._flush_lock:
            sent = 0
            while self.pager and sent < max(1, self.config.burst_lines):
                await self._send(self.pager.pop(0))
                sent += 1
            if self.pager:
                await self._send(f"({len(self.pager)} more line(s) — reply 'more')")

    async def _send(self, text: str) -> None:
        await self.send_dm(self.pubkey, text)
        if self.config.send_interval > 0:
            await asyncio.sleep(self.config.send_interval)
