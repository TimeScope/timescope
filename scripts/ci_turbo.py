"""Reuse the Windows library build only for byte-identical local sources."""
import json
import os
import shutil
import subprocess

import ci_inputs

PROFILE = {
    'CARGO_PROFILE_RELEASE_LTO': 'off',
    'CARGO_PROFILE_RELEASE_CODEGEN_UNITS': '16',
    # Optimize host macros, including the Brotli encoder Tauri runs on every build.
    'CARGO_PROFILE_RELEASE_BUILD_OVERRIDE_OPT_LEVEL': '3',
}
# Include build scripts, rerun-if-changed paths and embedded resources. Keep
# these in sync with the filtered BuildKit context in ci/Dockerfile.dockerignore.
LIBRARIES = {
    'timescope': ('src/**/*', 'build.rs', 'native/*.swift', 'browser/webmcp-extension/**/*',
                  'samples/*.chronoscope', 'samples/columbia-river-gorge.timescope.zip'),
    'timescope-window-capture': ('src-tauri/window-capture/Cargo.toml', 'src-tauri/window-capture/src/**/*',
                                 'src-tauri/window-capture/build.rs', 'src-tauri/window-capture/Recording.swift'),
    'argmin': ('vendor/argmin/**/*',),
    'calamine': ('vendor/calamine/**/*',),
    'rstar': ('vendor/rstar/**/*',),
}


def sources(root):
    result = {}
    for package, patterns in LIBRARIES.items():
        files = {}
        for pattern in patterns:
            for path in root.glob(pattern):
                if path.is_symlink():
                    raise ValueError(f'Unexpected link in library inputs: {path}')
                if path.is_file():
                    files[str(path.relative_to(root))] = ci_inputs.digest(path)
        result[package] = files
    return result


def clean(root, target, packages):
    args = [arg for name in packages for arg in ('-p', name)]
    subprocess.run(['cargo', 'clean', '--frozen', '--release', '--target', target, *args], cwd=root, check=True)


def prepare(root, target, seed):
    # The desktop is a stub used to select the real dependency features. Only
    # keep the complete compiler outputs of its dependencies and libraries.
    clean(root, target, ['timescope-desktop'])
    objects = root / 'target'
    for path in objects.rglob('*'):
        if path.is_symlink():
            raise ValueError(f'Unexpected link in compiled objects: {path}')
        if path.suffix.lower() in ('.exe', '.msi') or path.name.startswith(('timescope-desktop', 'timescope_desktop')):
            raise ValueError(f'Unexpected desktop output: {path}')
    seed.mkdir()
    (seed / 'libraries.json').write_text(json.dumps(sources(root), sort_keys=True))
    shutil.move(objects, seed / 'objects')


def restore(root, target, seed):
    expected = json.loads((seed / 'libraries.json').read_text())
    current = sources(root)
    changed = []
    for package, files in current.items():
        if not files or files != expected.get(package):
            changed.append(package)
            continue
        # Git checkout times are newer than the image. Only normalize times in
        # the disposable checkout after verifying every path and byte.
        for name in files:
            os.utime(root / name, (1, 1))
    shutil.copytree(seed / 'objects', root / 'target')
    if changed:
        print('Rebuilding changed libraries: ' + ', '.join(changed), flush=True)
        clean(root, target, changed)
    else:
        print('All local library sources match the image.', flush=True)
