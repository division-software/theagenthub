#!/bin/sh
# Whether a release tag is the newest version: a release run again for an older tag must not become
# what everyone gets (`latest`, the plugin repo, the hub server). Asks the remote each time, so a job
# re-run from an old run sees releases made since. Exits 0 if it is, 1 if a newer version is tagged,
# and 2 if it can't tell.
#
#   ci/newest-tag.sh <tag> [remote]
set -eu
tag="${1:?usage: ci/newest-tag.sh <tag> [remote]}"
refs="$(git ls-remote --tags --refs "${2:-origin}")" || { echo "couldn't list the release tags" >&2; exit 2; }
newest="$( { printf '%s\n' "$refs" | sed -n 's|.*refs/tags/\(v[0-9]*\.[0-9]*\.[0-9]*\)$|\1|p'; printf '%s\n' "$tag"; } | sort -V | tail -n 1)"
[ "$newest" = "$tag" ] || {
  echo "$tag isn't the newest release ($newest is), so it doesn't replace it. To go back to it on purpose, run the scripts by hand (docs/cli-downloads.md)." >&2
  exit 1
}
