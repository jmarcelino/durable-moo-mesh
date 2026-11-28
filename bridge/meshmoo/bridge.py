"""The bridge orchestrator: routes mesh DMs to per-user MOO sessions."""
from __future__ import annotations

import asyncio
import logging

from .config import Config
from .identity import provider_for_policy
from .mesh_transport import MeshTransport
from .moderation import Moderator
from .moo_client import MooClient
from .registry import Registry
from .session import UserSession

log = logging.getLogger(__name__)

REJECTIONS = {
    "banned": "*** You are banned from this MOO.",
    "not enrolled": "*** This MOO now requires an enrolled radio. See the network operator.",
}


class Bridge:
    def __init__(self, config: Config, registry: Registry, transport: MeshTransport):
        self.config = config
        self.registry = registry
        self.transport = transport
        self.provider = provider_for_policy(config.policy)
        self.sessions: dict[str, UserSession] = {}
        self.moderator = Moderator(registry, self.sessions)

    def _moo_factory(self, on_output, on_close) -> MooClient:
        return MooClient(
            self.config.moo_host,
            self.config.moo_port,
            on_output,
            on_close,
            login_grace=self.config.login_grace,
        )

    async def run(self) -> None:
        await self.transport.start(self._on_dm)
        log.info(
            "bridge up: policy=%s, MOO at %s:%s",
            self.config.policy, self.config.moo_host, self.config.moo_port,
        )
        await asyncio.Event().wait()  # run until cancelled

    async def stop(self) -> None:
        for session in list(self.sessions.values()):
            await session.close()
        self.sessions.clear()
        await self.transport.stop()

    async def _on_dm(self, pubkey: str, text: str, contact_name: str | None) -> None:
        pubkey = pubkey.lower()
        identity = self.registry.ensure(pubkey)
        self.registry.touch(pubkey)
        log.info("dm from %s (%s): %r", identity.display_name, pubkey[:12], text[:60])

        if text.strip().startswith("!"):
            if pubkey in self.config.moderators:
                reply = await self.moderator.execute(pubkey, text)
            else:
                reply = "Moderator commands are not available to you."
            await self.transport.send_dm(pubkey, reply)
            return

        admission = await self.provider.admit(identity)
        if not admission.allowed:
            await self.transport.send_dm(
                pubkey, REJECTIONS.get(admission.reason, "*** Admission refused.")
            )
            return

        session = self.sessions.get(pubkey)
        if session is None:
            session = UserSession(
                pubkey, self.registry, self.config, self._moo_factory,
                self.transport.send_dm,
            )
            self.sessions[pubkey] = session
        await session.handle_input(text, desired_name=contact_name)
