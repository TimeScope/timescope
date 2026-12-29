#!/usr/bin/env python3
"""Keep the spatial regression harness and distributed notices aligned with Geo."""
import hashlib
import json
from pathlib import Path
import tomllib
import unittest

ROOT = Path(__file__).resolve().parents[1]
NOTICES = ROOT / 'assets/licenses/locked-cargo'
REGISTRY = 'registry+https://github.com/rust-lang/crates.io-index'


def packages(path):
    return tomllib.loads((ROOT / path).read_text())['package']


class SpatialDependencies(unittest.TestCase):
    def test_upstream_rstar_and_fixed_heapless(self):
        manifest = tomllib.loads((ROOT / 'Cargo.toml').read_text())
        self.assertNotIn('rstar', manifest.get('patch', {}).get('crates-io', {}))
        workspace = packages('Cargo.lock')
        harness = packages('tests/rstar/Cargo.lock')
        for name, version in [('rstar', '0.14.0'), ('heapless', '0.9.4')]:
            with self.subTest(name=name):
                locked = [p for p in workspace if p['name'] == name]
                self.assertEqual([p['version'] for p in locked], [version])
                self.assertEqual(locked[0].get('source'), REGISTRY)
                self.assertEqual([p for p in harness if p['name'] == name], locked)

    def test_spatial_notices_match_lockfile(self):
        inventory = json.loads((NOTICES / 'NOTICE-INVENTORY.json').read_text())
        for name in ('geo', 'geo-types', 'rstar', 'heapless'):
            with self.subTest(name=name):
                package, = [p for p in packages('Cargo.lock') if p['name'] == name]
                version = package['version']
                entry, = [e for e in inventory if e['name'] == name and e['version'] == version]
                self.assertEqual(entry['archive_sha256'], package['checksum'])
                self.assertEqual({n['path'] for n in entry['notices']}, {'LICENSE-MIT', 'LICENSE-APACHE'})
                for notice in entry['notices']:
                    data = (NOTICES / f'{name}-{version}' / notice['path']).read_bytes()
                    self.assertEqual(hashlib.sha256(data).hexdigest(), notice['sha256'])


if __name__ == '__main__':
    unittest.main()
