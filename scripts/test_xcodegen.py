"""Exercise the download verification boundary without network or downloaded code."""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest


class XcodeGenVerificationTests(unittest.TestCase):
    def test_wrong_digest_stops_before_extraction_or_execution(self):
        with tempfile.TemporaryDirectory(prefix='libnutri-xcodegen-test-') as temporary:
            root = Path(temporary)
            commands = root / 'commands'
            commands.mkdir()
            marker = root / 'executed'
            curl = commands / 'curl'
            curl.write_text('#!/bin/sh\nwhile [ "$#" -gt 0 ]; do\n'
                            '  if [ "$1" = "--output" ]; then shift; printf compromised > "$1"; exit 0; fi\n'
                            '  shift\ndone\nexit 1\n')
            curl.chmod(0o755)
            for name in ('unzip', 'xcodegen'):
                command = commands / name
                command.write_text('#!/bin/sh\ntouch "$EXECUTION_MARKER"\nexit 0\n')
                command.chmod(0o755)
            destination = root / 'tool'
            stale = destination / 'xcodegen' / 'bin'
            stale.mkdir(parents=True)
            executable = stale / 'xcodegen'
            executable.write_text('#!/bin/sh\ntouch "$EXECUTION_MARKER"\n')
            executable.chmod(0o755)
            result = subprocess.run(
                ['sh', str(Path(__file__).with_name('prepare-xcodegen.sh')), str(destination)],
                env={**os.environ, 'PATH': str(commands) + os.pathsep + os.environ['PATH'],
                     'EXECUTION_MARKER': str(marker)},
                capture_output=True, text=True, check=False)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn('FAILED', result.stdout + result.stderr)
            self.assertFalse(marker.exists(), 'Unverified or stale generator must never execute')


if __name__ == '__main__':
    unittest.main()
