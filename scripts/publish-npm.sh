#!/bin/sh
# Publishes the npm packages from scripts/build-plugins.mjs: @theagenthub/cli (the CLI),
# @theagenthub/opencode and @theagenthub/pi. Run by hand, it needs `npm login` as a member of
# the theagenthub npm organization; release.yml and npm.yml publish with the NPM_TOKEN secret.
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
  echo "Publishing $name@$version"
  (cd "$dir" && npm publish --access public "$@")
done
