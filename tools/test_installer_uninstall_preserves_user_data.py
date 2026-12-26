"""Offline simulation of [UninstallDelete] against disposable user files."""

import sys
import tempfile
import unittest
from pathlib import Path, PureWindowsPath


COPY = Path(__file__).resolve().parents[1]
PROTECTED_PATHS = ("config.json", r"sessions\fake-course\lesson\transcript.txt")


def uninstall_delete_rules():
    section = ""
    for raw_line in (COPY / "installer.iss").read_text(encoding="utf-8-sig").splitlines():
        line = raw_line.strip()
        if not line or line.startswith(";"):
            continue
        if line.startswith("[") and line.endswith("]"):
            section = line[1:-1].casefold()
            continue
        if section != "uninstalldelete":
            continue

        fields = dict(
            (key.strip().casefold(), value.strip().strip('"'))
            for key, value in (field.split(":", 1) for field in line.split(";"))
        )
        kind = fields["type"].casefold()
        pattern = PureWindowsPath(fields["name"])
        if kind not in {"files", "filesandordirs", "dirifempty"}:
            raise ValueError(f"Unsupported UninstallDelete type: {kind}")
        if not pattern.parts or pattern.parts[0].casefold() != "{app}":
            raise ValueError(f"Unsupported UninstallDelete path: {pattern}")
        yield kind, pattern


def matches_path(path, pattern):
    return len(path.parts) == len(pattern.parts) and path.match(str(pattern))


def deletes_file(path, kind, pattern):
    if kind == "dirifempty":
        return False
    if matches_path(path, pattern):
        return True
    return kind == "filesandordirs" and any(
        matches_path(parent, pattern) for parent in path.parents
    )


class InstallerUninstallPreservesUserDataTest(unittest.TestCase):
    def test_uninstall_delete_rules_exclude_user_data(self):
        rules = list(uninstall_delete_rules())
        for name in PROTECTED_PATHS:
            path = PureWindowsPath("{app}", name)
            with self.subTest(path=path):
                matching = [rule for rule in rules if deletes_file(path, *rule)]
                self.assertEqual(matching, [], f"Rules would delete {path}")

    def test_simulated_uninstall_keeps_fake_course_and_config(self):
        rules = list(uninstall_delete_rules())
        with tempfile.TemporaryDirectory(prefix="fake-uninstall-", dir=COPY) as folder:
            app = Path(folder).resolve()
            self.assertEqual(app.parent, COPY)
            fake_files = {
                "config.json": '{"course":"fake-course"}',
                r"sessions\fake-course\lesson\transcript.txt": "Fake lecture transcript.",
            }
            for name, contents in fake_files.items():
                file = app.joinpath(*PureWindowsPath(name).parts)
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_text(contents, encoding="utf-8")

            for name, contents in fake_files.items():
                with self.subTest(path=name):
                    file = app.joinpath(*PureWindowsPath(name).parts)
                    self.assertTrue(file.is_file())
                    # Rules can only select these fixture files for deletion.
                    logical_path = PureWindowsPath("{app}", name)
                    if any(deletes_file(logical_path, *rule) for rule in rules):
                        file.unlink()
                    exists = file.is_file()
                    print(f"{name}: present -> {'present' if exists else 'deleted'}")
                    self.assertTrue(exists, f"Simulated uninstall deleted {name}")
                    self.assertEqual(file.read_text(encoding="utf-8"), contents)


if __name__ == "__main__":
    unittest.main(testRunner=unittest.TextTestRunner(stream=sys.stdout, verbosity=2))
