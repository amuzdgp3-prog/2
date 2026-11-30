"""Failure-path checks without network, Docker, or production data."""
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time
import unittest


class LocalBackupTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="site2-backup-test-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        (self.root / "scripts").mkdir()
        shutil.copyfile(Path(__file__).with_name("backup-prod-to-local.sh"),
                        self.root / "scripts/backup-prod-to-local.sh")
        self.bin = self.root / "bin"
        self.bin.mkdir()
        self.fake("sleep", "exit 0\n")
        self.fake("docker", 'if [ "$1" = context ]; then echo default; else cat >/dev/null; fi\n')
        self.fake("rsync", """
case "${@: -2:1}" in
  *site2-latest.dump)
    printf PGDMPfixture > "${@: -1}"
    if [ "${STALE:-0}" = 1 ]; then touch -d '4 hours ago' "${@: -1}"; fi
    ;;
  *data/photos/)
    if [ "${FAIL_PHOTOS:-0}" = 1 ]; then exit 23; fi
    mkdir -p "${@: -1}/services" "${@: -1}/receipts" "${@: -1}/visits"
    printf photo > "${@: -1}/services/new.jpg"
    ;;
  *) exit 90 ;;
esac
""")
        self.backup = self.root / "backups/from-prod/daily"
        (self.backup / "db").mkdir(parents=True)
        (self.backup / "photos").mkdir()
        self.old = self.backup / "db/site2-2020-01-01_22-15-00.dump"
        self.old.write_bytes(b"PGDMPold")
        os.utime(self.old, (time.time() - 40 * 86400,) * 2)
        self.marker = self.backup / "last-success"
        self.marker.write_text("previous success\n")
        self.env = {**os.environ, "PATH": f"{self.bin}:{os.environ['PATH']}",
                    "SITE2_PROD_INTERFACE": "eth0", "SITE2_PROD_SYNC_KEY": "/tmp/fake-key",
                    "DOCKER_HOST": "", "DOCKER_CONTEXT": ""}

    def fake(self, name, body):
        target = self.bin / name
        target.write_text("#!/usr/bin/env bash\nset -eu\n" + body)
        target.chmod(0o755)

    def run_backup(self, **overrides):
        return subprocess.run(["bash", str(self.root / "scripts/backup-prod-to-local.sh")],
                              env={**self.env, **overrides}, capture_output=True, text=True)

    def test_success_keeps_old_photos_and_checksums_archive(self):
        existing = self.backup / "photos/existing.jpg"
        existing.write_text("existing")
        result = self.run_backup()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(existing.read_text(), "existing")
        self.assertTrue((self.backup / "photos/services/new.jpg").exists())
        self.assertFalse(self.old.exists())
        self.assertNotEqual(self.marker.read_text(), "previous success\n")
        sums = list((self.backup / "db").glob("*.sha256"))
        self.assertEqual(len(sums), 1)
        subprocess.run(["sha256sum", "-c", str(sums[0])], cwd=sums[0].parent,
                       check=True, capture_output=True)
        self.assertEqual(sums[0].stat().st_mode & 0o777, 0o600)

    def test_photo_failure_preserves_retention_and_success_marker(self):
        result = self.run_backup(FAIL_PHOTOS="1")
        self.assertNotEqual(result.returncode, 0)
        self.assertTrue(self.old.exists())
        self.assertEqual(self.marker.read_text(), "previous success\n")
        self.assertEqual(len(list((self.backup / "db").glob("*.dump"))), 2)

    def test_stale_snapshot_rejected_before_archiving_or_rotation(self):
        result = self.run_backup(STALE="1")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("не свежий", result.stderr)
        self.assertEqual(list((self.backup / "db").iterdir()), [self.old])
        self.assertEqual(self.marker.read_text(), "previous success\n")

    def test_invalid_dump_does_not_replace_existing_archives(self):
        self.fake("docker", 'if [ "$1" = context ]; then echo default; else exit 1; fi\n')
        result = self.run_backup()
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(list((self.backup / "db").iterdir()), [self.old])
        self.assertEqual(self.marker.read_text(), "previous success\n")


if __name__ == "__main__":
    unittest.main()
