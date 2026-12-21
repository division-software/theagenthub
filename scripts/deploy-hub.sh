#!/bin/sh
# Deploys a tagged release of the hub to a server set up as in docs/deploy-server.md: pushes the
# tag to the server's checkout over SSH, checks it out, pulls the release's image and restarts the containers. The server
# needs no GitHub access, since the code comes from here.
#
#   scripts/deploy-hub.sh <ssh-host> [tag]
#
# <ssh-host> is anything ssh accepts (user@host or a ~/.ssh/config alias). That user needs write
# access to the checkout and to Docker. [tag] defaults to v<package.json version> and must exist
# here. Set HUB_ROOT if the server keeps the repo somewhere other than /opt/agenthub.
set -eu

host="${1:?usage: scripts/deploy-hub.sh <ssh-host> [tag]}"
tag="${2:-v$(node -p 'require("./package.json").version')}"
root="${HUB_ROOT:-/opt/agenthub}"

git rev-parse -q --verify "refs/tags/$tag^{commit}" >/dev/null || { echo "no tag $tag here; fetch or create it first" >&2; exit 1; }
echo "Deploying $tag to $host:$root"

# A tag can be pushed into the server's working repo: only its checked-out branch is protected.
git push -q -f "$host:$root" "refs/tags/$tag:refs/tags/$tag"

# The checkout keeps local edits to tracked files, and stops rather than overwrite one that the
# release also changes. The hub image comes from ghcr.io (the release's `image` job pushes it before this
# runs; while its package is still private the pull fails and the image is built from the checkout); AGENTHUB_VERSION picks its tag in deploy/server/docker-compose.yml. `--wait` returns once the hub's healthcheck (/healthz) passes, and fails
# if it doesn't within the timeout.
ssh "$host" "set -e
cd '$root'
before=\$(git rev-parse HEAD)
git -c advice.detachedHead=false checkout -q --detach 'refs/tags/$tag'
cd deploy/server
export AGENTHUB_VERSION='${tag#v}'
docker compose pull hub || { echo \"couldn't pull the image; building it from the checked-out tag\"; docker compose build hub; }
docker compose up -d --no-build --remove-orphans --wait --wait-timeout 300
# Caddy reads its Caddyfile only when it starts, and its container may keep the old file after git replaced it: restart
# it when this checkout changed the file, or when it has another one (an earlier deploy stopped before this).
if ! git diff --quiet \"\$before\" HEAD -- Caddyfile || ! docker compose exec -T caddy cat /etc/caddy/Caddyfile | cmp -s - Caddyfile; then docker compose restart caddy; fi
docker image prune -f >/dev/null
echo \"Deployed \$(git describe --tags) on \$(hostname)\""
