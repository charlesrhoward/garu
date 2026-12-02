"""Publish four locked Cargo release builds, then activate their verified installer."""

import argparse
import hashlib
from pathlib import Path
import subprocess

HERE = Path(__file__).resolve().parent
ORIGIN = "https://garu-releases.hvm-strategies.workers.dev"
TARGETS = (
    "aarch64-apple-darwin",
    "x86_64-apple-darwin",
    "aarch64-unknown-linux-musl",
    "x86_64-unknown-linux-musl",
)


def upload(key, content):
    subprocess.run(
        [
            "wrangler", "r2", "object", "put", f"garu-releases/{key}",
            "--remote", "--pipe", "--config", str(HERE / "worker/wrangler.jsonc"),
        ],
        input=content,
        check=True,
    )
    download = subprocess.check_output(
        [
            "curl", "--proto", "=https", "--tlsv1.2", "--fail", "--silent", "--show-error",
            "--max-time", "120", "--retry", "2", f"{ORIGIN}/{key}",
        ]
    )
    if download != content:
        raise RuntimeError(f"Public download differs from uploaded object {key}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("target_dir", type=Path, help="Cargo target directory containing all four triples")
    args = parser.parse_args()
    installer = (HERE / "install.sh.in").read_text()
    for target in TARGETS:
        binary = (args.target_dir / target / "release" / "standup").read_bytes()
        digest = hashlib.sha256(binary).hexdigest()
        upload(f"bin/{digest}/standup-{target}", binary)
        installer = installer.replace(f"@{target}@", digest)

    script = installer.encode()
    subprocess.run(["sh", "-n"], input=script, check=True)
    upload("install.sh", script)


if __name__ == "__main__":
    main()
