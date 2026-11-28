import unittest

from meshmoo.registry import ACTIVE, BANNED, GAGGED, Registry


class RegistryTest(unittest.TestCase):
    def setUp(self):
        self.registry = Registry(":memory:")
        self.key = "ab" * 32

    def tearDown(self):
        self.registry.close()

    def test_ensure_creates_once_with_password(self):
        first = self.registry.ensure(self.key)
        second = self.registry.ensure(self.key)
        self.assertEqual(first.first_seen, second.first_seen)
        self.assertTrue(first.password)
        self.assertEqual(first.status, ACTIVE)
        self.assertFalse(first.enrolled)
        self.assertIsNone(first.ecc_pubkey)

    def test_bind_character_and_resolve(self):
        self.registry.ensure(self.key)
        self.registry.bind_character(self.key, "Tester")
        self.assertEqual(self.registry.resolve("tester").pubkey, self.key)
        self.assertEqual(self.registry.resolve(self.key[:12]).pubkey, self.key)
        self.assertIsNone(self.registry.resolve("nobody"))

    def test_ban_records_trail(self):
        self.registry.ensure(self.key)
        self.registry.set_status(self.key, BANNED, by="cd" * 32, note="spam")
        identity = self.registry.get(self.key)
        self.assertEqual(identity.status, BANNED)
        self.assertEqual(identity.banned_by, "cd" * 32)
        self.assertEqual(identity.note, "spam")
        self.assertIsNotNone(identity.banned_at)
        self.registry.set_status(self.key, ACTIVE)
        self.assertEqual(self.registry.get(self.key).status, ACTIVE)

    def test_gag_status(self):
        self.registry.ensure(self.key)
        self.registry.set_status(self.key, GAGGED)
        self.assertEqual(self.registry.get(self.key).status, GAGGED)

    def test_unknown_status_rejected(self):
        self.registry.ensure(self.key)
        with self.assertRaises(ValueError):
            self.registry.set_status(self.key, "shunned")

    def test_enrollment_fields(self):
        self.registry.ensure(self.key)
        self.registry.set_enrollment(
            self.key, ecc_pubkey="04" + "11" * 32, cert="CERT", network="my-mesh",
            permissions="chat",
        )
        identity = self.registry.get(self.key)
        self.assertTrue(identity.enrolled)
        self.assertEqual(identity.ecc_pubkey, "04" + "11" * 32)
        self.assertEqual(identity.network, "my-mesh")


if __name__ == "__main__":
    unittest.main()
