import unittest

from meshmoo.moderation import Moderator
from meshmoo.registry import BANNED, Registry


class FakeSession:
    def __init__(self):
        self.closed_with = None
        self.moo = None

    async def close(self, reason=None):
        self.closed_with = reason


class ModeratorTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.registry = Registry(":memory:")
        self.sessions = {}
        self.mod = Moderator(self.registry, self.sessions)
        self.key = "ab" * 32
        self.registry.ensure(self.key)
        self.registry.bind_character(self.key, "Tester")

    def tearDown(self):
        self.registry.close()

    async def test_help(self):
        reply = await self.mod.execute("cd" * 32, "!help")
        self.assertIn("!ban", reply)

    async def test_unknown(self):
        reply = await self.mod.execute("cd" * 32, "!explode")
        self.assertIn("Unknown command", reply)

    async def test_ban_closes_session(self):
        session = FakeSession()
        self.sessions[self.key] = session
        reply = await self.mod.execute("cd" * 32, "!ban Tester spamming")
        self.assertIn("Banned Tester", reply)
        self.assertEqual(self.registry.get(self.key).status, BANNED)
        self.assertEqual(session.closed_with, "You have been banned from this MOO.")
        self.assertNotIn(self.key, self.sessions)

    async def test_kick_keeps_status(self):
        session = FakeSession()
        self.sessions[self.key] = session
        reply = await self.mod.execute("cd" * 32, "!kick ab")  # prefix resolve
        self.assertIn("Kicked Tester", reply)
        self.assertEqual(self.registry.get(self.key).status, "active")
        self.assertEqual(session.closed_with, "Kicked by a moderator.")

    async def test_unknown_target(self):
        reply = await self.mod.execute("cd" * 32, "!ban ghost")
        self.assertIn("No unique identity", reply)

    async def test_who_and_status(self):
        self.assertIn("Tester", await self.mod.execute("cd" * 32, "!who"))
        reply = await self.mod.execute("cd" * 32, "!status Tester")
        self.assertIn("active", reply)
        self.assertIn("open-era", reply)


if __name__ == "__main__":
    unittest.main()
