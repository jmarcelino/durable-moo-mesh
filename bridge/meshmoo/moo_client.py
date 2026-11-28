"""Async telnet client for the Durable MOO TCP ingress.

The MOO side is line-oriented text (see src/telnet.ts in the Worker repo):
we send one line per command and receive a byte stream of world output.
"""
from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable

log = logging.getLogger(__name__)

FAILURE_MARKERS = (
    "either that player does not exist",
    "invalid password",
    "sorry,",
)
NAME_TAKEN_MARKERS = ("already in use", "already exists", "name is taken")

OnOutput = Callable[[str], Awaitable[None]]
OnClose = Callable[[], Awaitable[None]]


class MooClient:
    def __init__(
        self,
        host: str,
        port: int,
        on_output: OnOutput,
        on_close: OnClose,
        login_grace: float = 2.0,
    ):
        self.host = host
        self.port = port
        self.on_output = on_output
        self.on_close = on_close
        self.login_grace = login_grace
        self.connected = False
        self._reader: asyncio.StreamReader | None = None
        self._writer: asyncio.StreamWriter | None = None
        self._task: asyncio.Task | None = None
        self._login_buffer: list[str] | None = None

    async def connect(self) -> None:
        self._reader, self._writer = await asyncio.open_connection(self.host, self.port)
        self.connected = True
        self._task = asyncio.create_task(self._read_loop())

    async def login(self, name: str, password: str, create: bool) -> tuple[bool, str]:
        """Log in. With create=True (first contact), try `create`, retrying
        with suffixed names on collisions. Returns (success, final_name).

        Detection is marker-based: LambdaCore failures contain known phrases;
        anything else within the grace window counts as success.
        """
        candidates = [name] + [f"{name}{n}" for n in range(2, 7)] if create else [name]
        for candidate in candidates:
            self._login_buffer = []
            verb = "create" if create else "connect"
            self.send_line(f"{verb} {candidate} {password}")
            await asyncio.sleep(self.login_grace)
            answered = " ".join(self._login_buffer).lower()
            self._login_buffer = None
            if create and any(m in answered for m in NAME_TAKEN_MARKERS):
                log.info("MOO name %r taken, trying next candidate", candidate)
                continue
            if any(m in answered for m in FAILURE_MARKERS):
                log.warning("MOO login failed for %r: %s", candidate, answered[:200])
                return False, candidate
            return True, candidate
        return False, name

    def send_line(self, line: str) -> None:
        if not self.connected or self._writer is None:
            raise ConnectionError("not connected to the MOO")
        # Never emit a 0xFF byte: the MOO's telnet filter would eat it and
        # the following byte(s) as an IAC negotiation.
        self._writer.write(line.encode("utf-8", "replace").replace(b"\xff", b"?") + b"\r\n")

    async def close(self) -> None:
        self.connected = False
        if self._writer is not None:
            try:
                self._writer.close()
                await self._writer.wait_closed()
            except (OSError, RuntimeError):
                pass
        if self._task is not None:
            self._task.cancel()
            try:
                await self._task
            except (asyncio.CancelledError, OSError):
                pass

    async def _read_loop(self) -> None:
        assert self._reader is not None
        try:
            while True:
                data = await self._reader.read(4096)
                if not data:
                    break
                text = data.decode("utf-8", "replace")
                if self._login_buffer is not None:
                    self._login_buffer.append(text)
                await self.on_output(text)
        except (OSError, asyncio.CancelledError):
            pass
        finally:
            was_connected = self.connected
            self.connected = False
            if was_connected:
                await self.on_close()
