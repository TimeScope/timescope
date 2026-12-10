#!/usr/bin/env python3
"""Check the locked Linux GTK stack and keep it out of the standalone CLI."""
from pathlib import Path
import subprocess
import tomllib
import unittest

ROOT = Path(__file__).resolve().parent.parent


class NativeGlib(unittest.TestCase):
    def test_linux_desktop_uses_the_upstream_glib_022_stack(self):
        lock = tomllib.loads((ROOT / 'Cargo.lock').read_text())
        packages = [p for p in lock['package'] if p['name'] == 'glib']
        self.assertEqual(len(packages), 1)
        glib = packages[0]
        self.assertGreaterEqual(tuple(map(int, glib['version'].split('.'))), (0, 22, 0))
        self.assertEqual(glib['source'], 'registry+https://github.com/rust-lang/crates.io-index')
        desktop = self.tree('--target', 'x86_64-unknown-linux-gnu', '-p',
                            'chronoscope-desktop', '-i', 'glib')
        self.assertTrue(desktop.startswith('glib v' + glib['version'] + '\n'))

    def test_linux_cli_does_not_depend_on_glib(self):
        cli = self.tree('--target', 'x86_64-unknown-linux-gnu', '-p',
                        'chronoscope', '--prefix', 'none', '--format', '{p}')
        self.assertFalse(any(line.startswith('glib v') for line in cli.splitlines()))

    def tree(self, *args):
        return subprocess.check_output(['cargo', 'tree', '--offline', '--locked', *args], cwd=ROOT, text=True)


if __name__ == '__main__':
    unittest.main()
