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
sys.path.insert(0, str(workspace / 'scripts'))
import ci

# The recipe contains only workspace stubs. Their outputs never enter the dependency cache.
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
ci.save_cache(key)
shutil.move(ci.OUT / 'cache', '/opt/timescope/precompiled')
shutil.rmtree(workspace)
