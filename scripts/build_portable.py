#!/usr/bin/env python3
"""Run Cargo with private source paths remapped; preserve target flags/config.
Usage: python3 scripts/build_portable.py build --locked --release -p timescope
Also: python3 scripts/build_portable.py -- npm run bundle
"""
import os
from pathlib import Path
import subprocess
import sys
from validation_runtime import prepare_command

root = Path(__file__).resolve().parent.parent

def build_environment(environ, config_flags=()):
    env = dict(environ)
    # Cargo RUSTFLAGS splits by whitespace, not shell quoting; preserve backslashes.
    # Arguments containing spaces require unit-separated CARGO_ENCODED_RUSTFLAGS.
    flags = ((env["CARGO_ENCODED_RUSTFLAGS"].split("\x1f") if env["CARGO_ENCODED_RUSTFLAGS"] else [])
             if "CARGO_ENCODED_RUSTFLAGS" in env
             else env["RUSTFLAGS"].split() if "RUSTFLAGS" in env else list(config_flags))
    # rustc tests mappings in reverse order: most specific prefixes go last.
    for source, destination in [(str(Path.home()), "/build-home"),
                                (str(Path(env.get("CARGO_HOME", str(Path.home()/".cargo"))).resolve()), "/cargo"),
                                (str(root), "/timescope")]:
        mapping = f"--remap-path-prefix={source}={destination}"
        if mapping not in flags:
            flags.append(mapping)
    env["CARGO_ENCODED_RUSTFLAGS"] = "\x1f".join(flags)
    env.pop("RUSTFLAGS", None)
    return env

def run_command(command, environment):
    command = prepare_command(command, root, environment)
    return subprocess.run(command, cwd=root, env=environment).returncode


def configured_flags_required(environ, command):
    """Accept empty or legacy jobs-only workspace config without guessing flags."""
    if 'RUSTFLAGS' in environ or 'CARGO_ENCODED_RUSTFLAGS' in environ:
        return False
    configs = [Path(environ.get('CARGO_HOME', str(Path.home()/'.cargo')))/'config.toml']
    configs += [directory/'.cargo'/'config.toml' for directory in [root, *root.parents]]
    configs += [path.with_name('config') for path in list(configs)]
    for path in configs:
        if not path.is_file():
            continue
        if path.resolve() == (root/'.cargo/config.toml').resolve():
            import re
            lines = [line.split('#', 1)[0].strip() for line in path.read_text().splitlines()]
            lines = [line for line in lines if line]
            if not lines or (len(lines) == 2 and lines[0] == '[build]' and re.fullmatch(r'jobs\s*=\s*1', lines[1])):
                continue  # No rustflags can be overridden by the remapping env.
        return True
    return (any(key.startswith('CARGO_TARGET_') and key.endswith('_RUSTFLAGS') for key in environ)
            or any(arg == '--config' or arg.startswith('--config=') for arg in command))


if __name__ == "__main__":
    args = sys.argv[1:]
    if args == ["--github-env"]:
        destination = os.environ.get("GITHUB_ENV")
        if not destination:
            raise SystemExit("GITHUB_ENV is required")
        if configured_flags_required(os.environ, ["cargo", "build"]):
            raise SystemExit("Unknown configured Cargo flags; provide the reviewed effective flags")
        value = build_environment(os.environ)["CARGO_ENCODED_RUSTFLAGS"]
        if "\n" in value or "\r" in value:
            raise SystemExit("Multiline Cargo flags are not supported")
        with open(destination, "a", encoding="utf-8") as output:
            output.write("CARGO_ENCODED_RUSTFLAGS=" + value + "\n")
        raise SystemExit(0)
    command = args[1:] if args[:1] == ["--"] else ["cargo", *args]
    if not args or not command:
        raise SystemExit(__doc__)
    # Cargo environment flags override target-specific config. Fail closed rather
    # than silently discard unknown configured flags. Explicit environment flags
    # retain Cargo's normal precedence and need no config merge.
    configured = []
    if configured_flags_required(os.environ, command):
        raise SystemExit("Configured Cargo flags detected. Set CARGO_ENCODED_RUSTFLAGS to the effective target rustflags before remapping; no configuration was changed.")
    raise SystemExit(run_command(command, build_environment(os.environ, configured)))
