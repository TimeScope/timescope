"""Offline tests with local files only. No registry, compiler, GitLab or installer."""
import json
import os
from pathlib import Path
import shlex
import subprocess
import tarfile
import tempfile
import unittest
from unittest.mock import call, patch

import ci
import ci_cache
import ci_inputs
import ci_turbo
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
            self.assertCountEqual(freeze.call_args_list, [call('turbo'), call('common'), call('windows')])

    def test_webgpu_uses_the_same_sanitizer_as_the_frontend(self):
        frontend = json.loads((ci.ROOT / 'frontend/package-lock.json').read_text())
        renderer = json.loads((ci.ROOT / 'ci/renderer-lock.json').read_text())
        expected = frontend['packages']['node_modules/dompurify']
        for lock in (frontend, renderer):
            packages = [p for name, p in lock['packages'].items()
                        if name.split('/')[-1] == 'dompurify']
            self.assertTrue(packages)
            for package in packages:
                self.assertEqual(package['version'], expected['version'])
                self.assertEqual(package['integrity'], expected['integrity'])

    def test_turbo_export_requires_a_successful_offline_installer_build(self):
        script = self.put('ci/export-turbo.sh', (ci.ROOT / 'ci/export-turbo.sh').read_bytes())
        self.put('ci/test-precompiled.sh', (ci.ROOT / 'ci/test-precompiled.sh').read_bytes())
        docker = self.put('bin/docker', b"""#!/bin/sh
set -eu
echo "$@" >> "$HOME/commands"
case "$1" in
    build)
        case "$*" in *"--target turbo --tag timescope-turbo:"*) ;; *) exit 2 ;; esac
        while [ "$1" != --iidfile ]; do shift; done
        echo sha256:fixture > "$2"
        test ! -e "$3/.qa"
        ;;
    run)
        case "$*" in
            *--pull=never*--network=none*TS_TARGET=turbo*sha256:fixture*TIMESCOPE_TURBO*"sh ci/turbo.sh"*) ;;
            *) exit 2 ;;
        esac
        echo "All local library sources match the image."
        echo "   Compiling timescope-desktop v1.0"
        if [ "$RESULT" = rebuild ]; then
            echo "   Compiling extra-library v1.0"
            exit 0
        fi
        exit "$RESULT" ;;
    image) echo sha256:fixture ;;
    save) echo image > "$3" ;;
    *) exit 3 ;;
esac
""")
        docker.chmod(0o755)
        env = dict(os.environ, HOME=str(self.inputs), PATH=str(docker.parent) + os.pathsep + os.environ['PATH'])
        self.inputs.mkdir()
        # Keep the fake Docker log outside the tracked working tree.
        self.put('.gitignore', b'.qa/\ninputs/\n')

        def git(*args):
            return subprocess.check_output(['git', *args], cwd=self.root, env=env, text=True).strip()

        git('init', '-q')
        git('add', '.')
        git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'fixture')
        export = self.root / '.qa/exports' / git('rev-parse', 'HEAD')
        self.put('.qa/stale-file')
        for mode, result in [('7', 7), ('rebuild', 1), ('0', 0)]:
            run = subprocess.run(['sh', script], env=dict(env, RESULT=mode), capture_output=True)
            self.assertEqual(run.returncode, result, run.stderr)
            if result:
                self.assertFalse(export.exists())
                self.assertNotIn('save -o', (self.inputs / 'commands').read_text())
        subprocess.run(['sha256sum', '-c', 'timescope-turbo.tar.sha256'], cwd=export,
                       check=True, capture_output=True)

    def test_gnu_target_and_frozen_optimized_builds(self):
        self.assertEqual(set(ci.JOBS), {'turbo', 'check', 'windows', 'linux', 'both'})
        self.assertEqual(ci.JOBS['turbo'], ['turbo'])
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

    def test_turbo_build_is_standalone_and_stages_only_the_installer_and_hash_record(self):
        setup = f'target/{ci.GNU}/release/bundle/nsis/TimeScope_1.0_x64-setup.exe'
        commands = {}

        def run(name, command):
            commands[name] = command
            if name == 'desktop':
                self.put(setup, b'MZfixture')

        identity = {'revision': 'a' * 40}
        with patch.object(ci, 'ROOT', self.root), patch.object(ci, 'OUT', self.inputs), \
                patch.object(ci, 'source_identity', return_value=identity):
            ci.stage('turbo', run, identity, None)
        self.assertEqual(list(commands), ['npm', 'desktop'])
        self.assertIn('--offline', commands['npm'])
        build = commands['desktop']
        self.assertEqual(build[build.index('--target') + 1], ci.GNU)
        self.assertEqual(build[build.index('--bundles') + 1], 'nsis')
        self.assertIn('--frozen', build)
        hook = json.loads(build[build.index('--config') + 1])['build']['beforeBuildCommand']
        self.assertIn('build:webgpu -- --dist ../.qa/offline-ci/renderer/package', hook)
        output = self.inputs / 'packages/turbo'
        name = Path(setup).name
        self.assertEqual({p.name for p in output.iterdir()}, {name, 'artifacts.json'})
        record = json.loads((output / 'artifacts.json').read_text())
        self.assertEqual(record['job'], 'turbo')
        self.assertEqual(record['sha256'], {name: ci_inputs.digest(self.root / setup)})
        self.assertFalse(record['release_clearance'])

    def test_turbo_rejects_missing_empty_ambiguous_and_previous_installers(self):
        for case in ['missing', 'empty', 'multiple', 'previous']:
            with self.subTest(case=case), patch.object(ci, 'ROOT', self.root / case):
                bundle = ci.ROOT / 'target' / ci.GNU / 'release/bundle/nsis'
                setup = bundle / 'TimeScope_1.0_x64-setup.exe'
                if case == 'previous':
                    self.put(setup, b'MZprevious')

                def run(name, command):
                    self.assertNotEqual(case, 'previous')
                    if name == 'desktop' and case != 'missing':
                        self.put(setup, b'' if case == 'empty' else b'MZfixture')
                    if name == 'desktop' and case == 'multiple':
                        self.put(bundle / 'other.exe')

                with self.assertRaisesRegex(ValueError, 'installer'):
                    ci.turbo_installer(run, self.inputs)
        self.assertFalse(self.inputs.exists())

    def test_offline_inputs_match_both_locks_and_terrain(self):
        self.put('Cargo.lock')
        lock = self.put('frontend/package-lock.json')
        data = self.put('inputs/balanced.cterrain')
        self.put('assets/terrain/README.md')
        sources = self.put('inputs/' + ci_inputs.DEPENDENCIES)
        ci.write_json(self.root / 'assets/data-assets.json', {
            'terrain': {'bytes': data.stat().st_size, 'sha256': ci_inputs.digest(data)}})
        ci.write_json(self.inputs / 'common.json', {'locks': ci_inputs.locks(self.root)})
        renderer = self.inputs / ci_inputs.RENDERER
        with tarfile.open(renderer, 'w:gz') as archive:
            archive.add(lock, arcname='package/package.json')
        with patch.object(ci_inputs, 'verify_installer_inputs') as verify:
            with self.assertRaisesRegex(ValueError, 'WebGPU renderer'):
                ci_inputs.prepare('turbo', self.inputs, self.root)
            verify.reset_mock()
            with patch.object(ci_inputs, 'RENDERER_SHA256', ci_inputs.digest(renderer)):
                ci_inputs.prepare('turbo', self.inputs, self.root)
            verify.assert_called_once()
        path = self.root / '.qa/offline-ci/renderer/package/package.json'
        self.assertEqual(path.read_bytes(), lock.read_bytes())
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

    def test_turbo_direct_call_uses_the_primed_checkout(self):
        with patch.dict(os.environ, TIMESCOPE_TURBO='1', TS_TARGET='turbo'), \
                patch.object(ci, 'ROOT', self.root), patch('subprocess.run') as run:
            ci.execute('turbo')
            run.assert_called_once_with(['sh', 'ci/turbo.sh'], cwd=self.root, check=True)

    def test_turbo_requires_the_matching_image_and_job(self):
        with patch.dict(os.environ, TIMESCOPE_TURBO='0', TS_TARGET='turbo'):
            with self.assertRaisesRegex(ValueError, 'requires the Turbo image'):
                ci.execute('turbo')
        with patch.dict(os.environ, TIMESCOPE_TURBO='1', TS_TARGET='windows'):
            with self.assertRaisesRegex(ValueError, 'supports TS_TARGET=turbo only'):
                ci.execute('windows')

    @patch.dict(os.environ, TIMESCOPE_TURBO='0')
    def test_windows_image_cache_checks_the_full_build_profile(self):
        stamp = {'job': 'windows', 'image': 'image-seed', 'inputs': {'Cargo.lock': 'pinned'},
                 'config': {'Cargo.toml': 'hash', 'cargo-profile': 'v1'}, 'flags': 'same'}
        key = dict(stamp, image='local')
        with patch.object(ci, 'SEED', self.inputs), patch.object(ci, 'OUT', self.root / 'out'), \
                patch.object(ci_cache, 'ROOT', self.root):
            ci.write_json(self.inputs / 'identity.json', stamp)
            self.assertEqual(ci.restore_cache(key), 'cold')
            self.put('inputs/objects/release-1-deps/librawpointer.rlib')
            self.assertEqual(ci.restore_cache(key), 'precompiled')
            self.assertTrue((self.root / 'target' / ci.GNU / 'release/deps/librawpointer.rlib').is_file())
            self.assertEqual(ci.restore_cache(dict(key, flags='different')), 'cold')
            self.assertEqual(ci.restore_cache(dict(key, inputs={'Cargo.lock': 'changed'})), 'cold')
            self.assertEqual(ci.restore_cache(dict(key, config={'cargo-profile': 'v2'})), 'cold')

    def test_turbo_has_inputs_for_every_local_library(self):
        for package, files in ci_turbo.sources(ci.ROOT).items():
            self.assertTrue(files, f'No local sources for {package}')

    def test_turbo_reuses_only_identical_local_libraries(self):
        core = self.put('src/lib.rs')
        self.put('samples/demo.chronoscope')
        self.put('src-tauri/window-capture/src/lib.rs')
        for package in ('argmin', 'calamine'):
            self.put(f'vendor/{package}/src/lib.rs')
        self.put('inputs/objects/release/build/host')
        stamp = ci_turbo.sources(self.root)
        self.assertTrue(all(stamp.values()))
        ci.write_json(self.inputs / 'libraries.json', stamp)
        # Changes to embedded assets and additions/removals matter even when
        # checkout timestamps predate the image. Desktop changes are independent.
        self.put('samples/demo.chronoscope', b'edited')
        self.put('src-tauri/src/main.rs', b'new desktop')
        self.put('vendor/argmin/src/new.rs')
        (self.root / 'vendor/calamine/src/lib.rs').unlink()
        os.utime(core, (123, 123))
        with patch('subprocess.run') as run:
            ci_turbo.restore(self.root, ci.GNU, self.inputs)
        run.assert_called_once_with(
            ['cargo', 'clean', '--frozen', '--release', '--target', ci.GNU,
             '-p', 'timescope', '-p', 'argmin', '-p', 'calamine'], cwd=self.root, check=True)
        self.assertEqual(core.stat().st_mtime, 123)
        self.assertEqual((self.root / 'src-tauri/window-capture/src/lib.rs').stat().st_mtime, 1)
        self.assertTrue((self.root / 'target/release/build/host').is_file())

    def test_turbo_does_not_export_desktop_outputs_or_linked_inputs(self):
        with patch('ci_turbo.clean'):
            for name in ('setup.EXE', 'setup.msi', 'timescope-desktop.d', 'timescope_desktop.d'):
                path = self.put('target/release/' + name)
                with self.assertRaisesRegex(ValueError, 'desktop output'):
                    ci_turbo.prepare(self.root, ci.GNU, self.inputs)
                path.unlink()
        self.put('src/lib.rs')
        (self.root / 'src/alias.rs').symlink_to('lib.rs')
        with self.assertRaisesRegex(ValueError, 'Unexpected link'):
            ci_turbo.sources(self.root)

    def test_turbo_requires_compatible_objects_and_limits_zlib_to_installer(self):
        key = {'job': 'windows', 'image': 'local', 'config': {'cargo-profile': ci_turbo.PROFILE}}
        with patch.dict(os.environ, TIMESCOPE_TURBO='1'), patch.object(ci, 'SEED', self.inputs):
            ci.write_json(self.inputs / 'identity.json', dict(key, image='image-seed'))
            with self.assertRaisesRegex(ValueError, 'missing compiled objects'):
                ci.restore_cache(key)
            self.put('inputs/objects/release/build/host')
            with self.assertRaisesRegex(ValueError, 'different config'):
                ci.restore_cache(dict(key, config={'cargo-profile': 'v1'}))
            with patch('ci_turbo.restore') as restore:
                self.assertEqual(ci.restore_cache(key), 'precompiled')
                restore.assert_called_once_with(ci.ROOT, ci.GNU, self.inputs)
            self.assertNotIn('zlib', ' '.join(ci.windows_command()))
            self.assertIn('zlib', ' '.join(ci.windows_command(installer_only=True)))
        with patch.dict(os.environ, TIMESCOPE_TURBO='0'):
            self.assertNotIn('zlib', ' '.join(ci.windows_command(installer_only=True)))

    @patch.dict(os.environ, TIMESCOPE_TURBO='0')
    def test_cross_cache_separates_host_and_target_and_omits_application(self):
        with patch.object(ci_cache, 'ROOT', self.root), patch.object(ci, 'OUT', self.inputs), \
                patch.object(ci, 'SEED', self.root / 'empty-seed'):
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
