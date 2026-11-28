# meshmoo — MeshCore ↔ Durable MOO bridge

Lets MeshCore mesh participants play in the MOO side by side with telnet and
web users. Each mesh identity (Ed25519 pubkey) gets its own MOO character and
its own telnet session; the MOO cannot tell a mesh user from any other telnet
client.

```
MeshCore user ──LoRa──> companion radio ──serial/TCP──> meshmoo bridge
                                                            │ 1 telnet session per user
                                                            ▼
                                            Durable MOO (moo.example.com:7777)
```

Design constraints (open/closed eras, pubkey registry, moderation model,
ECC608 attestation) are in [../docs/attestation.md](../docs/attestation.md).

## Run it

Requires Python 3.11+.

```sh
pip install -r requirements.txt          # the official meshcore library
python -m meshmoo --serial /dev/ttyUSB0 --moo-host 127.0.0.1 \
    --moderator <your-64-hex-pubkey>
```

WiFi/Ethernet companion radios: `--tcp 192.168.1.100` instead of `--serial`.
All flags also have env-var equivalents (`MESHMOO_MOO_HOST`,
`MESHMOO_MODERATORS`, `MESHMOO_POLICY`, …, see `meshmoo/config.py`).

Local development without a radio (talks to a real MOO, fakes the mesh on
stdin):

```sh
python -m meshmoo --fake-mesh
mesh> look
mesh> say hello from the fake mesh
mesh> #as cdcdcdcd…      # switch sender identity
```

## How it plays

- First DM from an unknown pubkey auto-provisions a MOO character named after
  the mesh contact name (sanitized, suffixed on collision). The character is
  permanently bound to the pubkey; the bridge-managed password lives in the
  registry. Reconnects use `connect`, never a second `create`.
- MOO output is ANSI-stripped, word-wrapped to 140 characters, and paced
  (`MESHMOO_SEND_INTERVAL`, default 1.5 s between sends). Long output stops
  after 3 lines with `(N more line(s) — reply 'more')`.
- Radio drops don't kill the MOO session; the bridge reconnects lazily on the
  user's next line.

## Moderation

From a moderator pubkey's radio:

```
!who                    !status <target>
!kick <target>          !gag / !ungag <target>
!ban <target> [reason]  !unban <target>
```

Targets resolve by character name, full pubkey, or unique prefix. Enforcement
is at the identity layer: ban closes the session and the bridge refuses all
future logins from that pubkey — nothing reaches the MOO or burns world-side
resources. MOO wizard `@toad`/`@newt` still work for telnet/web users; for
mesh users, use the bot commands so the registry stays in sync.

## Open → closed eras

`--policy open` (default) admits every non-banned pubkey. `--policy closed`
admits only identities with `enrolled = 1` in the registry — which today can
only be set by provisioning tooling, since the ECC608 challenge-response
handshake is deliberately stubbed (`meshmoo/identity.py` is the seam where it
plugs in; see docs/attestation.md). The schema already carries
`ecc_pubkey`, `cert`, `network`, and `permissions`.

## Tests

```sh
python -m unittest discover -v
```

27 tests, no radio and no pip installs needed: registry, chunker, moderation,
and a full integration suite running the bridge between a fake mesh and a
fake line-oriented MOO TCP server.

## Known prototype limitations

- Login success detection is marker-based (matches LambdaCore failure
  phrases); a MOO with player creation disabled will look like a successful
  login until the first command fails.
- MOO echo: if the world echoes input lines, users will see their own lines
  relayed back (and a login echo would expose the bridge-managed password to
  that user's own radio only).
- The meshcore contact-name resolution depends on the radio having the sender
  in its contact list; unknown senders get a `mesh-<prefix>` name.
- In-world moderation (`tell bridge-bot …`) is a follow-up; today moderation
  commands only arrive over the mesh.
- One bridge = one radio; airtime, not CPU, is the scaling limit.
