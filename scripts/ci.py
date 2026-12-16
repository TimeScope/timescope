#!/usr/bin/env python3
"""Offline Linux jobs for TimeScope. No CI provider API or release credentials."""
import argparse
import json
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import sys
import tempfile
import time

import build_portable
import ci_cache
import ci_inputs as inputs
import ci_turbo
import ci_verification as verification
import package_linux_deb as deb
import package_source
import package_tester
from validation_suites import load_suites

ROOT = inputs.ROOT
OUT = ROOT / '.qa/offline-ci'
SHARED = OUT / 'shared'
DIST = ROOT / 'frontend/dist'
GNU = 'x86_64-pc-windows-gnu'
SEED = Path('/opt/timescope/precompiled')
# Previous public quick image (097f6ae). The compile settings are unchanged.
LEGACY_CI = 'f337137774c7d07e45659d22c4dc42614a8a1096f8627493da5ddabe6bc4825b'
JOBS = {
    'quick': ['quick'],
    'check': ['check'],
    'windows': ['check', 'sources', 'windows'],
    'linux': ['check', 'sources', 'linux'],
    'both': ['check', 'sources', 'windows', 'linux'],
}
PYTHON = [sys.executable, '-B']
NPM = ['npm', '--prefix', 'frontend']


def write_json(path, data):
    path.parent.mkdir(exist_ok=True, parents=True)
    path.write_text(json.dumps(data, sort_keys=True, indent=2) + '\n')


def capture(*args):
    return subprocess.check_output(args, cwd=ROOT, text=True).strip()


def source_identity():
    revision = capture('git', 'rev-parse', 'HEAD')
    if revision != os.environ.get('CI_COMMIT_SHA', revision) or capture('git', 'status', '--porcelain'):
        raise ValueError('Expected a clean checkout of the selected commit')
    return {'revision': revision, 'pipeline': os.environ.get('CI_PIPELINE_ID', 'local'),
            'inputs': inputs.locks()}


def verify_shared(identity, shared=SHARED, dist=DIST):
    receipt = json.loads((shared / 'receipt.json').read_text())
    if receipt['identity'] != identity or receipt['frontend'] != verification.hashes(dist):
        raise ValueError('Shared frontend, inputs or pipeline changed')
    if receipt['reports'] != {n: inputs.digest(shared / n) for n in ('source.json', 'contracts.json')}:
        raise ValueError('Shared verification report changed')
    verification.verify_reports(shared / 'source.json', shared / 'contracts.json', identity['revision'])


def profile_key(job, identity, image):
    # A source edit should not discard third-party objects. Cargo checks fingerprints too.
    config = {n: inputs.digest(ROOT / n) for n in
              ('Cargo.toml', 'src-tauri/Cargo.toml', '.cargo/config.toml')}
    # Edits to logging and packaging don't invalidate compiled libraries.
    config['cargo-profile'] = ci_turbo.PROFILE if turbo() else 'v1'
    return {'job': job, 'inputs': identity['inputs'], 'config': config, 'image': image,
            'compiler': capture('rustc', '-Vv'), 'flags': os.environ['CARGO_ENCODED_RUSTFLAGS']}


def cache_mismatch(cache, key):
    stamp = cache / 'identity.json'
    if cache.is_symlink() or stamp.is_symlink():
        raise ValueError('Refusing linked cache')
    if not stamp.is_file():
        return 'missing identity.json'
    try:
        actual = json.loads(stamp.read_text())
    except (OSError, ValueError):
        return 'unreadable identity.json'
    if not isinstance(actual, dict):
        return 'invalid identity.json'
    config = actual.get('config')
    if (cache == SEED and key['job'] == 'windows' and isinstance(config, dict)
            and config.get('scripts/ci.py') == LEGACY_CI):
        del config['scripts/ci.py']
        config['cargo-profile'] = 'v1'
    if actual != key:
        return 'different ' + ', '.join(sorted(k for k in actual.keys() | key.keys()
                                               if k not in key or k not in actual or actual[k] != key[k]))
    if not (cache / 'objects').is_dir():
        return 'missing compiled objects'
    return None


def turbo():
    return os.environ.get('TIMESCOPE_TURBO') == '1'


def restore_cache(key):
    cache = OUT / 'cache'
    if not turbo() and cache_mismatch(cache, key) is None:
        ci_cache.restore(cache / 'objects', job=key['job'])
        return 'restored'
    reason = cache_mismatch(SEED, dict(key, image='image-seed'))
    if reason is None:
        if turbo():
            ci_turbo.restore(ROOT, GNU, SEED)
        else:
            ci_cache.restore(SEED / 'objects', job=key['job'])
        return 'precompiled'
    if turbo():
        raise ValueError(f'Incompatible turbo image ({reason}). Check the mirrored image and build inputs.')
    print(f'Cold Rust build. Image cache unavailable ({reason}). '
          'Check the mirrored image digest, checkout path and build inputs.', flush=True)
    return 'cold'


def save_cache(key):
    cache = OUT / 'cache'
    (cache / 'identity.json').unlink(missing_ok=True)
    used = ci_cache.prepare(cache / 'objects', job=key['job'])
    write_json(cache / 'identity.json', key)
    return used


def windows_command(*, quick=False):
    # A standalone job prepares the web assets here. Full builds reuse check's output.
    hook = ('npm --prefix frontend run build:webgpu -- --dist ../.qa/offline-ci/renderer/package'
            if quick else 'python3 -B scripts/ci.py verify-frontend')
    settings = {'build': {'beforeBuildCommand': hook}}
    if quick and turbo():
        settings['bundle'] = {'windows': {'nsis': {'compression': 'zlib'}}}
    config = json.dumps(settings)
    return [*NPM, 'run', 'tauri', '--', 'build', '--target', GNU, '--bundles', 'nsis',
            '--config', config, '--', '--frozen', '--timings']


def desktop_commands(job):
    target = ['--target', GNU] if job == 'windows' else []
    lint = ['cargo', 'clippy', '--frozen', '--release', '-p', 'timescope-desktop', *target, '--', '-D', 'warnings']
    if job == 'windows':
        # The Tauri CLI adds WebView2Loader.dll to Windows GNU installers.
        build = windows_command()
    else:
        # The system-library .deb packager needs the ELF only, no AppImage tooling.
        build = ['cargo', 'build', '--frozen', '--release', '--timings', '-p', 'timescope-desktop']
    return lint, build


def install_frontend(run):
    run('npm', [*NPM, 'ci', '--offline', '--no-audit', '--no-fund'])


def check(run, identity):
    SHARED.mkdir(exist_ok=True, parents=True)
    (SHARED / 'receipt.json').unlink(missing_ok=True)
    install_frontend(run)
    # The Linux SDK test needs the unpacked pkg-config crate. A clean image
    # contains only archives. Resolve the core graph offline before the tests.
    run('cargo-inputs', ['cargo', 'tree', '--frozen', '-p', 'timescope', '--depth', '0'])
    checks = [*PYTHON, 'scripts/source_checks.py']
    run('source', [*checks, '--ci-profile', '--packaging', '--report', SHARED / 'source.json'])
    run('cli', ['cargo', 'build', '--profile', 'ci', '--frozen', '--timings',
                '-p', 'timescope', '--bin', 'timescope'])
    cli = ROOT / 'target/ci/timescope'
    os.environ['CHRONOSCOPE_CLI'] = str(cli)
    run('contracts', [*checks, '--contracts-only', '--cli', cli, '--report', SHARED / 'contracts.json'])
    run('frontend', ['npm', 'run', 'build'])
    for script in load_suites()['smoke']:
        run(script, ['node', ROOT / 'frontend/scripts' / script])
    verification.verify_reports(SHARED / 'source.json', SHARED / 'contracts.json', identity['revision'])
    write_json(SHARED / 'receipt.json', {
        'identity': identity, 'frontend': verification.hashes(DIST),
        'reports': {n: inputs.digest(SHARED / n) for n in ('source.json', 'contracts.json')},
        'image': os.environ.get('CI_JOB_IMAGE'), 'cli': inputs.digest(cli),
    })


def quick_installer(run, output):
    bundle = ROOT / 'target' / GNU / 'release/bundle/nsis'
    if any(bundle.glob('*.exe')):
        raise ValueError('Use a clean workspace without previous installers')
    install_frontend(run)
    run('desktop', windows_command(quick=True))
    installers = list(bundle.glob('*.exe'))
    if len(installers) != 1 or not installers[0].name.endswith('_x64-setup.exe'):
        raise ValueError('Expected one Windows x64 installer')
    installer = installers[0]
    if installer.is_symlink() or not installer.is_file():
        raise ValueError('Expected a regular installer file')
    with installer.open('rb') as file:
        if file.read(2) != b'MZ':
            raise ValueError('Missing Windows installer header')
    output.mkdir()
    shutil.copyfile(installer, output / installer.name)


def stage(job, run, identity, payloads):
    if job != 'quick':
        verify_shared(identity)
    with tempfile.TemporaryDirectory() as temp:
        output = Path(temp) / 'package'
        if job == 'quick':
            quick_installer(run, output)
        elif job == 'sources':
            output.mkdir()
            package_source.package_source(ROOT, output / 'chronoscope-source.zip')
            shutil.copyfile(inputs.INPUTS / inputs.DEPENDENCIES, output / inputs.DEPENDENCIES)
        else:
            if job == 'windows':
                install_frontend(run)
            else:
                deb.ubuntu_guard()
            lint, build = desktop_commands(job)
            run('desktop-lint', lint)
            run('desktop', build)
            verify_shared(identity)
            target = 'windows-x86_64' if job == 'windows' else deb.TARGET
            package_tester.stage(target, output, 256 * 1024**2, gnu_inputs=payloads)
            if job == 'windows':
                shutil.copyfile(inputs.INPUTS / inputs.INSTALLER, output / inputs.INSTALLER)
        if source_identity() != identity:
            raise ValueError('Source checkout changed during staging')
        # Keep user-visible artifacts separate from the cache and share only the selected OS.
        files = {p.name: inputs.digest(p) for p in output.iterdir()}
        write_json(output / 'artifacts.json', {'identity': identity, 'job': job, 'sha256': files,
                                              'image': os.environ.get('CI_JOB_IMAGE'),
                                              'release_clearance': False})
        destination = OUT / 'packages' / job
        if destination.exists():
            raise ValueError(f'Use a clean job workspace. Output already exists at {destination}')
        destination.parent.mkdir(exist_ok=True, parents=True)
        shutil.move(output, destination)


def environment():
    if platform.system() != 'Linux' or platform.machine() != 'x86_64':
        raise ValueError('The offline jobs run in Linux x86-64 containers')
    image = os.environ.get('CI_JOB_IMAGE', 'local')
    if os.environ.get('GITLAB_CI') and not re.fullmatch(r'[^\s@]+@sha256:[0-9a-f]{64}', image):
        raise ValueError('Use a digest-pinned image from your internal registry')
    if any(os.environ.get(k) for k in ('CARGO_TARGET_DIR', 'CARGO_BUILD_TARGET', 'RUSTFLAGS',
                                     'CARGO_ENCODED_RUSTFLAGS', 'RUSTC_WRAPPER')) or any(k.startswith('CARGO_PROFILE_') for k in os.environ):
        raise ValueError('CI owns target paths, profiles and compiler flags')
    os.environ.update(CARGO_NET_OFFLINE='true', CARGO_INCREMENTAL='0', TIMESCOPE_OFFLINE='1',
                      npm_config_offline='true', npm_config_audit='false', npm_config_fund='false',
                      npm_config_update_notifier='false', PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD='1',
                      PYTHONDONTWRITEBYTECODE='1')
    if turbo():
        # Keep HOME remapping identical even on runners with a custom user.
        home = OUT / 'build-home'
        home.mkdir(parents=True, exist_ok=True)
        os.environ.update(ci_turbo.PROFILE, HOME=str(home))
    os.environ.update(build_portable.build_environment(os.environ))
    if not capture('rustc', '-V').startswith('rustc 1.100.1 ') or not capture('node', '-v').startswith('v26.'):
        raise ValueError('Expected image with Rust 1.100.1 and Node 26')
    return image


def execute(job):
    selection = os.environ.get('TS_TARGET')
    if selection is not None and job not in JOBS.get(selection, []):
        raise ValueError('Unexpected job for TS_TARGET')
    if turbo() and job != 'quick':
        raise ValueError('The turbo image supports TS_TARGET=quick only')
    primed = job == 'quick' and os.environ.get('TIMESCOPE_PRIMED_QUICK') == '1'
    if primed and ROOT != Path('/tmp/timescope'):
        # Direct scripts/ci.py callers must use the same path as ci/quick.sh.
        subprocess.run(['sh', 'ci/quick.sh'], cwd=ROOT, check=True)
        return
    image = environment()
    print(f'Building {job} with image {image} in {ROOT}', flush=True)
    identity = source_identity()
    payloads = inputs.prepare(job)
    report = {'identity': identity, 'image': image, 'job': job, 'passed': False, 'seconds': {}}
    started = time.monotonic()

    def run(name, command):
        print(f'Running {name}', flush=True)
        begin = time.monotonic()
        try:
            subprocess.run(command, check=True, cwd=ROOT)
        finally:
            report['seconds'][name] = round(time.monotonic() - begin, 2)

    try:
        if job != 'sources':
            key = profile_key('windows' if job == 'quick' else job, identity, image)
            report['cache'] = restore_cache(key)
            print(f"Rust cache = {report['cache']}", flush=True)
        if job == 'check':
            check(run, identity)
        else:
            stage(job, run, identity, payloads)
        # The primed quick workspace is disposable. Its cache never reaches GitLab.
        if job != 'sources' and not primed:
            try:
                report['cache_bytes'] = save_cache(key)
            except OSError as exc:
                print(f'Optional cache write failed: {exc}', file=sys.stderr)
        report['passed'] = True
    finally:
        report['total_seconds'] = round(time.monotonic() - started, 2)
        write_json(OUT / 'timings' / (job + '.json'), report)
        print(json.dumps(report))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['plan', 'quick', 'check', 'sources', 'build', 'verify-frontend'])
    parser.add_argument('target', nargs='?', choices=JOBS)
    args = parser.parse_args()
    if args.action == 'plan' and args.target:
        print(json.dumps(JOBS[args.target]))
    elif args.action == 'verify-frontend' and not args.target:
        verify_shared(source_identity())
    elif args.action == 'build' and args.target in ('windows', 'linux'):
        execute(args.target)
    elif args.action in ('quick', 'check', 'sources') and not args.target:
        execute(args.action)
    else:
        parser.error('Use plan quick|check|windows|linux|both, quick, check, sources, or build windows|linux')


if __name__ == '__main__':
    main()
