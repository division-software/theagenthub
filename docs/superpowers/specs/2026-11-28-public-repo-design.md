# Making the repo public under PolyForm Shield

## Intent

Open `division-software/theagenthub` to the public so people can read, run and change Agent Hub, while
nobody can offer a competing hub (hosted or sold) built from it. The owner's words: "my concern is someone
offering a competing one and also earning money out of that."

## Goals

- The main repo is licensed under **PolyForm Shield 1.0.0**: anyone may use, change and self-host it, also
  commercially, but not in a product that competes with Agent Hub.
- Everything that goes into the public plugin repo `division-software/agenthub-plugins`,
  `@theagenthub/opencode` and `@theagenthub/pi` stays **MIT**: `plugins/` (except `plugins/cli/`, below)
  and the two self-contained plugin sources in `src/cli/` that `scripts/build-plugins.mjs` bundles into
  them, `src/cli/opencode-plugin.ts` and `src/cli/amp-plugin.ts` (they import only Node built-ins).
- Going public opens no way for strangers to run code on the org's shared self-hosted runners.
- Nothing secret or personal is published that the owner hasn't accepted.
- Docs, README and website say how the code is licensed, and stop saying the repo is private.

## Non-goals

- Changing how the hosted hub, releases or deploys work, beyond the CI runner change below.
- Moving npm publishing to trusted publishing (possible once public; a follow-up, see the end).
- Rewriting the code or its history for style.

## Anti-goals

- A license that stops companies from using the CLI with the hosted hub, or from running their own hub
  internally (this is why PolyForm Strict was dropped).
- Fork pull requests reaching `node2-light` or the org's Mac, which other org repos share and which have
  passwordless sudo.
- Publishing a token, key or private address, even in old commits.

## Approaches (licensing)

| Option | Trade-off | Outcome |
| --- | --- | --- |
| PolyForm Strict | Blocks changes, redistribution and all commercial use, so companies couldn't even use the CLI | Dropped |
| FSL-1.1 | Blocks competing commercial use; each release becomes Apache-2.0 after two years | Not picked: the owner wants permanent protection |
| **PolyForm Shield 1.0.0** | Blocks any competing product, permanently; allows every other use, commercial included | **Picked** |

The CLI stays under Shield with the rest of the main repo (my call): Shield allows non-competing commercial
use, so users and companies can run it freely. What ships in the MIT plugin repo and the MIT npm packages is
MIT, so the line follows the build outputs:

| Path | License | Ships in |
| --- | --- | --- |
| everything not listed below | Shield | the hub image, the `agenthub` binaries |
| `plugins/` except `plugins/cli/` | MIT | the plugin repo, `@theagenthub/opencode`, `@theagenthub/pi`, the Roo extension |
| `src/cli/opencode-plugin.ts`, `src/cli/amp-plugin.ts` | MIT | bundled into the OpenCode package and the Amp plugin |
| `plugins/cli/` | Shield | `@theagenthub/cli` (the CLI bundle from `src/cli/index.ts`) |

## The design

### 1. License files and package metadata

- `LICENSE` at the root: the PolyForm Shield 1.0.0 text, verbatim from polyformproject.org, with a
  `Required Notice: Copyright 2026 Division Software` line. The licensor is Division Software.
- `plugins/LICENSE` (exists, MIT): set the same copyright holder. `plugins/cli/LICENSE`: a short note that
  this package is under the root `LICENSE` (Shield).
- `src/cli/opencode-plugin.ts` and `src/cli/amp-plugin.ts` get an `// SPDX-License-Identifier: MIT` header.
- `package.json` (root) and `plugins/cli/package.json`: `"license": "PolyForm-Shield-1.0.0"` (an SPDX id).
  `plugins/opencode`, `plugins/pi`, `plugins/roo` stay `MIT`.
- `scripts/build-plugins.mjs` already writes `plugins/LICENSE` (MIT) into the OpenCode and pi packages, the
  Roo extension and the plugin repo; it also writes the root `LICENSE` (Shield) into `@theagenthub/cli`,
  which gets none today. The release's GitHub assets get the root `LICENSE` beside the binaries.
- README: a short **License** section saying which parts are under which license and what Shield allows
  and forbids, in plain words, linking to both files.

### 2. CI that's safe in a public repo

- `ci.yml` (pull requests and pushes to main) moves to GitHub-hosted `ubuntu-latest`, which is free for public
  repos. The test job gets its Postgres there (service container or `ci/test-postgres.sh`, builder's call).
  It no longer uses the self-hosted labels.
- `release.yml` stays on the self-hosted runners. It only runs on tag pushes and manual runs, which need
  write access.
- `npm.yml` (manual npm republish, self-hosted) stays as it is and counts as a release workflow below.
- Release secrets (`NPM_TOKEN`, `PLUGINS_DEPLOY_KEY`, `VPS_SSH_KEY`) move into a GitHub Environment
  `release` that only `v*` tags may use, and the release jobs that need them name it. No required reviewers:
  a release stays "push the tag". A tag ruleset lets only admins create, move or delete `v*` tags.
- Owner/org-admin steps (in GitHub settings, not code), in this order, before the repo goes public:
  1. Actions, fork pull request workflows: **require approval for all external contributors**. (A fork PR
     could otherwise edit `ci.yml` back to `runs-on: [self-hosted, …]`.)
  2. The org runner group that holds `node2-light` and the Mac: allow public repositories (off by default,
     and releases stop without it), and where the plan allows, restrict it to `release.yml` and `npm.yml`.
  3. The `release` environment and the `v*` tag ruleset above (the builder can create both with `gh api`
     if the owner's token has admin rights; otherwise the owner does it).
- A `scripts/check-public-ready.sh` (or a documented list of `gh api` calls) prints each of these settings,
  so the owner can confirm them before the last step.
- If GitHub-hosted runners turn out to be blocked by the org's billing problem even for a public repo, fall
  back: `ci.yml` runs only on pushes to main, on the self-hosted runner, and pull requests get no CI until
  billing is fixed. Check this right after the repo goes public.

### 3. History and content review

- Run gitleaks over the full history (all 258+ commits, all branches and tags). Any real secret found gets
  rotated first; then the owner decides whether going public can go ahead.
- Gitleaks doesn't catch addresses: also grep the tree and the history for the VPS's IP, SSH user and host
  aliases, runner names and home-directory paths (`/Users/…`, `/home/…`). Public hostnames like
  `hub.theagenthub.app` are fine.
- Read the tracked docs for internal-only content and people's names. Known: `docs/design/orchestrator-and-workers.md:406`
  names a colleague; reword it. `docs/superpowers/` (specs and plans) stays public: it holds nothing secret
  and shows how the project is built (my call).
- **A fresh public repo** (owner's decision, superseding an earlier "keep the history"): the private repo is
  renamed to `theagenthub-private` and archived, keeping its history, pull requests and issues. A new
  `division-software/theagenthub` starts from one commit of `main`, so no old commits, author emails or
  pull request refs are published. New commits use the GitHub noreply address.
- **Old branches:** the remote has about 47 branches besides `main`. Before going public, delete the ones
  already merged into `main` (listed to the owner first); the owner decides on the unmerged ones.

### 4. Docs and website

- `docs/cli-downloads.md`: drop "The repo is private" reasons. Keep get.theagenthub.app as the download source
  (it's what the installer uses), but say GitHub Releases are downloadable too.
- `docs/deploy-server.md:38`: cloning no longer needs a token.
- `CONTRIBUTING.md`: issues only for now (owner's decision). Bug reports and ideas are welcome as issues;
  pull requests from outside the team aren't accepted yet and are closed with a pointer to issues. A
  pull request template says the same. Issue templates for bugs and ideas.
- `SECURITY.md`: report privately through GitHub's private vulnerability reporting or to
  `security@theagenthub.app` (the owner creates or forwards that address before going public).
- Website: a "Source" link to the repo and a line on the license in the footer.
- `CHANGELOG.md`: a line under Unreleased that the source is public under PolyForm Shield and the plugins
  are MIT.
- Grep `docs/`, `docs/wiki/`, `website/` and `README.md` for claims that the repo or source is private and fix
  them. The wiki gets a short license note on its home page; no new page.

### 5. Shipping and going public

All of the above is one pull request, merged to `main` first. Then the GitHub settings and the branch
cleanup. The last step, only on the owner's explicit go-ahead: make the repo public (Settings, Danger Zone), turn on
private vulnerability reporting, then check that CI runs on a test pull request and that a manual release
run still finds the self-hosted runners.

## Owner's decisions

- Licensor: Division Software.
- Outside pull requests: issues only for now.
- Security contact: `security@theagenthub.app`, plus GitHub private vulnerability reporting.
- History: a new public repo starting from one commit; the old repo stays private and archived.

## Left to the builder

The Postgres setup on GitHub-hosted runners, the README section's wording, and how `build-plugins.mjs`
places LICENSE files.

## After this (not in scope)

Once public, npm can publish from a GitHub-hosted job with trusted publishing and provenance, which replaces
the expiring `NPM_TOKEN` and the 2FA-bypass tokens npm stops accepting around January 2027.

## Update after the first PR run (owner's decision)

All workflows, releases included, move to GitHub-hosted runners (`ubuntu-latest`, `macos-latest`), which are free for a public repo. The org's shared self-hosted runners are no longer used, so the runner-group setting and its check go away, and `ci/runner-deps.sh` is removed. If the org's billing block turns out to stop GitHub-hosted runners even for the public repo, revert that commit until billing is fixed.
