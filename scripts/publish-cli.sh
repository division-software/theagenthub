#!/bin/sh
# Uploads built CLI binaries to the server behind get.theagenthub.app (docs/cli-downloads.md)
# and makes them the latest release, which is what the one-line installer downloads.
#
#   scripts/publish-cli.sh <ssh-host> [dir]
#
# <ssh-host> is anything ssh accepts (user@host or a ~/.ssh/config alias). [dir] holds the
# agenthub-<os>-<arch>[.exe] files (and a LICENSE, which goes up with them) and defaults to dist-bin/. The version comes from
# package.json. Set GET_ROOT if the server keeps the repo somewhere other than /opt/agenthub.
set -eu

host="${1:?usage: scripts/publish-cli.sh <ssh-host> [dir]}"
dir="${2:-dist-bin}"
root="${GET_ROOT:-/opt/agenthub/deploy/server/get}"
version="v$(node -p 'require("./package.json").version')"

top="$(pwd)"
cd "$dir"
set -- agenthub-*-*
[ -e "$1" ] || { echo "no agenthub-* binaries in $dir" >&2; exit 1; }
if command -v sha256sum >/dev/null 2>&1; then sha256sum "$@" > SHA256SUMS; else shasum -a 256 "$@" > SHA256SUMS; fi
# The license goes next to the binaries when it is there (the release job puts it in dist-bin/).
extra=SHA256SUMS
if [ -f LICENSE ]; then extra="SHA256SUMS LICENSE"; else echo "No LICENSE in $dir; publishing without it." >&2; fi
echo "Publishing $version: $* $extra"

# Each run uploads to a folder of its own, so two runs at once can't swap in each other's half
# upload. The swap only happens when every file arrived.
tmp="$version.tmp.$(date +%s).$$"
count=$(($# + $(echo $extra | wc -w)))
ssh "$host" "mkdir -p '$root/releases/$tmp'"
scp -q "$@" $extra "$host:$root/releases/$tmp/"
# Swap the folder in whole and write `latest` last, so an install never sees half a release.
ssh "$host" "set -e; cd '$root/releases'; n=\$(ls '$tmp' | wc -l); if [ \$n -ne $count ]; then echo \"only \$n of $count files reached $tmp\" >&2; rm -rf '$tmp'; exit 1; fi; chmod 644 '$tmp'/*; rm -rf '$version'; mv '$tmp' '$version'; printf '%s\n' '$version' > '$root/latest.$tmp'; mv '$root/latest.$tmp' '$root/latest'"
echo "Done: curl -fsSL https://get.theagenthub.app | sh now installs $version"

# The harness plugins (scripts/build-plugins.mjs), when they're built: the zips go up first and
# marketplace.json, which points at them, last.
cd "$top"
plugins="${PLUGINS_DIR:-dist-plugins/plugins}"
if [ -f "$plugins/marketplace.json" ]; then
  ssh "$host" "mkdir -p '$root/plugins/claude-code'"
  scp -q "$plugins"/claude-code/*.zip "$host:$root/plugins/claude-code/"
  scp -q "$plugins/marketplace.json" "$host:$root/plugins/marketplace.json.$tmp"
  ssh "$host" "set -e; chmod 644 '$root'/plugins/claude-code/*.zip '$root/plugins/marketplace.json.$tmp'; mv '$root/plugins/marketplace.json.$tmp' '$root/plugins/marketplace.json'"
  echo "Published the Claude Code plugin: /plugin marketplace add https://get.theagenthub.app/plugins/marketplace.json"
else
  echo "No $plugins/marketplace.json, so no plugins published (build them with node scripts/build-plugins.mjs)."
fi
