#!/usr/bin/env bash
# Update flake.lock, Bun dependencies, the node_modules fixed-output hash in
# default.nix, and SHA-pinned GitHub Actions in one pass.
#
# flake.lock and bun.lock are updated together because the nixpkgs Bun version
# and the Bun dependency tree both determine the node_modules fixed-output
# hash. After updating the lockfiles, this script rebuilds the FOD; if Nix
# reports a hash mismatch, it records the new hash in default.nix and rebuilds
# to verify it. Any unexpected file change aborts the run.
set -euo pipefail
export LC_ALL=C

repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$repo_root"

emit() {
	printf '%s=%s\n' "$1" "$2"
	if [ -n "${GITHUB_OUTPUT:-}" ]; then
		printf '%s=%s\n' "$1" "$2" >>"$GITHUB_OUTPUT"
	fi
}

# Refresh every flake input (nixpkgs, flake-parts, treefmt-nix, systems).
nix flake update --accept-flake-config

# Update Bun dependencies within the ranges declared in package.json. Use the
# flake's Bun so the lockfile matches the toolchain used by the Nix build.
nix develop --accept-flake-config --command \
	bun update --lockfile-only --ignore-scripts --no-progress

# Recompute the fixed-output hash for node_modules when the lockfile or the
# pinned Bun changed. Force a fresh FOD build with a fake hash: building with
# the old hash can silently reuse a cached output for the old node_modules and
# hide the change. Nix reports the real hash in the mismatch error.
read_output_hash() {
	sed -n 's/^ *outputHash = "\(sha256-[A-Za-z0-9+/=]*\)";.*/\1/p' default.nix
}

set_output_hash() {
	local hash="$1"
	sed -i "s|outputHash = \"sha256-[A-Za-z0-9+/=]*\";|outputHash = \"${hash}\";|" default.nix
}

log=$(mktemp)
trap 'rm -f "$log"' EXIT
old_hash=$(read_output_hash)
if [ -z "$old_hash" ]; then
	echo "could not read node_modules outputHash from default.nix" >&2
	exit 1
fi
count=$(grep -c 'outputHash = "sha256-' default.nix || true)
if [ "$count" -ne 1 ]; then
	echo "expected exactly one sha256 outputHash in default.nix, found ${count}" >&2
	exit 1
fi

fake_hash="sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="
set_output_hash "$fake_hash"
if nix build .#default.nodeModules --no-link --accept-flake-config \
	--print-build-logs >"$log" 2>&1; then
	set_output_hash "$old_hash"
	cat "$log" >&2
	echo "node_modules FOD unexpectedly matched the fake hash" >&2
	exit 1
fi
new_hash=$(sed -n 's/^ *got: *\(sha256-[A-Za-z0-9+/=]*\).*/\1/p' "$log" | tail -n 1)
if [ -z "$new_hash" ] || [ "$new_hash" = "$fake_hash" ]; then
	set_output_hash "$old_hash"
	cat "$log" >&2
	echo "node_modules build failed without a usable hash mismatch" >&2
	exit 1
fi
set_output_hash "$new_hash"
recorded=$(read_output_hash)
if [ "$recorded" != "$new_hash" ]; then
	set_output_hash "$old_hash"
	echo "failed to record new node_modules hash in default.nix" >&2
	exit 1
fi
if ! nix build .#default.nodeModules --no-link --accept-flake-config; then
	set_output_hash "$old_hash"
	echo "node_modules rebuild with the new hash failed" >&2
	exit 1
fi
if [ "$old_hash" = "$new_hash" ]; then
	echo "node_modules FOD hash is current (${new_hash})"
else
	echo "updated node_modules FOD hash: ${old_hash} -> ${new_hash}"
fi

# Refresh SHA-pinned GitHub Actions to the latest tag in their current major.
bash scripts/update-action-pins.sh

# Fail on any change outside the files this automation owns.
unexpected=0
while IFS= read -r entry; do
	[ -n "$entry" ] || continue
	path=${entry:3}
	case "$path" in
	flake.lock | bun.lock | package.json | default.nix | .github/workflows/*.yml | .github/workflows/*.yaml) ;;
	*)
		echo "unexpected change: ${path}" >&2
		unexpected=1
		;;
	esac
done < <(git status --porcelain=v1)
if [ "$unexpected" -ne 0 ]; then
	echo "refusing to continue with unexpected changes" >&2
	exit 1
fi

if git status --porcelain=v1 | grep -q .; then
	git --no-pager diff --stat
	emit changed true
else
	echo "dependencies are already current"
	emit changed false
fi
