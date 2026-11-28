#!/bin/sh
# Pushes dist-plugins/repo (from scripts/build-plugins.mjs) to the public plugin repo as one
# commit and a v<version> tag, so `/plugin marketplace add division-software/agenthub-plugins` and
# `codex plugin marketplace add division-software/agenthub-plugins` get this release.
#
#   scripts/publish-plugin-repo.sh [git-url]
#
# The repo must exist; the default URL is git@github.com:division-software/agenthub-plugins.git.
set -eu

url="${1:-git@github.com:division-software/agenthub-plugins.git}"
src="dist-plugins/repo"
version="v$(node -p 'require("./package.json").version')"
[ -f "$src/.claude-plugin/marketplace.json" ] || { echo "no $src; run node scripts/build-plugins.mjs first" >&2; exit 1; }

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT INT TERM
if ! git clone -q "$url" "$work/repo" 2>/dev/null; then
  echo "couldn't clone $url" >&2
  exit 1
fi
cd "$work/repo"
git checkout -q -B main
# The repo holds exactly what was built: anything a release dropped goes too.
git ls-files -z | xargs -0 rm -f
cp -R "$OLDPWD/$src/." .
git add -A
if git diff --cached --quiet; then
  echo "$url already has this build"
else
  git commit -q -m "Release $version"
fi
git tag -f "$version" >/dev/null
git push -q origin main
git push -q -f origin "$version"
echo "Pushed $version to $url"
