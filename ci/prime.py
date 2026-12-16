"""Optional Docker build step. Compile dependency objects with the shipping Cargo features."""
from pathlib import Path
import os
import shutil
import subprocess
import sys

job = sys.argv[1]
workspace = Path(sys.argv[2])
if not workspace.is_absolute() or '..' in workspace.parts or workspace.exists():
    raise ValueError('Use a new absolute path matching the future CI checkout')
root = Path('/recipe')
shutil.copytree(root, workspace, ignore=shutil.ignore_patterns('node_modules', '__pycache__'))
os.chdir(workspace)
# The turbo recipe includes the real local library inputs, never the desktop.
turbo = os.environ.get('TIMESCOPE_TURBO') == '1'
if not Path('src-tauri/src/main.rs').exists():
    for manifest in [Path('Cargo.toml'), *Path('src-tauri').rglob('Cargo.toml')]:
        package = manifest.parent
        if turbo and package in (Path('.'), Path('src-tauri/window-capture')):
            continue
        (package / 'src').mkdir(exist_ok=True)
        if package != Path('src-tauri'):
            (package / 'src/lib.rs').write_text('')
        for stub in ['build.rs', 'src/main.rs'] if package in (Path('.'), Path('src-tauri')) else ['build.rs']:
            (package / stub).write_text('fn main() {}\n')
    for stub in ['examples/profile_open.rs', 'examples/profile_overview.rs', 'src-tauri/examples/apple_intents_qa.rs']:
        path = Path(stub)
        path.parent.mkdir(exist_ok=True)
        path.write_text('fn main() {}\n')

sys.path.insert(0, str(workspace / 'scripts'))
import ci
import ci_turbo

# Use the same feature selection and compiler settings as the offline job.
ci.environment()
key = ci.profile_key(job, {'inputs': ci.inputs.locks()}, 'image-seed')
command = ['cargo', 'build', '--frozen']
if job == 'check':
    command += ['--profile', 'ci', '-p', 'timescope', '--bin', 'timescope']
else:
    command += ['--release', '-p', 'timescope-desktop']
    if job == 'windows':
        command += ['--target', ci.GNU]
subprocess.run(command, check=True)
if turbo:
    ci_turbo.prepare(workspace, ci.GNU, ci.SEED)
    ci.write_json(ci.SEED / 'identity.json', key)
else:
    ci.save_cache(key)
    shutil.move(ci.OUT / 'cache', ci.SEED)
shutil.rmtree(workspace)
