# MeshCore bridge: identity, moderation, and hardware attestation

Design constraints agreed with the project owner. The bridge is built for the
**open era** now; everything below is schema- and module-level preparation so
the **closed era** is a policy flip, not a rewrite.

## Eras

- **Open (now):** any MeshCore pubkey that DMs the bridge gets an
  auto-provisioned MOO guest character. `enrolled = 0`.
- **Closed (later):** only radios whose identity is bound to a known
  ATECC608A hardware key are admitted. Unknown keys get a polite rejection DM.
  Open-era keys are grandfathered, invited to enroll, or wiped — a data
  decision, not a code change.

## Registry (bridge-side, single source of truth)

One row per mesh identity:

| field | open era | closed era |
|---|---|---|
| `pubkey` (Ed25519, hex, PK) | identity | identity |
| `character_name`, `objid` | bound MOO character | same |
| `first_seen`, `last_seen` | audit | audit |
| `status` (active/gagged/newted/banned) | moderation | moderation |
| `banned_by`, `banned_at`, `note` | moderation trail | moderation trail |
| `enrolled` (bool) | always 0 | gate |
| `ecc_pubkey` (P-256), `cert` | null | CA-issued binding certificate |
| `network`, `permissions` | null | from certificate |

## Moderation model

MOO moderates *characters* (`@boot`, `@newt`, `@toad`, `@gag` — all present and
working in the Wasm port; `@boot` reaches `moo_host_close` → session close).
The bridge moderates *identities* (pubkeys). Enforcement needs no wizard
powers: the bridge owns the sessions, so kick = close session, ban = close +
refuse future logins, gag = filter outbound lines. A bridge-bot character
accepts moderator commands from both worlds (`!ban` from moderator pubkeys on
the mesh, `tell bridge-bot ban <name>` in-world). Convention: for mesh users,
moderators use the bot, not raw `@toad`, so MOO actions are mirrored into the
registry.

DMs only. Channel messages are PSK-authenticated and spoofable; never admit
them as MOO input.

## Hardware attestation (closed era, deferred)

Per-device: ATECC608A P-256 key (hardware, non-exportable) bound by a
CA-signed certificate to the MCU's Ed25519 MeshCore identity. The chip
**cannot** hold the mesh identity itself (P-256 only, no Ed25519/X25519) —
this is attestation and binding, not native hardware identity. Native
Ed25519 secure-element identity ("Option B") is a protocol fork; out of scope,
but the identity layer must stay abstract enough to allow it later.

Admission = challenge-response, never a static certificate in an advert:

1. Node adverts normally (Ed25519).
2. Bridge sends a fresh nonce.
3. MCU asks the ECC608 to sign the nonce (P-256 ECDSA).
4. Bridge verifies signature, certificate chain, network ID, permissions,
   revocation.
5. Admission is bound to the session, not a forwarded `authenticated` flag;
   the bridge must distinguish the authenticated sender from repeaters.

This closes the identity-cloning hole (an extracted Ed25519 key on a chipless
radio cannot produce fresh ECC608 signatures). Residual honesty: a genuine
provisioned radio can still misbehave — that is what revocation is for — and a
bridge can only police what crosses it; local mesh traffic that bypasses the
bridge is out of scope by definition.

Trust model: **central CA, offline verification**. Bridges carry the CA public
key and a revocation list and verify certificates without contacting the
provisioning service — essential, because field bridges may themselves be
intermittently connected. Supports multiple independent meshes sharing one
manufacturing process.

## Open hardware question (check before firmware)

Existing ATECC608A-MAHDA-T inventory comes from Helium gateways: config/data
zones may be irreversibly locked with the Helium provisioning (key in slot 0).
If locked, the chip cannot be re-provisioned — but it does not need to be: use
the slot-0 key as-is, and the manufacturing pubkey list becomes the hardware
allowlist. Verify early, on real hardware, that ECDSA sign-external works
under the locked Helium config.
