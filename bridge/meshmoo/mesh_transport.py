"""Mesh transport: how DMs arrive and leave.

MeshCoreTransport talks to a MeshCore companion radio (USB serial, or TCP for
WiFi/Ethernet builds) through the official `meshcore` Python library. DMs are
end-to-end authenticated by the sender's Ed25519 key, so the pubkey passed to
`on_dm` is trustworthy. Channel traffic is PSK-only and is deliberately
ignored — it must never become MOO input.

FakeMeshTransport drives tests and local development without a radio.

The closed-era ECC608 attestation handshake (docs/attestation.md) belongs in
this layer: a challenge nonce is sent before the first DM is admitted, and the
response updates registry enrollment.
"""
from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable
from typing import Protocol

log = logging.getLogger(__name__)

# (pubkey_hex, text, contact_name_or_None)
OnDm = Callable[[str, str, "str | None"], Awaitable[None]]


class MeshTransport(Protocol):
    async def start(self, on_dm: OnDm) -> None: ...
    async def send_dm(self, pubkey: str, text: str) -> None: ...
    async def stop(self) -> None: ...


class MeshCoreTransport:
    def __init__(self, serial_port: str, baud: int, tcp_host: str | None = None,
                 tcp_port: int = 5000, poll_interval: float = 1.0):
        self.serial_port = serial_port
        self.baud = baud
        self.tcp_host = tcp_host
        self.tcp_port = tcp_port
        self.poll_interval = poll_interval
        self._mc = None
        self._task: asyncio.Task | None = None
        self._stopped = asyncio.Event()

    async def start(self, on_dm: OnDm) -> None:
        try:
            from meshcore import MeshCore  # optional dependency
        except ImportError as e:
            raise RuntimeError(
                "meshcore library not installed; run: pip install meshcore"
            ) from e
        if self.tcp_host:
            self._mc = await MeshCore.create_tcp(self.tcp_host, self.tcp_port)
        else:
            self._mc = await MeshCore.create_serial(self.serial_port, self.baud)
        log.info("companion radio connected; starting message pump")
        self._task = asyncio.create_task(self._pump(on_dm))

    async def _pump(self, on_dm: OnDm) -> None:
        from meshcore import EventType
        while not self._stopped.is_set():
            try:
                event = await self._mc.commands.get_msg(timeout=self.poll_interval)
            except Exception:
                log.exception("mesh poll failed; retrying")
                await asyncio.sleep(self.poll_interval)
                continue
            if event.type != EventType.CONTACT_MSG_RECV:
                continue
            payload = event.payload or {}
            prefix = str(payload.get("pubkey_prefix", "")).lower()
            text = str(payload.get("text", ""))
            if not prefix or not text:
                continue
            pubkey, name = self._resolve_contact(prefix)
            await on_dm(pubkey, text, name)

    def _resolve_contact(self, prefix: str) -> tuple[str, str | None]:
        """Map a message's pubkey prefix to the full contact key and name
        from the radio's contact list. Falls back to the prefix itself."""
        contacts = getattr(self._mc, "contacts", None) or {}
        for key, contact in contacts.items():
            if str(key).lower().startswith(prefix):
                name = getattr(contact, "name", None) or (
                    contact.get("name") if isinstance(contact, dict) else None
                )
                return str(key).lower(), name
        log.warning("unknown sender prefix %s; using prefix as key", prefix)
        return prefix, None

    async def send_dm(self, pubkey: str, text: str) -> None:
        if self._mc is None:
            return
        result = await self._mc.commands.send_msg(pubkey, text)
        log.debug("send_msg -> %s", getattr(result, "type", result))

    async def stop(self) -> None:
        self._stopped.set()
        if self._task is not None:
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass
        if self._mc is not None:
            await self._mc.disconnect()


class FakeMeshTransport:
    """In-memory mesh for tests and `--fake-mesh` local development."""

    def __init__(self):
        self.on_dm: OnDm | None = None
        self.sent: list[tuple[str, str]] = []

    async def start(self, on_dm: OnDm) -> None:
        self.on_dm = on_dm

    async def send_dm(self, pubkey: str, text: str) -> None:
        self.sent.append((pubkey, text))

    async def stop(self) -> None:
        pass

    async def inject(self, pubkey: str, text: str, name: str | None = None) -> None:
        assert self.on_dm is not None, "transport not started"
        await self.on_dm(pubkey.lower(), text, name)

    def sent_to(self, pubkey: str) -> list[str]:
        return [t for p, t in self.sent if p == pubkey.lower()]
