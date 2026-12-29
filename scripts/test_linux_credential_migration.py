"""Manual Linux regression for the zbus 6 migration. Never use the desktop session."""
from contextlib import contextmanager
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tarfile
import tempfile
import time
import tomllib

ROOT = Path(__file__).resolve().parents[1]
PARENT = 'b02a60c7b848fb531a7b29cb06e61d851087e98e'
SERVICE = 'org.freedesktop.secrets'


def check_stack(source, major):
    packages = tomllib.loads((source / 'Cargo.lock').read_text())['package']
    for name in ('secret-service', 'zbus'):
        versions = [p['version'] for p in packages if p['name'] == name]
        if len(versions) != 1 or not versions[0].startswith(f'{major}.'):
            raise RuntimeError(f'Expected {name} {major}.x, found {versions}')
    store = next(p for p in packages if p['name'] == 'zbus-secret-service-keyring-store')
    if major == 5 and not store.get('source', '').startswith('registry+'):
        raise RuntimeError('Expected the pre-migration registry store')
    if major == 6 and 'source' in store:
        raise RuntimeError('Expected the locally patched store')


def build(source, target, major):
    check_stack(source, major)
    # Build only the credential module's direct dependencies in the actual
    # workspace. No alternate manifest, regenerated lock or app data required.
    artifacts = subprocess.check_output(
        ['cargo', 'build', '--locked', '--target-dir', target,
         '--message-format=json-render-diagnostics', '-p', 'keyring', '-p', 'sha2@0.10.9'],
        cwd=source, text=True)
    # Cargo can place transitive libraries in separate per-crate directories.
    # Include proc macros as well as ordinary libraries from this build.
    lib_dirs = {Path(filename).parent for message in map(json.loads, artifacts.splitlines())
                if message['reason'] == 'compiler-artifact'
                for filename in message['filenames'] if filename.endswith(('.rlib', '.so'))}
    debug = target / 'debug'
    shutil.copyfile(source / 'src/si/credentials.rs', target / 'credentials.rs')
    shutil.copyfile(ROOT / 'scripts/credential_migration.rs', target / 'probe.rs')
    probe = target / 'probe'
    subprocess.run(['rustc', '--edition=2021', target / 'probe.rs', '-o', probe,
                    *(f'-Ldependency={path}' for path in sorted(lib_dirs)),
                    '--extern', f'keyring={debug}/libkeyring.rlib',
                    '--extern', f'sha2={debug}/libsha2.rlib'], cwd=source, check=True)
    return probe


@contextmanager
def daemon(command, **kwargs):
    with subprocess.Popen(command, **kwargs) as process:
        try:
            yield process
        finally:
            process.terminate()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()


def exercise(old, new, session):
    def check_items(expected):
        # Count paths only. Detect duplicates or locked leftovers independently
        # of either revision's lookup and NoEntry handling.
        result = subprocess.check_output(
            ['busctl', '--address=' + session['env']['DBUS_SESSION_BUS_ADDRESS'],
             '--json=short', 'call', SERVICE, '/org/freedesktop/secrets',
             'org.freedesktop.Secret.Service', 'SearchItems', 'a{ss}', '1',
             'service', 'org.chronoscope.ai'], timeout=5, **session)
        unlocked, locked = json.loads(result)['data']
        if locked or len(unlocked) != expected:
            raise RuntimeError(f'Expected {expected} unlocked TimeScope items and none locked')

    def run(binary, phase):
        version = 'parent' if binary == old else 'current'
        print(f'{version}: {phase}', flush=True)
        subprocess.run([binary, phase], timeout=20, check=True, **session)

    check_items(0)
    try:
        run(old, 'seed')
        check_items(1)
        run(new, 'upgrade')
        check_items(1)
        run(old, 'replaced')
        run(new, 'delete')
        run(old, 'absent')
        run(new, 'absent')
        check_items(0)
    except BaseException:
        # Do not mask a broken delete by cleaning up before the absence checks.
        for binary in (new, old):
            try:
                run(binary, 'cleanup')
            except (OSError, subprocess.SubprocessError):
                print('Credential cleanup failed; discarding private keyring', file=sys.stderr)
        raise


def isolated_session(home, old, new):
    address = f'unix:path={home}/bus'
    env = {'PATH': os.environ['PATH'], 'HOME': str(home), 'DBUS_SESSION_BUS_ADDRESS': address}
    for name in ('RUNTIME_DIR', 'DATA_HOME', 'CONFIG_HOME', 'CACHE_HOME', 'STATE_HOME'):
        path = home / name
        path.mkdir(mode=0o700)
        env['XDG_' + name] = str(path)
    (home / 'profile').mkdir(mode=0o700)
    session = dict(cwd=home, env=env)

    def wait_for_owner(process, name):
        # Ask the bus itself so polling cannot auto-activate another keyring.
        for _ in range(100):
            if process.poll() is not None:
                raise RuntimeError(f'{name} exited during startup')
            result = subprocess.run(
                ['busctl', '--address=' + address, 'call', 'org.freedesktop.DBus',
                 '/org/freedesktop/DBus', 'org.freedesktop.DBus',
                 'GetConnectionUnixProcessID', 's', name],
                capture_output=True, text=True, timeout=3, **session)
            if result.returncode == 0:
                if result.stdout.strip() != f'u {process.pid}':
                    raise RuntimeError(f'Unexpected owner of {name}')
                return
            time.sleep(0.05)
        raise RuntimeError(f'Timed out waiting for {name}')

    with daemon(['dbus-daemon', '--session', '--nofork', '--address=' + address], **session) as bus:
        wait_for_owner(bus, 'org.freedesktop.DBus')
        with daemon(['gnome-keyring-daemon', '--foreground', '--unlock', '--components=secrets'],
                    stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, **session) as keyring:
            keyring.stdin.write(os.urandom(24).hex().encode())
            keyring.stdin.close()
            wait_for_owner(keyring, SERVICE)
            exercise(old, new, session)


def main():
    if sys.platform != 'linux':
        sys.exit('Linux required; migration test did not run')
    required = ('git', 'cargo', 'rustc', 'dbus-daemon', 'busctl', 'gnome-keyring-daemon')
    missing = [name for name in required if not shutil.which(name)]
    if missing:
        sys.exit('Migration test did not run. Missing: ' + ', '.join(missing))
    with tempfile.TemporaryDirectory(prefix='timescope-build-') as tmp:
        work = Path(tmp).resolve()
        parent = work / 'parent'
        archive = work / 'parent.tar'
        subprocess.run(['git', 'archive', '--output', archive, PARENT], cwd=ROOT, check=True)
        with tarfile.open(archive) as source:
            source.extractall(parent, filter='data')
        old = build(parent, work / 'old', 5)
        new = build(ROOT, work / 'new', 6)
        # Keep the D-Bus socket path short and independent of the caller's TMPDIR.
        with tempfile.TemporaryDirectory(prefix='ts-', dir='/tmp') as home:
            isolated_session(Path(home), old, new)
    print('Linux credential migration passed')


if __name__ == '__main__':
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    main()
