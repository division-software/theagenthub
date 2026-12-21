#!/bin/sh
# Publishes the npm packages from scripts/build-plugins.mjs: @theagenthub/cli (the CLI),
# @theagenthub/opencode and @theagenthub/pi. Run by hand, it needs `npm login` as a member of
# the theagenthub npm organization; release.yml publishes with npm's trusted publishing.
# A version that's already on npm is skipped, so a release can be run again.
#
#   scripts/publish-npm.sh [--dry-run]
set -eu
for dir in dist-plugins/npm/*/; do
  name="$(node -p "require('./${dir}package.json').name")"
  version="$(node -p "require('./${dir}package.json').version")"
  if [ -n "$(npm view "$name@$version" version 2>/dev/null)" ]; then
    echo "$name@$version is already on npm"
    continue
  fi
  # npm makes whatever is published last its `latest`, so an older version gets a tag of its own.
  latest="$(npm view "$name" version 2>/dev/null || true)"
  older=""
  if [ -n "$latest" ] && [ "$(printf '%s\n%s\n' "$latest" "$version" | sort -V | tail -n 1)" != "$version" ]; then older="--tag older"; fi
  echo "Publishing $name@$version${older:+ (npm has $latest, which stays latest)}"
  (cd "$dir" && npm publish --access public $older "$@")
done
