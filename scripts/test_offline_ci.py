"""Offline tests with local files only. No registry, compiler, GitLab or installer."""
import json
import os
from pathlib import Path
import shlex
import tempfile
import unittest
from unittest.mock import call, patch

import ci
import ci_cache
import ci_inputs
import fetch_data_assets
import package_dependency_sources
import windows_release


class PipelineTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.inputs = self.root / 'inputs'

    def put(self, path, data=b'fixture'):
        path = self.root / path
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        return path

    def test_dockerfile_input_commands_use_the_snapshot_cli(self):
        recipe = (ci.ROOT / 'ci/Dockerfile').read_text()
        with patch.dict(os.environ, TIMESCOPE_OFFLINE='0'), patch.object(ci_inputs, 'freeze') as freeze:
            for line in recipe.splitlines():
                if 'python3 -B scripts/ci_inputs.py ' in line:
                    ci_inputs.main(shlex.split(line.split('scripts/ci_inputs.py ', 1)[1]))
            self.assertCountEqual(freeze.call_args_list, [call('common'), call('windows')])

    def test_gnu_target_and_frozen_optimized_builds(self):
        self.assertEqual(ci.JOBS['check'], ['check'])
        for job in ['linux', 'windows']:
            self.assertEqual(ci.JOBS[job], ['check', 'sources', job])
            lint, build = ci.desktop_commands(job)
            for cmd in (lint, build):
                self.assertEqual(ci.GNU in cmd, job == 'windows')
                self.assertIn('--frozen', cmd)
                self.assertNotIn('ci', cmd)
            if job == 'windows':
                self.assertIn('nsis', build)
                self.assertIn('verify-frontend', build[build.index('--config') + 1])
            else:
                self.assertIn('--release', build)
        self.assertCountEqual(ci.JOBS['both'], ['check', 'sources', 'linux', 'windows'])

    def test_offline_inputs_match_both_locks_and_terrain(self):
        self.put('Cargo.lock')
        lock = self.put('frontend/package-lock.json')
        data = self.put('inputs/balanced.cterrain')
        self.put('assets/terrain/README.md')
        sources = self.put('inputs/' + ci_inputs.DEPENDENCIES)
        ci.write_json(self.root / 'assets/data-assets.json', {
            'terrain': {'bytes': data.stat().st_size, 'sha256': ci_inputs.digest(data)}})
        ci.write_json(self.inputs / 'common.json', {
            'locks': ci_inputs.locks(self.root), 'sources': ci_inputs.digest(sources)})
        ci_inputs.prepare('linux', self.inputs, self.root)
        self.assertEqual((self.root / 'assets/terrain/balanced.cterrain').read_bytes(), data.read_bytes())
        sources.write_bytes(b'changed')
        with self.assertRaisesRegex(ValueError, 'source archive'):
            ci_inputs.prepare('sources', self.inputs, self.root)
        data.write_bytes(b'changed')
        with self.assertRaisesRegex(ValueError, 'terrain'):
            ci_inputs.prepare('linux', self.inputs, self.root)
        lock.write_text('changed')
        with self.assertRaisesRegex(ValueError, 'stale'):
            ci_inputs.prepare('windows', self.inputs, self.root)

    def test_failed_offline_lookups_never_open_the_network(self):
        record = {'sha256': 'a' * 64, 'bytes': 1, 'url': 'https://github.com/tauri-apps/example'}
        with patch.dict(os.environ, TIMESCOPE_OFFLINE='1'), patch('urllib.request.urlopen') as fetch:
            with self.assertRaisesRegex(ValueError, 'Offline installer'):
                windows_release.checked_download(record, self.inputs)
            with self.assertRaisesRegex(ValueError, 'Offline CI'):
                package_dependency_sources.download('https://registry.npmjs.org/test', 'sha256', b'')
            with self.assertRaisesRegex(ValueError, 'offline data'):
                fetch_data_assets.fetch(record, self.inputs / 'absent')
            fetch.assert_not_called()

    def test_receipt_rejects_wrong_pipeline_edited_frontend_and_reports(self):
        dist = self.root / 'dist'
        page = self.put('dist/index.html')
        reports = {n: ci_inputs.digest(self.put(n)) for n in ('source.json', 'contracts.json')}
        identity = {'pipeline': '123', 'revision': 'a' * 40}
        ci.write_json(self.root / 'receipt.json', {
            'identity': identity, 'frontend': ci.verification.hashes(dist), 'reports': reports})
        with patch.object(ci.verification, 'verify_reports') as validate:
            ci.verify_shared(identity, self.root, dist)
            validate.assert_called_once()
            with self.assertRaisesRegex(ValueError, 'pipeline'):
                ci.verify_shared(dict(identity, pipeline='456'), self.root, dist)
            page.write_bytes(b'other')
            with self.assertRaisesRegex(ValueError, 'frontend'):
                ci.verify_shared(identity, self.root, dist)
            page.write_bytes(b'fixture')
            self.put('contracts.json', b'other')
            with self.assertRaisesRegex(ValueError, 'report'):
                ci.verify_shared(identity, self.root, dist)

    def test_cross_cache_separates_host_and_target_and_omits_application(self):
        with patch.object(ci_cache, 'ROOT', self.root), patch.object(ci, 'OUT', self.inputs):
            host = self.put('target/release/build/serde/123/out/file')
            cross = self.put(f'target/{ci.GNU}/release/build/serde/123/out/file', b'target')
            app = self.put(f'target/{ci.GNU}/release/build/timescope-desktop/123/out/app.exe')
            key = {'job': 'windows', 'image': '1'}
            self.assertEqual(ci.restore_cache(key), 'cold')
            self.assertEqual(ci.save_cache(key), 13)
            for path in (host, cross, app):
                path.unlink()
            self.assertEqual(ci.restore_cache(dict(key, image='2')), 'cold')
            self.assertEqual(ci.restore_cache(dict(key, job='linux')), 'cold')
            self.assertFalse(host.exists())
            self.assertEqual(ci.restore_cache(key), 'restored')
            self.assertEqual(host.read_bytes(), b'fixture')
            self.assertEqual(cross.read_bytes(), b'target')
            self.assertFalse(app.exists())


if __name__ == '__main__':
    unittest.main()
