import unittest

from meshmoo.chunker import chunk_text, sanitize
from meshmoo.session import moo_name


class ChunkerTest(unittest.TestCase):
    def test_strips_ansi_and_controls(self):
        self.assertEqual(sanitize("\x1b[31mred\x1b[0m\x07"), "red")

    def test_short_lines_pass_through(self):
        self.assertEqual(chunk_text("hello\nworld", 140), ["hello", "world"])

    def test_word_wrap(self):
        line = " ".join(["word"] * 50)  # 249 chars
        chunks = chunk_text(line, 140)
        self.assertTrue(all(len(c) <= 140 for c in chunks))
        self.assertEqual(" ".join(chunks), line)

    def test_hard_splits_long_words(self):
        chunks = chunk_text("x" * 300, 140)
        self.assertEqual([len(c) for c in chunks], [140, 140, 20])

    def test_blank_lines_dropped(self):
        self.assertEqual(chunk_text("a\n\n\nb", 140), ["a", "b"])
        self.assertEqual(chunk_text("\n\n", 140), [])


class MooNameTest(unittest.TestCase):
    def test_sanitizes(self):
        self.assertEqual(moo_name("Cool Dude!", "ab" * 32), "Cooldude")

    def test_fallback_for_short_names(self):
        name = moo_name("x", "ab" * 32)
        self.assertTrue(name.startswith("Mesh"))

    def test_none_name(self):
        self.assertTrue(moo_name(None, "ab" * 32).startswith("Mesh"))


if __name__ == "__main__":
    unittest.main()
