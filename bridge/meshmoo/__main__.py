"""CLI entry point.

Real radio:   python -m meshmoo --serial /dev/ttyUSB0 --moo-host moo.example.com
TCP radio:    python -m meshmoo --tcp 192.168.1.100 --moo-host moo.example.com
Local dev:    python -m meshmoo --fake-mesh   (type mesh DMs on stdin)
"""
from __future__ import annotations

import argparse
import asyncio
import logging

from .bridge import Bridge
from .config import Config
from .mesh_transport import FakeMeshTransport, MeshCoreTransport
from .registry import Registry

DEFAULT_TESTER = "f" * 64


async def _stdin_repl(fake: FakeMeshTransport, moderator: str) -> None:
    """Drive the fake mesh from stdin. `#as <hex>` switches the sender."""
    current = DEFAULT_TESTER
    loop = asyncio.get_running_loop()
    print(f"fake mesh: you are {current[:12]}… (type lines, '#as <hex>' to switch)")
    while True:
        line = await loop.run_in_executor(None, input, "mesh> ")
        if line.startswith("#as "):
            current = line[4:].strip().lower().ljust(64, "0")[:64]
            print(f"fake mesh: now sending as {current[:12]}…")
            continue
        await fake.inject(current, line, name="Tester")


def main() -> None:
    parser = argparse.ArgumentParser(prog="meshmoo", description=__doc__)
    parser.add_argument("--moo-host", default=None)
    parser.add_argument("--moo-port", type=int, default=None)
    parser.add_argument("--serial", default=None, help="companion radio serial port")
    parser.add_argument("--baud", type=int, default=None)
    parser.add_argument("--tcp", default=None, help="companion radio TCP host")
    parser.add_argument("--policy", choices=["open", "closed"], default=None)
    parser.add_argument("--moderator", action="append", default=[],
                        help="moderator pubkey (repeatable)")
    parser.add_argument("--db", default=None)
    parser.add_argument("--fake-mesh", action="store_true",
                        help="no radio; drive the bridge from stdin")
    parser.add_argument("--verbose", action="store_true")
    args = parser.parse_args()

    logging.basicConfig(
        level=logging.DEBUG if args.verbose else logging.INFO,
        format="%(asctime)s %(name)s %(levelname)s %(message)s",
    )

    config = Config.from_env()
    if args.moo_host:
        config.moo_host = args.moo_host
    if args.moo_port:
        config.moo_port = args.moo_port
    if args.serial:
        config.serial_port = args.serial
    if args.baud:
        config.serial_baud = args.baud
    if args.tcp:
        config.tcp_host = args.tcp
    if args.policy:
        config.policy = args.policy
    config.moderators |= {m.strip().lower() for m in args.moderator}
    if args.db:
        config.db_path = args.db

    registry = Registry(config.db_path)
    if args.fake_mesh:
        transport = FakeMeshTransport()
    else:
        transport = MeshCoreTransport(
            config.serial_port, config.serial_baud, config.tcp_host, config.tcp_port
        )
    bridge = Bridge(config, registry, transport)

    async def run() -> None:
        await bridge.transport.start(bridge._on_dm)
        logging.getLogger(__name__).info(
            "bridge up: policy=%s, MOO at %s:%s",
            config.policy, config.moo_host, config.moo_port,
        )
        if isinstance(transport, FakeMeshTransport):
            moderator = next(iter(config.moderators), "e" * 64)
            print(f"fake mesh: moderator key is {moderator[:12]}…")
            await _stdin_repl(transport, moderator)
        else:
            await asyncio.Event().wait()

    try:
        asyncio.run(run())
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
