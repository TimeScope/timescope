import hashlib, json, unittest, tomllib
from pathlib import Path
ROOT = Path(__file__).resolve().parents[1]
LEDGERS = {'argmin': '226d01676928e3f887b9c17d5dae0465a0f16dac0470261f436a824322cf8bb5'}
class MacroMigrations(unittest.TestCase):
    def test_exact_reviewed_source_ledgers(self):
        for name, expected in LEDGERS.items():
            folder=ROOT/'vendor'/name
            ledger=json.loads((folder/'BACKPORT-FILES.json').read_text())
            self.assertEqual(hashlib.sha256(json.dumps(ledger,sort_keys=True,separators=(',',':')).encode()).hexdigest(),expected)
            changed=[]
            for row in ledger['files']:
                self.assertEqual(hashlib.sha256((folder/row['path']).read_bytes()).hexdigest(),row['local_sha256'])
                if row['local_sha256'] != row['upstream_sha256']: changed.append(row['path'])
            self.assertEqual(changed,['Cargo.lock','Cargo.toml','Cargo.toml.orig'])
            expected_files = {r['path'] for r in ledger['files']} | {r['path'] for r in ledger.get('additional_upstream_files', [])} | {'BACKPORT.md', 'BACKPORT-FILES.json'}
            self.assertEqual({p.relative_to(folder).as_posix() for p in folder.rglob('*') if p.is_file()}, expected_files)
            for row in ledger.get('additional_upstream_files',[]):
                self.assertEqual(hashlib.sha256((folder/row['path']).read_bytes()).hexdigest(),row['sha256'])
    def test_argmin_standalone_lock(self):
        lock = ROOT / 'vendor/argmin/Cargo.lock'
        packages = tomllib.loads(lock.read_text())['package']
        names = {p['name'] for p in packages}
        self.assertIn('pastey', names)
        self.assertIn('netlib-src', names)
        self.assertFalse({'paste', 'intel-mkl-src', 'ocipkg'} & names)
    def test_calendar_dependencies(self):
        packages = tomllib.loads((ROOT / 'Cargo.lock').read_text())['package']
        self.assertNotIn('chrono', {p['name'] for p in packages})
        engine = next(p for p in packages if p['name'] == 'timescope')
        self.assertIn('jiff', {dep.split()[0] for dep in engine['dependencies']})

    def test_serde_with_uses_upstream_registry(self):
        manifest = tomllib.loads((ROOT / 'Cargo.toml').read_text())
        self.assertNotIn('serde_with', manifest.get('patch', {}).get('crates-io', {}))
        packages = tomllib.loads((ROOT / 'Cargo.lock').read_text())['package']
        for package in packages:
            if package['name'] == 'serde_with':
                self.assertEqual(package.get('source'), 'registry+https://github.com/rust-lang/crates.io-index')

    def test_secret_service_uses_integrated_zbus_types(self):
        packages = tomllib.loads((ROOT / 'Cargo.lock').read_text())['package']
        names = {p['name'] for p in packages}
        self.assertFalse({'zbus_names', 'zvariant', 'zvariant_derive'} & names)
        for name in ('zbus', 'secret-service'):
            self.assertEqual([p['version'].split('.')[0] for p in packages
                              if p['name'] == name], ['6'])
        # Keep the unknown-header and unknown-message fixes from zbus 6.9/6.10.
        zbus = next(p for p in packages if p['name'] == 'zbus')
        self.assertGreaterEqual(tuple(map(int, zbus['version'].split('.')[:2])), (6, 10))

    def test_lock_excludes_retired_macro_and_rejected_fork(self):
        packages=tomllib.loads((ROOT/'Cargo.lock').read_text())['package']
        self.assertFalse(any(p['name'] in ['paste','proc-macro-error2'] for p in packages))
        versions={p['name']:p['version'] for p in packages}
        self.assertEqual(versions['async-executor'],'1.14.1')
        self.assertFalse({'eframe', 'egui', 'clipboard-win', 'aws-lc-sys'} & versions.keys())
        self.assertEqual([p['version'] for p in packages if p['name'] == 'reqwest'], ['0.13.5'])
        self.assertEqual(versions['pastey'],'0.2.3')
if __name__ == '__main__': unittest.main()
