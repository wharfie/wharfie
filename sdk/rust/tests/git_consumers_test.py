"""Failure cases for the Git consumer proof, without a compiler or network."""

from contextlib import redirect_stderr, redirect_stdout
from io import StringIO
import unittest

from git_consumers import arguments


COMMIT = "a" * 40
TAG = "v0.0.21"
SOURCE = f"git+https://github.com/wharfie/wharfie.git?tag={TAG}#{COMMIT}"


class ConsumerPins(unittest.TestCase):
    def setUp(self):
        self.source = arguments(["--tag", TAG, "--public-rev", COMMIT])
        self.packages = [
            {"name": "wharfie-app", "id": "app", "source": SOURCE},
            {"name": "wharfie-resident", "id": "resident", "source": SOURCE},
        ]

    def verify(self):
        nodes = [{"id": "resident", "features": ["mcp"]}]
        with redirect_stdout(StringIO()):
            self.source.verify({"packages": self.packages, "resolve": {"nodes": nodes}}, True)

    def test_tag_requires_independent_full_commit(self):
        self.assertIsNone(arguments([]))
        for args in (["--tag", TAG], ["--public-rev", COMMIT[:8]], ["--public-rev", "master"]):
            with self.subTest(args=args), redirect_stderr(StringIO()), self.assertRaises(SystemExit):
                arguments(args)

    def test_rejects_moved_tag_even_when_both_crates_agree(self):
        self.verify()
        for package in self.packages:
            package["source"] = SOURCE.replace(COMMIT, "b" * 40)
        with self.assertRaisesRegex(ValueError, "wharfie-app"):
            self.verify()

    def test_rejects_path_or_different_pin_on_resident(self):
        for wrong in (None, SOURCE.replace(COMMIT, "b" * 40), SOURCE.replace(TAG, "v0.0.20")):
            self.packages[1]["source"] = wrong
            with self.subTest(source=wrong), self.assertRaisesRegex(ValueError, "wharfie-resident"):
                self.verify()

    def test_rejects_an_extra_transitive_sdk_copy(self):
        self.packages.append({"name": "wharfie-app", "id": "local", "source": None})
        with self.assertRaisesRegex(ValueError, "wharfie-app"):
            self.verify()


if __name__ == "__main__":
    unittest.main()
