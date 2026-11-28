"""End-to-end: fake MeshCore radio <-> bridge <-> fake MOO TCP server."""
import asyncio
import unittest

from meshmoo.bridge import Bridge
from meshmoo.config import Config
from meshmoo.mesh_transport import FakeMeshTransport
from meshmoo.registry import Registry

USER = "ab" * 32
MOD = "cd" * 32


class FakeMOOServer:
    """Line-oriented fake of the Durable MOO telnet ingress."""

    def __init__(self):
        self.users: dict[str, str] = {}
        self.log: list[str] = []
        self.port = 0
        self.server = None

    async def start(self):
        self.server = await asyncio.start_server(self._handle, "127.0.0.1", 0)
        self.port = self.server.sockets[0].getsockname()[1]

    async def stop(self):
        self.server.close()
        await self.server.wait_closed()

    async def _handle(self, reader, writer):
        writer.write(b"Welcome to the Fake MOO.\r\n")
        await writer.drain()
        try:
            while True:
                data = await reader.readline()
                if not data:
                    break
                line = data.decode("utf-8", "replace").strip()
                if line:
                    self.log.append(line)
                writer.write((self.respond(line).replace("\n", "\r\n") + "\r\n").encode())
                await writer.drain()
        except (ConnectionError, asyncio.IncompleteReadError):
            pass
        finally:
            try:
                writer.close()
            except OSError:
                pass

    def respond(self, line: str) -> str:
        parts = line.split()
        if len(parts) >= 3 and parts[0] == "create":
            if parts[1] in self.users:
                return "That name is already in use."
            self.users[parts[1]] = parts[2]
            return f"*** Connected *** Welcome, {parts[1]}."
        if len(parts) >= 3 and parts[0] == "connect":
            if self.users.get(parts[1]) == parts[2]:
                return "*** Connected ***"
            return "Either that player does not exist, or the password is wrong."
        if line == "look":
            return "\n".join(f"Room line {i}" for i in range(1, 11))
        if line.startswith("say "):
            return f'You say, "{line[4:]}"'
        return "I don't understand that."


async def wait_for(cond, timeout=5.0, what="condition"):
    for _ in range(int(timeout / 0.05)):
        if cond():
            return
        await asyncio.sleep(0.05)
    raise AssertionError(f"timeout waiting for {what}")


class BridgeIntegrationTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.moo = FakeMOOServer()
        await self.moo.start()
        self.config = Config(
            moo_host="127.0.0.1", moo_port=self.moo.port, login_grace=0.2,
            moderators={MOD}, burst_lines=3, send_interval=0, chunk_size=140,
        )
        self.registry = Registry(":memory:")
        self.mesh = FakeMeshTransport()
        self.bridge = Bridge(self.config, self.registry, self.mesh)
        await self.mesh.start(self.bridge._on_dm)

    async def asyncTearDown(self):
        await self.bridge.stop()
        await self.moo.stop()
        self.registry.close()

    def user_lines(self):
        return "\n".join(self.mesh.sent_to(USER))

    async def test_first_contact_provisions_character_and_pages_output(self):
        await self.mesh.inject(USER, "look", name="Tester")
        await wait_for(lambda: "Welcome to the MOO, Tester" in self.user_lines(),
                       what="welcome")
        identity = self.registry.get(USER)
        self.assertEqual(identity.character_name, "Tester")
        self.assertTrue(self.moo.log[0].startswith("create Tester "))
        await wait_for(lambda: "more line(s)" in self.user_lines(), what="pager hint")
        before = len(self.mesh.sent_to(USER))
        await self.mesh.inject(USER, "more")
        await wait_for(lambda: len(self.mesh.sent_to(USER)) > before, what="more lines")
        self.assertIn("Room line", self.user_lines())

    async def test_say_is_relayed(self):
        await self.mesh.inject(USER, "say hi", name="Tester")
        await wait_for(lambda: 'You say, "hi"' in self.user_lines(), what="say echo")

    async def test_reconnect_uses_connect_not_create(self):
        await self.mesh.inject(USER, "look", name="Tester")
        await wait_for(lambda: "Room line 1" in self.user_lines(), what="first login")
        await self.bridge.stop()  # drop sessions; registry persists
        self.bridge = Bridge(self.config, self.registry, self.mesh)
        await self.mesh.start(self.bridge._on_dm)
        self.moo.log.clear()
        await self.mesh.inject(USER, "say again", name="Tester")
        await wait_for(lambda: 'You say, "again"' in self.user_lines(), what="relogin")
        self.assertTrue(self.moo.log[0].startswith("connect Tester "))

    async def test_ban_blocks_and_unban_restores(self):
        await self.mesh.inject(USER, "say hi", name="Tester")
        await wait_for(lambda: 'You say, "hi"' in self.user_lines(), what="say echo")
        await self.mesh.inject(MOD, "!ban Tester spam")
        await wait_for(lambda: "Banned Tester" in "\n".join(self.mesh.sent_to(MOD)),
                       what="ban reply")
        self.moo.log.clear()
        await self.mesh.inject(USER, "look")
        await wait_for(lambda: "banned from this MOO" in self.user_lines(),
                       what="ban rejection")
        self.assertEqual(self.moo.log, [])  # never reached the MOO
        await self.mesh.inject(MOD, "!unban Tester")
        await self.mesh.inject(USER, "look")
        await wait_for(lambda: "Room line 1" in self.user_lines(), what="post-unban")

    async def test_gag_drops_lines_once_notice(self):
        await self.mesh.inject(USER, "say hi", name="Tester")
        await wait_for(lambda: 'You say, "hi"' in self.user_lines(), what="say echo")
        await self.mesh.inject(MOD, "!gag Tester")
        self.moo.log.clear()
        await self.mesh.inject(USER, "say spam")
        await self.mesh.inject(USER, "say more spam")
        await wait_for(lambda: "gagged" in self.user_lines(), what="gag notice")
        self.assertEqual(self.moo.log, [])  # nothing reached the MOO
        notices = [t for t in self.mesh.sent_to(USER) if "gagged" in t]
        self.assertEqual(len(notices), 1)  # notice sent once, not per line

    async def test_non_moderator_command_rejected(self):
        await self.mesh.inject(USER, "!ban someone", name="Tester")
        await wait_for(
            lambda: "not available to you" in self.user_lines(), what="rejection")
        self.assertEqual(self.moo.log, [])  # no MOO session was even opened

    async def test_closed_policy_rejects_unenrolled(self):
        self.config.policy = "closed"
        closed = Bridge(self.config, self.registry, self.mesh)
        await self.mesh.start(closed._on_dm)
        await self.mesh.inject(USER, "look", name="Tester")
        await wait_for(lambda: "requires an enrolled radio" in self.user_lines(),
                       what="closed rejection")
        self.assertEqual(self.moo.log, [])


if __name__ == "__main__":
    unittest.main()
