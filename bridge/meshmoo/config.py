"""Bridge configuration, from dataclass defaults or environment variables."""
from __future__ import annotations

import os
from dataclasses import dataclass, field


@dataclass
class Config:
    # MOO side
    moo_host: str = "127.0.0.1"
    moo_port: int = 7777
    login_grace: float = 2.0  # seconds to wait for the world to answer login

    # Mesh side
    serial_port: str = "/dev/ttyUSB0"
    serial_baud: int = 115200
    tcp_host: str | None = None  # if set, use a WiFi/TCP companion radio instead
    tcp_port: int = 5000

    # Policy: "open" (any pubkey may play) or "closed" (enrolled radios only)
    policy: str = "open"
    moderators: set[str] = field(default_factory=set)  # full pubkey hex strings

    # Registry database
    db_path: str = "bridge.db"

    # Airtime shaping: LoRa is slow and duty-cycle limited. Never burst a
    # whole MOO room description down the radio.
    chunk_size: int = 140       # max characters per mesh message
    burst_lines: int = 3        # chunks sent before the pager stops for "more"
    send_interval: float = 1.5  # minimum seconds between outbound mesh sends

    @classmethod
    def from_env(cls) -> "Config":
        moderators = {
            m.strip().lower()
            for m in os.environ.get("MESHMOO_MODERATORS", "").split(",")
            if m.strip()
        }
        return cls(
            moo_host=os.environ.get("MESHMOO_MOO_HOST", "127.0.0.1"),
            moo_port=int(os.environ.get("MESHMOO_MOO_PORT", "7777")),
            serial_port=os.environ.get("MESHMOO_SERIAL", "/dev/ttyUSB0"),
            serial_baud=int(os.environ.get("MESHMOO_BAUD", "115200")),
            tcp_host=os.environ.get("MESHMOO_TCP") or None,
            tcp_port=int(os.environ.get("MESHMOO_TCP_PORT", "5000")),
            policy=os.environ.get("MESHMOO_POLICY", "open"),
            moderators=moderators,
            db_path=os.environ.get("MESHMOO_DB", "bridge.db"),
            send_interval=float(os.environ.get("MESHMOO_SEND_INTERVAL", "1.5")),
        )
