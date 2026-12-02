#!/bin/sh
# Checks the GitHub settings that keep a public repo's release secrets safe (docs/cli-downloads.md),
# before the repo goes public and any time after:
#
#   scripts/check-public-ready.sh [owner/repo]      # default division-software/theagenthub
#
# Prints one line per check: `ok:`, `FAIL:` (the setting is wrong) or `CANT:` (the token can't read it).
# Exits 0 only when every line is `ok:`. Needs gh and jq.
set -u

repo="${1:-division-software/theagenthub}"
R="repos/$repo"
bad=0

ok() { echo "ok: $*"; }
fail() { echo "FAIL: $*"; bad=1; }
cant() { echo "CANT: $*"; bad=1; }
errf=$(mktemp) && trap 'rm -f "$errf"' EXIT
# api <path>: the JSON, or nothing (and status 1) when gh can't read it; gh's complaint is left in $errf.
api() { gh api "$1" 2>"$errf"; }
# apilist <path>: like api for a list that comes in pages. The pages become one document: arrays are
# concatenated, and so are the arrays inside objects (like .secrets).
apilist() {
  pages=$(gh api --paginate "$1" 2>"$errf") || return 1
  printf %s "$pages" | jq -s 'if (.[0] | type) == "array" then add else . as $p | .[0] | to_entries | map(.key as $k | if (.value | type) == "array" then .value = ([$p[][$k]?] | add) else . end) | from_entries end' 2>>"$errf"
}
# missing: the last api call failed because the thing doesn't exist (HTTP 404), not for lack of access.
missing() { grep -q 'HTTP 404' "$errf"; }

if j=$(api "$R/actions/permissions/fork-pr-contributor-approval"); then
  policy=$(printf %s "$j" | jq -r .approval_policy)
  if [ "$policy" = all_external_contributors ]; then ok "workflows from forks need approval for all outside contributors"
  else fail "workflows from forks need approval only for '$policy'; set it to all outside contributors (Settings, Actions)"; fi
else cant "read the fork pull request approval setting"; fi

if j=$(api "$R/environments/release"); then
  if [ "$(printf %s "$j" | jq -r .deployment_branch_policy.custom_branch_policies)" = true ]; then ok "the release environment exists and limits who may use it"
  else fail "the release environment doesn't limit which refs may use it"; fi
elif missing; then fail "there's no release environment"
else cant "read the release environment"; fi

if j=$(apilist "$R/environments/release/deployment-branch-policies"); then
  if printf %s "$j" | jq -e '[.branch_policies[] | select(.type == "tag" and .name == "v*")] | length == 1' >/dev/null &&
    printf %s "$j" | jq -e '.branch_policies | length == 1' >/dev/null; then ok "only v* tags may use the release environment"
  else fail "the release environment should allow exactly one rule: tags matching v*"; fi
else cant "read the release environment's deployment rules"; fi

secrets="PLUGINS_DEPLOY_KEY VPS_SSH_KEY VPS_SSH_HOST VPS_SSH_KNOWN_HOSTS"
if j=$(apilist "$R/environments/release/secrets"); then
  for s in $secrets; do
    if printf %s "$j" | jq -e --arg s "$s" 'any(.secrets[]; .name == $s)' >/dev/null; then ok "$s is a release environment secret"
    else fail "$s is missing from the release environment"; fi
  done
else cant "read the release environment's secrets"; fi

if j=$(apilist "$R/actions/secrets"); then
  for s in $secrets; do
    if printf %s "$j" | jq -e --arg s "$s" 'any(.secrets[]; .name == $s)' >/dev/null; then fail "$s is still a repo secret, which any workflow can read; delete it there"
    else ok "$s isn't a repo secret"; fi
  done
else cant "read the repo's secrets"; fi

if j=$(apilist "$R/actions/organization-secrets"); then
  for s in $secrets; do
    if printf %s "$j" | jq -e --arg s "$s" 'any(.secrets[]; .name == $s)' >/dev/null; then fail "$s is an org secret this repo can read, so any of its workflows can; remove this repo from it"
    else ok "$s isn't an org secret this repo can read"; fi
  done
else cant "read the org secrets this repo can use"; fi

# Variables are printed in the logs, which anyone can read once the repo is public.
if j=$(apilist "$R/actions/variables"); then
  for v in VPS_SSH_HOST VPS_SSH_KNOWN_HOSTS; do
    if printf %s "$j" | jq -e --arg v "$v" 'any(.variables[]; .name == $v)' >/dev/null; then fail "$v is a repo variable, which public logs show; delete it (it's a release environment secret now)"
    else ok "$v isn't a repo variable"; fi
  done
else cant "read the repo's variables"; fi

if j=$(apilist "$R/rulesets"); then
  found=0
  unread=0
  for id in $(printf %s "$j" | jq -r '.[] | select(.target == "tag") | .id'); do
    rs=$(api "$R/rulesets/$id") || { unread=1; continue; }
    if printf %s "$rs" | jq -e '.enforcement == "active" and (.conditions.ref_name.include | index("refs/tags/v*")) and ((.conditions.ref_name.exclude // []) | length == 0) and ([.rules[].type] | contains(["creation", "update", "deletion"]))' >/dev/null; then found=1; fi
  done
  if [ $found = 1 ]; then ok "an active tag ruleset guards creating, moving and deleting v* tags"
  elif [ $unread = 1 ]; then cant "read every tag ruleset"
  else fail "no active tag ruleset guards creating, moving and deleting every v* tag"; fi
else cant "read the repo's rulesets"; fi

exit $bad
