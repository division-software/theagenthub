#!/usr/bin/env bash
# Sets up an SSH key for the rest of this job only, in $RUNNER_TEMP, so nothing lands in the shared
# runner's ~/.ssh: `ssh`, `scp` and git use it through wrappers put first on PATH. The runner empties
# $RUNNER_TEMP when the job ends, and the workflow removes the key in an `always()` step as well.
#
#   SSH_KEY=<private key> SSH_KNOWN_HOSTS=<known_hosts lines> [SSH_HOST=user@host] ci/ssh-key.sh
#
# With SSH_HOST, the login and the address are masked on their own too, for the rest of the job: GitHub
# masks a secret only as a whole, and ssh, scp and known_hosts print the address alone.
set -euo pipefail
if [ -n "${SSH_HOST:-}" ]; then
  echo "::add-mask::${SSH_HOST#*@}"
  [ "${SSH_HOST%@*}" != "$SSH_HOST" ] && echo "::add-mask::${SSH_HOST%@*}"
fi
dir="${RUNNER_TEMP:?}/ssh"
rm -rf "$dir"
mkdir -p "$dir/bin"
chmod 700 "$dir"
printf '%s\n' "${SSH_KEY:?the SSH key secret is empty}" > "$dir/key"
chmod 600 "$dir/key"
printf '%s\n' "${SSH_KNOWN_HOSTS:?no known hosts}" > "$dir/known_hosts"
cat > "$dir/config" <<CONFIG
Host *
  IdentityFile $dir/key
  IdentitiesOnly yes
  UserKnownHostsFile $dir/known_hosts
  StrictHostKeyChecking yes
CONFIG
for c in ssh scp; do
  printf '#!/bin/sh\nexec %s -F %s "$@"\n' "$(command -v "$c")" "$dir/config" > "$dir/bin/$c"
  chmod 755 "$dir/bin/$c"
done
echo "$dir/bin" >> "$GITHUB_PATH"
echo "GIT_SSH_COMMAND=$dir/bin/ssh" >> "$GITHUB_ENV"
