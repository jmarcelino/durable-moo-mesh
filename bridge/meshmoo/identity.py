"""Admission policy: who may play, per era.

The open era admits any non-banned pubkey. The closed era additionally
requires enrollment: a CA-signed certificate binding the mesh identity to a
known ATECC608A hardware key, proven by challenge-response at the transport
layer (see docs/attestation.md). The provider interface is the seam where the
ECC608 handshake plugs in later.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Protocol

from .registry import BANNED, Identity


@dataclass
class Admission:
    allowed: bool
    reason: str = ""


class IdentityProvider(Protocol):
    name: str

    async def admit(self, identity: Identity) -> Admission: ...


class OpenIdentityProvider:
    """Open era: every mesh identity may play unless banned."""

    name = "open"

    async def admit(self, identity: Identity) -> Admission:
        if identity.status == BANNED:
            return Admission(False, "banned")
        return Admission(True)


class AttestedIdentityProvider(OpenIdentityProvider):
    """Closed era: only radios enrolled against a known ATECC608A key.

    NOTE: the hardware challenge-response handshake is not implemented yet
    (docs/attestation.md). Until it is, `enrolled` rows can only be created by
    provisioning tooling writing directly to the registry.
    """

    name = "closed"

    async def admit(self, identity: Identity) -> Admission:
        base = await super().admit(identity)
        if not base.allowed:
            return base
        if not identity.enrolled:
            return Admission(False, "not enrolled")
        return Admission(True)


def provider_for_policy(policy: str) -> IdentityProvider:
    if policy == "open":
        return OpenIdentityProvider()
    if policy == "closed":
        return AttestedIdentityProvider()
    raise ValueError(f"unknown policy {policy!r} (expected 'open' or 'closed')")
