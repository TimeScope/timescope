"""Freeze CI inputs during image preparation. Jobs only read and verify them."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile

import package_dependency_sources
import windows_release

ROOT = Path(__file__).resolve().parents[1]
INPUTS = Path(os.environ.get('TIMESCOPE_INPUTS', '/opt/timescope/inputs'))
TERRAIN = 'balanced.cterrain'
RENDERER = 'cesium-renderer-webgpu.tgz'
RENDERER_SHA256 = 'd6cc4eb460ce3f9c575684083c4bcc62b488bf833c87aeeb65615d8b6dd37d01'
DEPENDENCIES = 'chronoscope-dependency-sources.tar.xz'
INSTALLER = 'chronoscope-windows-installer-sources.tar.xz'
LOADER = '86545b66cdb0603bc26b626fb9ad610cb6e71f28d468f5ea66df23b03dda96d5'
PROVENANCE = windows_release.PROVENANCE


def digest(path):
    if path.is_symlink() or not path.is_file():
        raise ValueError(f'Missing regular input {path}')
    with path.open('rb') as source:
        return hashlib.file_digest(source, 'sha256').hexdigest()


def verified_renderer(inputs):
    archive = inputs / RENDERER
    if digest(archive) != RENDERER_SHA256:
        raise ValueError('WebGPU renderer does not match the pinned package')
    return archive


def locks(root=ROOT):
    return {name: digest(root / name) for name in
            ('Cargo.lock', 'frontend/package-lock.json', 'assets/data-assets.json')}


def nsis_payloads(directory):
    """GNU uses Debian NSIS, not the native MSVC toolchain's downloaded NSIS."""
    files = {}
    for name in ('System.dll', 'nsDialogs.dll', 'StartMenu.dll'):
        files['$PLUGINSDIR/' + name] = {
            'source_group': 'nsis-source',
            'sha256': [digest(directory / 'Plugins/x86-unicode' / name)]}
    bitmaps = sorted({digest(p) for p in (directory / 'Contrib/Graphics/Wizard').glob('*.bmp')})
    if not bitmaps:
        raise ValueError('NSIS wizard graphics missing')
    files['$PLUGINSDIR/modern-wizard.bmp'] = {'source_group': 'nsis-source', 'sha256': bitmaps}
    files['WebView2Loader.dll'] = {'source_group': 'webview2-loader', 'sha256': [LOADER]}
    return files


def verify_installer_inputs():
    # Use only the verified, already provisioned toolchain. No Tauri fallback download.
    info = windows_release.metadata()
    plugin = info['tauri_plugin_binary']
    base = Path(os.environ['XDG_CACHE_HOME']) / 'tauri/NSIS-plugins' / ('nsis_tauri_utils-' + plugin['version'])
    for relative, expected in plugin['dll_sha256'].items():
        if digest(base / relative) != expected:
            raise ValueError('Changed NSIS plugin ' + relative)
    for name, expected in info['retained_notices'].items():
        if digest(ROOT / 'assets/licenses/windows-installer' / name) != expected:
            raise ValueError('Changed installer notice ' + name)


def windows_inputs():
    verify_installer_inputs()
    version = subprocess.check_output(['dpkg-query', '-W', '-f=${source:Version}', 'nsis'], text=True)
    return {'provenance': digest(ROOT / PROVENANCE), 'nsis': version,
            'payloads': nsis_payloads(Path('/usr/share/nsis'))}


def installer_sources(metadata, debian):
    # Debian's authenticated source package must match the actual Linux bundler.
    version = metadata['nsis']
    dsc = debian / f'nsis_{version}.dsc'
    if not dsc.is_file() or f'Version: {version}' not in dsc.read_text().splitlines():
        raise ValueError('Matching Debian nsis source metadata missing')
    with tempfile.TemporaryDirectory() as temp:
        folder = Path(temp) / 'sources'
        shutil.copytree(debian, folder / 'debian')
        shutil.copyfile('/usr/share/doc/nsis/copyright', folder / 'debian/copyright')
        info = windows_release.metadata()
        for name in ('tauri', 'nsis-tauri-utils'):
            source = windows_release.checked_download(info['sources'][name], Path(temp) / 'cache')
            (folder / (name + '-source.tar.gz')).write_bytes(source)
        (folder / 'SOURCE-ACCESS.json').write_text(json.dumps({
            **metadata, 'sources': {k: v for k, v in info['sources'].items() if k != 'nsis'},
            'debian': {f.name: digest(f) for f in (folder / 'debian').iterdir()},
            'instructions': f'Extract with dpkg-source -x debian/{dsc.name} and follow debian/rules.'
        }, indent=2))
        with tarfile.open(INPUTS / INSTALLER, 'w:xz', preset=1) as out:
            out.add(folder, arcname='chronoscope-windows-installer-sources')


def freeze(kind):
    INPUTS.mkdir(parents=True, exist_ok=True)
    if kind == 'windows':
        data = windows_inputs()
        installer_sources(data, Path('/tmp/nsis-source'))
        data['installer_sources'] = digest(INPUTS / INSTALLER)
    else:
        terrain = json.loads((ROOT / 'assets/data-assets.json').read_text())['terrain']
        if digest(INPUTS / TERRAIN) != terrain['sha256']:
            raise ValueError('Image terrain mismatch')
        data = {'locks': locks()}
        if kind == 'quick':
            verify_installer_inputs()
            verified_renderer(INPUTS)
        else:
            package_dependency_sources.collect(INPUTS / DEPENDENCIES, snapshot=True)
            data['sources'] = digest(INPUTS / DEPENDENCIES)
    manifest = 'windows.json' if kind == 'windows' else 'common.json'
    (INPUTS / manifest).write_text(json.dumps(data, indent=2) + '\n')


def prepare(job, inputs=INPUTS, root=ROOT):
    common = json.loads((inputs / 'common.json').read_text())
    if common['locks'] != locks(root):
        raise ValueError('Offline inputs are stale. Refresh the image for these lockfiles and data manifest.')
    entry = json.loads((root / 'assets/data-assets.json').read_text())['terrain']
    source = inputs / TERRAIN
    target = root / 'assets/terrain' / TERRAIN
    if digest(source) != entry['sha256'] or source.stat().st_size != entry['bytes']:
        raise ValueError('Invalid offline terrain')
    if target.is_symlink() or (target.exists() and digest(target) != entry['sha256']):
        raise ValueError('Refusing to overwrite changed terrain')
    if not target.exists():
        shutil.copyfile(source, target)
    if job == 'sources' and digest(inputs / DEPENDENCIES) != common['sources']:
        raise ValueError('Offline dependency source archive mismatch')
    if job == 'quick':
        verify_installer_inputs()
        with tarfile.open(verified_renderer(inputs), 'r:gz') as archive:
            target = root / '.qa/offline-ci/renderer'
            target.mkdir(parents=True, exist_ok=False)
            archive.extractall(target, filter='data')
    if job == 'windows':
        meta = json.loads((inputs / 'windows.json').read_text())
        if meta.pop('installer_sources') != digest(inputs / INSTALLER) or meta != windows_inputs():
            raise ValueError('Windows packaging inputs differ from the pinned image')
        return meta['payloads']


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('snapshot', choices=['quick', 'common', 'windows'])
    if os.environ.get('TIMESCOPE_OFFLINE') == '1':
        parser.error('Image preparation is separate from offline jobs')
    freeze(parser.parse_args(argv).snapshot)


if __name__ == '__main__':
    main()
