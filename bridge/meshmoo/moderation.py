"""Moderator commands, accepted over mesh DMs from moderator pubkeys.

Enforcement needs no MOO wizard powers: the bridge owns the sessions, so
kick = close the session, ban = close + refuse future logins, gag = drop the
user's outbound lines. MOO-side @toad/@newt still work for wizards, but for
mesh users moderators should use these commands so the registry (the identity
layer) stays in sync with the world.
"""
from __future__ import annotations

import time

from .registry import ACTIVE, BANNED, GAGGED, Registry

HELP = (
    "Moderator commands:\n"
    "!who — list known identities\n"
    "!status <target> — detail for one identity\n"
    "!kick <target> — disconnect now (may reconnect)\n"
    "!gag / !ungag <target> — silence / unsilence\n"
    "!ban <target> [reason] — close session and refuse future logins\n"
    "!unban <target> — lift a ban\n"
    "Targets: character name, pubkey, or unique pubkey prefix."
)


class Moderator:
    def __init__(self, registry: Registry, sessions: dict):
        self.registry = registry
        self.sessions = sessions  # pubkey -> UserSession

    async def execute(self, moderator: str, text: str) -> str:
        parts = text.strip().split()
        if not parts or not parts[0].startswith("!"):
            return "Not a command. Try !help."
        verb = parts[0][1:].lower()
        args = parts[1:]
        if verb == "help":
            return HELP
        if verb == "who":
            return self._who()
        if verb in {"status", "kick", "gag", "ungag", "ban", "unban"}:
            if not args:
                return f"Usage: !{verb} <target>"
            identity = self.registry.resolve(args[0])
            if identity is None:
                return f"No unique identity matches {args[0]!r}."
            reason = " ".join(args[1:]) if len(args) > 1 else None
            return await self._act(verb, identity, moderator, reason)
        return f"Unknown command !{verb}. Try !help."

    async def _act(self, verb, identity, moderator: str, reason: str | None) -> str:
        name = identity.display_name
        key = identity.short_key
        if verb == "status":
            seen = time.strftime("%Y-%m-%d %H:%M", time.localtime(identity.last_seen))
            enrolled = "enrolled" if identity.enrolled else "open-era"
            return (
                f"{name} ({key}) — {identity.status}, {enrolled}, last seen {seen}"
                + (f", banned by {identity.banned_by[:12]}: {identity.note}"
                   if identity.status == BANNED else "")
            )
        if verb == "kick":
            await self._close_session(identity.pubkey, "Kicked by a moderator.")
            return f"Kicked {name} ({key}). They may reconnect."
        if verb == "gag":
            self.registry.set_status(identity.pubkey, GAGGED)
            return f"Gagged {name} ({key})."
        if verb == "ungag":
            self.registry.set_status(identity.pubkey, ACTIVE)
            return f"Ungagged {name} ({key})."
        if verb == "ban":
            self.registry.set_status(identity.pubkey, BANNED, by=moderator, note=reason)
            await self._close_session(identity.pubkey, "You have been banned from this MOO.")
            return f"Banned {name} ({key})" + (f": {reason}" if reason else ".")
        if verb == "unban":
            self.registry.set_status(identity.pubkey, ACTIVE)
            return f"Unbanned {name} ({key}). They may reconnect."
        return f"Unknown command !{verb}."

    def _who(self) -> str:
        identities = self.registry.list_all()
        if not identities:
            return "No identities seen yet."
        lines = []
        for i in identities[:20]:
            online = "online" if i.pubkey in self.sessions and getattr(
                self.sessions[i.pubkey], "moo", None) else "offline"
            lines.append(f"{i.display_name} ({i.short_key}) {i.status} {online}")
        more = f" …and {len(identities) - 20} more" if len(identities) > 20 else ""
        return "\n".join(lines) + more

    async def _close_session(self, pubkey: str, message: str) -> None:
        session = self.sessions.get(pubkey)
        if session is not None:
            await session.close(message)
            self.sessions.pop(pubkey, None)
