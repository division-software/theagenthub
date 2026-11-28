# Public Repo Under PolyForm Shield Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Get `division-software/theagenthub` ready to go public under PolyForm Shield 1.0.0 (plugins MIT), with CI that strangers can't use to reach the org's self-hosted runners.

**Architecture:** Tasks 1–6 are one pull request on branch `public-repo`: license files and build wiring, CI and release workflows, docs, contributor and security files, a settings check script, and a content review. Tasks 7–9 are done by the controller with the owner after that pull request is merged. They are GitHub settings and secrets, branch cleanup, then going public and checking it. Each of them needs the owner's go-ahead.

**Tech Stack:** Node 22 / TypeScript / vitest, GitHub Actions, `gh` CLI, gitleaks (via Docker on colima), the `yaml` package (already a dependency).

**Spec:** `docs/superpowers/specs/2026-11-28-public-repo-design.md`

## Global Constraints

- Main repo: PolyForm Shield 1.0.0, text verbatim from `https://raw.githubusercontent.com/polyformproject/polyform-licenses/1.0.0/PolyForm-Shield-1.0.0.md`, followed by the line `Required Notice: Copyright 2026 Division Software`.
- MIT: `plugins/` except `plugins/cli/`, plus `src/cli/opencode-plugin.ts` and `src/cli/amp-plugin.ts`. Copyright holder `Division Software`.
- SPDX ids: `PolyForm-Shield-1.0.0` (root `package.json`, `plugins/cli/package.json`), `MIT` (opencode, pi, roo).
- Outside pull requests: not accepted for now; issues only.
- Security contact: `security@theagenthub.app` plus GitHub private vulnerability reporting.
- Release secrets `NPM_TOKEN`, `PLUGINS_DEPLOY_KEY`, `VPS_SSH_KEY` live only in the GitHub Environment `release`, usable only from `v*` tags; no required reviewers.
- `ci.yml` never uses self-hosted labels. `release.yml` and `npm.yml` stay on `[self-hosted, light]` / `[self-hosted, mac]`.
- Never use `upload-artifact`/`download-artifact` (the org's artifact storage is full).
- Test Postgres locally only at `postgres://postgres:postgres@localhost:55433/agenthub_test` (never 55432).
- Every user-facing change gets a line under **Unreleased** in `CHANGELOG.md`. Docs prose follows the repo's style: plain sentences, no marketing.
- Commit trailers per the session's attribution reminder. New commits use `user.email 49436369+hyorman@users.noreply.github.com` (set in Task 1).

## Review Focus

1. **`build-plugins.mjs` output licenses.** `@theagenthub/cli` must ship the Shield `LICENSE`, while OpenCode, pi, Roo and the plugin repo keep MIT. A swapped file would mislicense a published package. Covered by Task 1's build check.
2. **A secret-using job without `environment: release`.** It would silently get no secrets and fail mid-release. Covered by Task 2's workflow test.
3. **`npm.yml` run from `main` instead of a tag.** The environment refuses it. The docs must say to run it with `--ref v<version>`. Covered by Task 2's doc step and test.
4. **The check script on a token without `admin:org`.** It must say it can't check the runner group and exit non-zero, not pass silently. Covered by Task 5's tests.
5. **Stale "private repo" claims** in docs, wiki or website after going public. Covered by Task 3's grep step.

---

### Task 1: License files, package metadata and build wiring

**Files:**
- Create: `LICENSE`, `plugins/cli/LICENSE`, `test/licensing.test.ts`
- Modify: `plugins/LICENSE` (copyright holder), `package.json`, `plugins/cli/package.json`, `src/cli/opencode-plugin.ts`, `src/cli/amp-plugin.ts` (SPDX header on line 1), `scripts/build-plugins.mjs` (header comment and CLI package LICENSE)

**Interfaces:**
- Produces: `LICENSE` (Shield) and `plugins/LICENSE` (MIT), which Tasks 3 and 4 link to.

- [ ] **Step 1: Branch and identity.** `git checkout -b public-repo main` and `git config user.email 49436369+hyorman@users.noreply.github.com`.
- [ ] **Step 2: Write `test/licensing.test.ts`:**

```ts
describe("licensing", () => {
  it("puts the main repo under PolyForm Shield, licensed by Division Software", () => {
    const l = read("LICENSE");
    expect(l.startsWith("# PolyForm Shield License 1.0.0")).toBe(true);
    expect(l).toContain("Required Notice: Copyright 2026 Division Software");
    expect(json("package.json").license).toBe("PolyForm-Shield-1.0.0");
    expect(json("plugins/cli/package.json").license).toBe("PolyForm-Shield-1.0.0");
    expect(read("plugins/cli/LICENSE")).toContain("PolyForm Shield");
  });
  it("keeps the plugins MIT", () => {
    expect(read("plugins/LICENSE")).toMatch(/^MIT License\n\nCopyright \(c\) 2026 Division Software/);
    for (const p of ["opencode", "pi", "roo"]) expect(json(`plugins/${p}/package.json`).license).toBe("MIT");
    for (const f of ["src/cli/opencode-plugin.ts", "src/cli/amp-plugin.ts"]) expect(read(f).split("\n")[0]).toBe("// SPDX-License-Identifier: MIT");
  });
  it("lets the MIT plugin sources import only Node built-ins", () => {
    for (const f of ["src/cli/opencode-plugin.ts", "src/cli/amp-plugin.ts"])
      for (const m of read(f).matchAll(/from "([^"]+)"/g)) expect(m[1]).toMatch(/^node:/);
  });
});
```

`read` and `json` are local helpers that read from the repo root.

- [ ] **Step 3: Run it and check it fails.** `npx vitest run test/licensing.test.ts` should fail because `LICENSE` is missing.
- [ ] **Step 4: Implement.**
  - Download the Shield text with `curl -fsSL` from the URL in Global Constraints and append the Required Notice line.
  - `plugins/cli/LICENSE` is two lines: this package is licensed under PolyForm Shield 1.0.0, and the full text is in `LICENSE` at the repository root.
  - Set the license fields and SPDX headers.
  - In `build-plugins.mjs`, write the root `LICENSE` into `dist-plugins/npm/theagenthub-cli/LICENSE`, and fix the header comment: the plugin repo has "none of the hub's or CLI's source" except the two MIT plugin sources.
- [ ] **Step 5: Run the test and the build.** `npx vitest run test/licensing.test.ts test/plugins.test.ts` should pass. Then run `node scripts/build-plugins.mjs` and check the license file heads:
  - `head -1 dist-plugins/npm/theagenthub-cli/LICENSE` should give `# PolyForm Shield License 1.0.0`;
  - `dist-plugins/npm/theagenthub-opencode/LICENSE`, `dist-plugins/npm/theagenthub-pi/LICENSE` and `dist-plugins/repo/LICENSE` should all start with `MIT License`.
- [ ] **Step 6: Commit.** Message: "PolyForm Shield for the main repo, MIT for the plugins".

### Task 2: CI and release workflows safe for a public repo

**Files:**
- Modify: `.github/workflows/ci.yml`, `.github/workflows/release.yml` (jobs `npm`, `plugin-repo`, `publish-get`, `deploy-hub`), `.github/workflows/npm.yml`, `docs/cli-downloads.md` (runners and settings sections)
- Create: `test/workflows.test.ts`

**Interfaces:**
- Produces: the environment name `release`, used by Tasks 5 and 7.

- [ ] **Step 1: Write `test/workflows.test.ts`** (parse with `yaml`):
  - `"ci runs only on GitHub-hosted runners"`: every job in `ci.yml` has `runs-on` equal to `"ubuntu-latest"`, and the file text has no `self-hosted`.
  - `"every job that uses a secret is in the release environment"`: for each job in `release.yml` and `npm.yml` whose YAML text contains `secrets.`, `job.environment` is `"release"`.
  - `"no artifacts"`: no workflow file contains `upload-artifact` or `download-artifact`.
  - `"npm.yml says to run it from the tag"`: `npm.yml` text contains `--ref v`.
  - `"the GitHub release carries the license"`: the `release` job's steps mention `LICENSE`.
- [ ] **Step 2: Run it and check it fails.** `npx vitest run test/workflows.test.ts` should fail on the ci and environment cases.
- [ ] **Step 3: Implement.**
  - `ci.yml`: both jobs run on `ubuntu-latest`. The test job gets a `services.postgres` container (`postgres:16`, `POSTGRES_PASSWORD: postgres`, `POSTGRES_DB: agenthub_test`, port `5432:5432`, health-check options) and `AGENTHUB_TEST_DATABASE_URL: postgres://postgres:postgres@localhost:5432/agenthub_test`. Drop the `ci/runner-deps.sh` and `ci/test-postgres.sh` steps, keep `--maxWorkers=3`, and update the header comment.
  - `release.yml`: add `environment: release` to the four jobs, and add a header line saying the secrets live in that environment. The `release` job also copies the root `LICENSE` into `dist-bin/` before the checksums, so the GitHub release carries it next to the binaries.
  - `npm.yml`: add `environment: release`, and change the header and the `tag` input description to: run it from the tag, `gh workflow run npm.yml --ref v<version> -f tag=v<version>`.
  - `docs/cli-downloads.md`:
    - the secrets now go in the `release` environment (Settings → Environments), limited to `v*` tags;
    - CI runs on GitHub-hosted runners, releases on the org runners;
    - update the npm republish command.
- [ ] **Step 4: Run the tests.** `npx vitest run test/workflows.test.ts test/wiki.test.ts` should pass. Also check the YAML parses: `node -e` with `yaml.parse` on all three files.
- [ ] **Step 5: Commit.** Message: "CI on GitHub-hosted runners; release secrets in the release environment".

### Task 3: Docs, README, website and wiki

**Files:**
- Modify: `README.md` (new `## License` section near the end), `CHANGELOG.md` (Unreleased), `docs/cli-downloads.md:10`, `docs/deploy-server.md:38`, `docs/wiki/Home.md`, `website/index.html` (footer nav and the self-hosting FAQ at line ~432), `docs/design/orchestrator-and-workers.md:406`

- [ ] **Step 1: README `## License`.** Three short paragraphs:
  - the hub, CLI and everything else here is under PolyForm Shield 1.0.0 ([LICENSE](LICENSE));
  - in plain words, you may use, change and run it, commercially too, but not to offer a product that competes with Agent Hub;
  - the plugins (`plugins/`, the public plugin repo, `@theagenthub/opencode`, `@theagenthub/pi`) are MIT ([plugins/LICENSE](plugins/LICENSE)).

  Link CONTRIBUTING.md and SECURITY.md (Task 4).
- [ ] **Step 2: CHANGELOG.** A line under Unreleased: "**The source is public.** The hub and CLI are under PolyForm Shield 1.0.0 (use, change and self-host, but not to compete with Agent Hub); the plugins stay MIT. Bugs and ideas are welcome as issues."
- [ ] **Step 3: Private-repo wording.**
  - `cli-downloads.md:10`: get.theagenthub.app stays the installer's source; GitHub Releases are downloadable too now.
  - `deploy-server.md:38`: cloning needs no token.
  - Reword `orchestrator-and-workers.md:406` without the person's name ("the existing claude-session-orchestrator tool").
- [ ] **Step 4: Wiki and website.**
  - `Home.md`: one line saying the source is on GitHub under PolyForm Shield, with the plugins MIT.
  - Website footer: add `<a href="https://github.com/division-software/theagenthub">Source</a>`.
  - Self-hosting FAQ: you can run the hub yourself from the source (link `docs/deploy-server.md` on GitHub) under PolyForm Shield, or email support for help.
- [ ] **Step 5: Grep for stale claims.** Run `git grep -n -i -E "repo is private|private repo(sitory)? *(,|\.|$)|is private" -- README.md docs website ':!docs/superpowers'`. The only hits left should be about users' private repos (code-host access), not this repo.
- [ ] **Step 6: Tests.** `npx vitest run test/wiki.test.ts test/pages.test.ts` should pass.
- [ ] **Step 7: Commit.** Message: "Docs and website: the source is public under PolyForm Shield".

### Task 4: Contributor and security files

**Files:**
- Create: `CONTRIBUTING.md`, `SECURITY.md`, `.github/pull_request_template.md`, `.github/ISSUE_TEMPLATE/bug.yml`, `.github/ISSUE_TEMPLATE/idea.yml`, `.github/ISSUE_TEMPLATE/config.yml`
- Test: extend `test/licensing.test.ts`

- [ ] **Step 1: Add to `test/licensing.test.ts`**: `it("points people at issues and private security reports")`. It asserts that `CONTRIBUTING.md` contains `issues` and `pull requests`, that `SECURITY.md` contains `security@theagenthub.app` and `/security/advisories/new`, and that every file in `.github/ISSUE_TEMPLATE/` parses as YAML.
- [ ] **Step 2: Run it and check it fails.**
- [ ] **Step 3: Write the files.**
  - CONTRIBUTING: issues welcome; outside pull requests aren't accepted yet and are closed with a pointer to an issue; how to run the tests (`npm test`, `npm run typecheck`, Postgres via `AGENTHUB_TEST_DATABASE_URL`); the license line.
  - SECURITY: report privately at `https://github.com/division-software/theagenthub/security/advisories/new` or `security@theagenthub.app`; don't open public issues for vulnerabilities; the hosted hub is hub.theagenthub.app.
  - PR template: one paragraph repeating the CONTRIBUTING policy.
  - Issue forms: bug (what happened, what you expected, harness, `agenthub --version`, OS) and idea.
  - `config.yml`: `blank_issues_enabled: false`, with a contact link to SECURITY.md for vulnerabilities.
- [ ] **Step 4: Run it and check it passes.** `npx vitest run test/licensing.test.ts`.
- [ ] **Step 5: Commit.** Message: "CONTRIBUTING, SECURITY and issue templates".

### Task 5: The settings check script

**Files:**
- Create: `scripts/check-public-ready.sh`, `test/check-public-ready.test.ts`

**Interfaces:**
- Consumes: environment `release` (Task 2).
- Produces: `scripts/check-public-ready.sh [owner/repo]` (default `division-software/theagenthub`). It prints one `ok:`, `FAIL:` or `CANT:` line per check, exits 0 only when every line is `ok:`, and calls only `gh api`.

- [ ] **Step 1: Write `test/check-public-ready.test.ts`.** Put a fake `gh` script first on `PATH`. It maps the API path in `$2` to canned JSON from a temp dir, and exits 1 with `HTTP 403` for a path with no file. Cases:
  - `"passes when every setting is right"`: exit 0, and every line starts with `ok:`.
  - `"fails when fork PRs from outside contributors run without approval"`: `approval_policy` is `first_time_contributors`; exit non-zero and a `FAIL:` line naming the approval setting.
  - `"fails when a release secret is still a repo secret"`: repo secrets include `NPM_TOKEN`; a `FAIL:` line.
  - `"says it can't check the runner group without admin:org"`: the runner-groups path returns 403; a `CANT:` line and a non-zero exit.
- [ ] **Step 2: Run it and check it fails.** The script is missing.
- [ ] **Step 3: Implement the script** (POSIX `sh`, with `jq` through `gh api --jq`). The checks, with the API paths the fake must answer:
  - `repos/R/actions/permissions/fork-pr-contributor-approval`: `.approval_policy == "all_external_contributors"`;
  - `repos/R/environments/release`: the environment exists, and `.deployment_branch_policy.custom_branch_policies == true`;
  - `repos/R/environments/release/deployment-branch-policies`: one policy with name `v*` and type `tag`;
  - `repos/R/environments/release/secrets`: names include `NPM_TOKEN`, `PLUGINS_DEPLOY_KEY` and `VPS_SSH_KEY`;
  - `repos/R/actions/secrets`: none of those three names;
  - `repos/R/rulesets`: a ruleset with `target == "tag"`; then `repos/R/rulesets/<id>` has `refs/tags/v*` in `.conditions.ref_name.include` and the rules `creation`, `update` and `deletion`;
  - `orgs/O/actions/runner-groups`: the group(s) holding runners `node2-light` and the Mac have `allows_public_repositories == true` (look them up via `orgs/O/actions/runner-groups/<id>/runners`).
- [ ] **Step 4: Run it and check it passes.** `npx vitest run test/check-public-ready.test.ts`.
- [ ] **Step 5: Commit.** Message: "scripts/check-public-ready.sh: checks the GitHub settings before going public".

### Task 6: Content review

**Files:** whatever the scan finds. The report goes to the plan workspace, not into the repo.

- [ ] **Step 1: gitleaks over all history.** Run `colima start` if needed, then `docker run --rm -v "$PWD:/repo" zricethezav/gitleaks:v8.21.2 git /repo --log-opts="--all" --redact -f json -r /repo/.superpowers/gitleaks.json`. The result should be zero findings, or each finding judged a false positive with its reason written in the report.
- [ ] **Step 2: Address search.** The VPS IP comes from the `VPS_SSH_HOST` repo variable: `gh variable get VPS_SSH_HOST`. Grep the tree and `git log --all -p` for:
  - that IP;
  - the SSH user;
  - the aliases `homemedia`, `ozetta`, `node2`;
  - `nurhak` outside the commit authors;
  - home paths (`/Users/[a-z]`, `/home/[a-z]` other than `/home/runner`).

  Record each hit in the report as fix-in-tree, harmless or owner-decision.
- [ ] **Step 3: Fix in-tree hits.** Fix only what is clearly internal, such as a real IP or a personal path in docs. Commit with message "Remove internal addresses from docs" if there are any.
- [ ] **Step 4: Stop for any real secret.** Report it to the controller. Rotating it and deciding whether going public can go ahead are the owner's calls.
- [ ] **Step 5: Full suite.** Run `npm run typecheck` and `AGENTHUB_TEST_DATABASE_URL=postgres://postgres:postgres@localhost:55433/agenthub_test npx vitest run --maxWorkers=4`. Everything should pass.

### Task 7 (controller with owner): pull request, settings and secrets

- [ ] Push `public-repo` and open the pull request. Its CI runs on GitHub-hosted runners while the repo is still private, which also shows whether the org's billing problem blocks them. If it does, apply the spec's fallback and tell the owner.
- [ ] Merge once it's green and the owner agrees.
- [ ] Create the `release` environment with a `v*` tag deployment policy, and the `v*` tag ruleset (creation, update, deletion; bypass for repo admins), using `gh api`.
- [ ] Secrets can't be copied, so the owner enters them into the environment (`gh secret set NAME --env release`):
  - a new `NPM_TOKEN` (the old one has expired);
  - the existing or a regenerated `PLUGINS_DEPLOY_KEY` and `VPS_SSH_KEY`.

  Then delete the three repo-level secrets.
- [ ] The owner or an org admin sets fork PR approval to all external contributors, and lets the runner group serve public repos (restricted to `release.yml` and `npm.yml` if the plan offers it).
- [ ] Run `scripts/check-public-ready.sh`; every line should be `ok:`.

### Task 8 (controller with owner): branch cleanup

- [ ] List remote branches merged into `main` with `git branch -r --merged origin/main`, and unmerged ones with last commit date. Show both to the owner.
- [ ] On the owner's yes, delete the merged ones with `git push origin --delete …`. Delete unmerged ones only as the owner names them.

### Task 9 (controller with owner): go public and verify

- [ ] Only on the owner's explicit go:
  - the colleague has been told about their email in two commits;
  - `security@theagenthub.app` exists;
  - `gh repo edit division-software/theagenthub --visibility public --accept-visibility-change-consequences`;
  - enable private vulnerability reporting (`gh api -X PUT repos/division-software/theagenthub/private-vulnerability-reporting`).
- [ ] Verify:
  - a test pull request from a branch runs CI on GitHub-hosted runners;
  - `gh workflow run npm.yml --ref v0.5.6 -f tag=v0.5.6` publishes the npm packages for 0.5.6, which proves the environment secrets and the public-repo runner group;
  - `npm view @theagenthub/cli version` shows `0.5.6`.
- [ ] Update the memory note on CI/releases (runners, environment, npm republish command).
