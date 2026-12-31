#!/usr/bin/env bash
# Refresh SHA-pinned GitHub Actions in .github/workflows/*.yml to the newest
# stable tag in the major version already pinned on each line.
#
# Major updates are left for a human: this script only moves within the
# existing `vN.*` line and keeps the `# vX.Y.Z` comment in sync with the SHA.
# Network access to github.com is required.
set -euo pipefail
export LC_ALL=C

repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$repo_root"

shopt -s nullglob
workflow_files=(.github/workflows/*.yml .github/workflows/*.yaml)
shopt -u nullglob
if [ "${#workflow_files[@]}" -eq 0 ]; then
	echo "no workflow files found"
	exit 0
fi

declare -A resolved_tag=()
declare -A resolved_sha=()
declare -A unresolved=()

resolve_latest() {
	local action="$1"
	local major="$2"
	local key="${action}:${major}"
	if [ -n "${resolved_tag[$key]:-}" ]; then
		return 0
	fi
	if [ -n "${unresolved[$key]:-}" ]; then
		return 1
	fi
	local remote
	if ! remote=$(git ls-remote --tags "https://github.com/${action}.git" 2>/dev/null); then
		unresolved[$key]=1
		echo "warning: could not list tags for ${action}" >&2
		return 1
	fi
	local latest
	latest=$(printf '%s\n' "$remote" | awk -v major="$major" '
		{
			sha = $1
			ref = $2
			sub(/^refs\/tags\//, "", ref)
			peeled = 0
			if (ref ~ /\^\{\}$/) {
				sub(/\^\{\}$/, "", ref)
				peeled = 1
			}
			if (peeled) {
				peeled_sha[ref] = sha
			} else if (!(ref in base_sha)) {
				base_sha[ref] = sha
			}
		}
		END {
			for (tag in base_sha) {
				sha = (tag in peeled_sha) ? peeled_sha[tag] : base_sha[tag]
				if (tag ~ /^v[0-9]+\.[0-9]+\.[0-9]+$/) {
					split(substr(tag, 2), parts, ".")
					if (parts[1] + 0 == major) {
						printf "%s\t%s\n", tag, sha
					}
				}
			}
		}
	' | sort -V -k1,1 | tail -n 1)
	if [ -z "$latest" ]; then
		unresolved[$key]=1
		echo "warning: no stable tag for ${action} in major v${major}" >&2
		return 1
	fi
	resolved_tag[$key]="${latest%%$'\t'*}"
	resolved_sha[$key]="${latest#*$'\t'}"
}

updated=0
for file in "${workflow_files[@]}"; do
	tmp=$(mktemp)
	while IFS= read -r line || [ -n "$line" ]; do
		if [[ "$line" =~ ^([[:space:]]*(-[[:space:]]+)?uses:[[:space:]]*)([^@[:space:]]+)@([0-9a-f]{40})([[:space:]]+#[[:space:]]+(v[0-9]+\.[0-9]+\.[0-9]+))?[[:space:]]*$ ]]; then
			prefix="${BASH_REMATCH[1]}"
			target="${BASH_REMATCH[3]}"
			sha="${BASH_REMATCH[4]}"
			tag="${BASH_REMATCH[6]:-}"
			owner="${target%%/*}"
			rest="${target#*/}"
			repo="${rest%%/*}"
			action="${owner}/${repo}"
			if [ -n "$tag" ] && [[ "$tag" =~ ^v([0-9]+)\.([0-9]+)\.([0-9]+)$ ]]; then
				major="${BASH_REMATCH[1]}"
				if resolve_latest "$action" "$major"; then
					key="${action}:${major}"
					new_tag="${resolved_tag[$key]}"
					new_sha="${resolved_sha[$key]}"
					if [ "$new_sha" != "$sha" ] || [ "$new_tag" != "$tag" ]; then
						echo "update ${action}: ${tag} (${sha}) -> ${new_tag} (${new_sha})" >&2
						line="${prefix}${target}@${new_sha} # ${new_tag}"
						updated=1
					fi
				fi
			fi
		fi
		printf '%s\n' "$line"
	done <"$file" >"$tmp"
	if cmp -s "$file" "$tmp"; then
		rm -f "$tmp"
	else
		mv "$tmp" "$file"
	fi
done

if [ "$updated" -eq 0 ]; then
	echo "GitHub Actions pins are current"
fi
