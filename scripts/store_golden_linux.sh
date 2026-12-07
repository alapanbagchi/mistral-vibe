#!/usr/bin/env bash
# Regenerate client-e2e goldens in a Linux container, so Windows contributors can
# refresh them. Pass scenario names to regenerate a subset, nothing for all.
set -euo pipefail

# Keep Git Bash from rewriting the container-side paths below.
export MSYS_NO_PATHCONV=1

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
repo=$(cd "$here/.." && pwd)
if command -v cygpath >/dev/null 2>&1; then
  here=$(cygpath -m "$here")
  repo=$(cygpath -m "$repo")
fi

# The mount the committed goldens were rendered at: their masked paths and
# truncated rows assume this checkout. It also makes test_goldens_are_environment_
# independent report `/srv/repo` fixtures as an unmasked `/repo` checkout.
work=/repo
image=vibe-goldens:1.97.1
# Named volumes keep the crate registry and the Linux build, so only a first run pays for them.
docker build --progress plain -t "$image" -f "$here/store-golden.Dockerfile" "$here"

docker run --rm \
  -v "$repo:$work" \
  -v vibe-goldens-cargo:/usr/local/cargo/registry \
  -v vibe-goldens-target:$work/vibe/cli-rust/target \
  -w "$work" "$image" \
  bash -c 'cargo build --release --locked --no-default-features --manifest-path vibe/cli-rust/Cargo.toml --bins &&
           python client-e2e/store_golden.py "$@"' _ "$@"
