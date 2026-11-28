# CLI downloads (get.theagenthub.app)

People install the CLI with one line:

```sh
curl -fsSL https://get.theagenthub.app | sh                  # macOS and Linux
irm https://get.theagenthub.app/install.ps1 | iex             # Windows PowerShell
```

The installer downloads from `get.theagenthub.app`, which the hub server's Caddy serves from [`deploy/server/get/`](../deploy/server/get/). The same binaries are on the repo's GitHub Releases too:

```
get/
  install.sh           the shell installer, also served at /
  install.ps1          the PowerShell installer, also served at / to PowerShell
  latest               the newest version, like "v0.2.0" (not in git)
  releases/v0.2.0/     agenthub-<os>-<arch>[.exe] and SHA256SUMS (not in git)
  plugins/             the Claude Code plugin marketplace (docs/plugins.md; not in git)
```

`agenthub update` and the hooks' daily "newer version" check read the same `latest` and `releases/`.

The installers read `latest`, download the binary for the machine, check it against `SHA256SUMS` and put it in `~/.local/bin` (on Windows `%LOCALAPPDATA%\Programs\agenthub`, added to the user's `PATH`). `AGENTHUB_VERSION` pins a release, `AGENTHUB_INSTALL_DIR` picks the folder, and `AGENTHUB_DOWNLOAD_URL` points them at another server with the same layout (`https://`, or `http://` for localhost). On the default server the `SHA256SUMS` they check against is the one on the tag's GitHub release (`https://github.com/division-software/theagenthub/releases/download/<version>/SHA256SUMS`), so each release must also be uploaded there with that file; a custom server is checked against its own `SHA256SUMS`.

## One-time setup

1. **DNS.** In Cloudflare, add an `A` record for `get` pointing at the hub server (the same IP as `hub`), set to **DNS only** (grey cloud) so Caddy can get its certificate.
2. **Caddy.** On the server:
   ```sh
   cd /opt/agenthub && git pull
   cd deploy/server
   echo 'GET_DOMAIN=get.theagenthub.app' >> .env
   docker compose up -d caddy
   ```
   Without `GET_DOMAIN` the block only answers plain HTTP for `get.localhost`, so a self-hosted hub serves nothing extra.
3. **Publish a release** (below). Until then the installer says it couldn't reach the server, since there's no `latest` yet.

Check it with `curl -fsSL https://get.theagenthub.app | head -3`.

## Publishing a release

Bump `version` in `package.json`, add its entry to [`CHANGELOG.md`](../CHANGELOG.md) and merge that to `main`. Then push the tag:

```sh
git checkout main && git pull --ff-only
git tag v<version> && git push origin v<version>
```

The tag starts [`release.yml`](../.github/workflows/release.yml). Its jobs run on GitHub-hosted runners (below). It checks that the tag matches `package.json` and then:

| Job | What it publishes | Needs |
| --- | --- | --- |
| `build`, `darwin`, `release` | The Linux and Windows binaries, the macOS ones (built on a GitHub macOS runner, since they need `codesign`) and `SHA256SUMS`, as the GitHub release for the tag. It stops if a binary is missing, and nothing below runs. | nothing |
| `npm` | `@theagenthub/cli`, `@theagenthub/opencode` and `@theagenthub/pi` | the `NPM_TOKEN` secret (below) |
| `plugin-repo` | The public plugin repo, [division-software/agenthub-plugins](https://github.com/division-software/agenthub-plugins) | the `PLUGINS_DEPLOY_KEY` secret ([plugins.md](plugins.md#releasing)) |
| `image` | The hub's Docker image, `ghcr.io/division-software/theagenthub:<version>` and `:latest`, for `linux/amd64` and `linux/arm64` (the job's own token, no secret) | `release` |
| `publish-get` | The binaries, `SHA256SUMS`, `LICENSE` and the plugin marketplace on get.theagenthub.app | the `VPS_SSH_*` settings (below) |
| `deploy-hub` | Updates the hub server to the tag: pulls the `image` job's image and restarts ([deploy-server.md](deploy-server.md#updating)), so it waits for `image` too | the `VPS_SSH_*` settings (below) |

Without the `VPS_SSH_*` settings, `publish-get` and `deploy-hub` are skipped. If a job fails, fix it and run the workflow again by hand: **Actions**, then **release**, then **Run workflow** on the tag. Versions that are already on npm are skipped, so that's safe. To publish only the npm packages of a tag (say its `npm` job failed and its own workflow can't run again), run the **npm** workflow from that tag: `gh workflow run npm.yml --ref v<version> -f tag=v<version>` (or **Actions**, then **npm**, then **Run workflow**, picking the tag in both places). Run from `main`, GitHub refuses it ("not allowed to deploy to release"), since the `release` environment only serves tags.

### The runners

Every workflow runs on GitHub-hosted runners, which are free for this public repo:

- **CI** (`ci.yml`, on pull requests and pushes to `main`) runs on `ubuntu-latest`, with Postgres as a service container and the tests on 3 workers. It gets a read-only token and no secrets, so a pull request from a fork can't publish anything.
- **Releases** (`release.yml` and `npm.yml`) run on `ubuntu-latest`, and the two macOS binaries on `macos-latest` (an ad-hoc `codesign` signature is enough). They run only on tags and by hand, which takes write access. CI doesn't build the Docker image; the `image` job does that on a tag, through QEMU for arm64.

SSH keys stay in the job's temp directory ([`ci/ssh-key.sh`](../ci/ssh-key.sh)), and git gets its name and email from the environment. The binaries pass between jobs through the Actions cache, not as artifacts, since the org's artifact storage is shared and fills up.

### The Docker image (one time)

The `image` job pushes to GitHub's container registry, where a new package starts out private. After the first release, make it public so servers can pull without logging in: in the organization's **Packages** settings, open the `theagenthub` package, link it to the `theagenthub` repository (**Connect repository**) and change its visibility to **Public**. Until you do, `scripts/deploy-hub.sh` can't pull the image, so it falls back to building it from the checked-out tag on the server (slower, but it works). The job needs nothing else: it signs in with the workflow's token, which has `packages: write` for that job only.

### Settings for the release workflow (one time)

The secrets go in the **`release`** environment (**Settings**, then **Environments**), whose deployment rule allows only `v*` tags, so nothing but a release can read them. A tag ruleset lets only admins create, move or delete `v*` tags. The variables stay under **Settings**, then **Secrets and variables**, then **Actions**. **Settings**, then **Actions**, must also require approval for workflows from all outside contributors. [`scripts/check-public-ready.sh`](../scripts/check-public-ready.sh) checks all of this.

- **`NPM_TOKEN`** (secret): on npmjs.com, **Access Tokens**, then **Generate New Token**, **Granular Access Token**, with **Read and write** on the three `@theagenthub` packages (or the `theagenthub` organization) and an expiry you'll renew. Your packages require two-factor authentication to publish, so check **Bypass two-factor authentication (2FA)** when you make it. npm's trusted publishing works only on GitHub-hosted runners, so the self-hosted runner publishes with this token. npm plans to stop direct publishing with 2FA-bypass tokens around January 2027; after that, publish with npm's staged publishing, or move the `npm` job to a GitHub-hosted runner with trusted publishing.
- **npm trusted publishing (when the release ran on GitHub-hosted runners).** For each of the three packages, on npmjs.com open the package, then **Settings**, then **Trusted publishing**, and add GitHub Actions with organization `division-software`, repository `theagenthub` and workflow `release.yml`. The packages then publish with provenance.
- **`PLUGINS_DEPLOY_KEY`** (secret): see [plugins.md](plugins.md#releasing).
- **`VPS_SSH_HOST`** (variable): the server as `user@<ip>`. That user needs write access to `/opt/agenthub` and to Docker (the `docker` group).
- **`VPS_SSH_KNOWN_HOSTS`** (variable): the output of `ssh-keyscan <ip>`.
- **`VPS_SSH_KEY`** (secret): a private key whose public half is in that user's `~/.ssh/authorized_keys` on the server. Make one just for this: `ssh-keygen -t ed25519 -N '' -f agenthub-release`.

### By hand

Everything the workflow does can be run from a machine that has the access:

```sh
npm ci
node scripts/build-cli.mjs --target all          # on a Mac; elsewhere leave out the darwin targets
node scripts/build-plugins.mjs                   # the harness plugins and npm packages, at the same version
scripts/publish-cli.sh <ssh-host>                # e.g. root@<server>, or an alias from ~/.ssh/config
scripts/publish-plugin-repo.sh                   # the public plugin repo (docs/plugins.md)
scripts/publish-npm.sh                           # the npm packages (npm login first)
scripts/deploy-hub.sh <ssh-host>                 # the hub server, to the tag for package.json's version
```

`build-cli.mjs --target` downloads the other platforms' build of the same Node version from nodejs.org (checked against its `SHASUMS256.txt`) and injects the CLI into it, so one machine can build every target. macOS targets need `codesign`, which only a Mac has. Only the binary for the machine you're on gets a smoke test, so try the others on their platform when you can.

`publish-cli.sh` writes `SHA256SUMS`, uploads to `releases/<version>/` the binaries, `SHA256SUMS` and the `LICENSE` from the same folder (when it has one) to the same release folder, only swaps the folder in when every file arrived and then updates `latest`, so an install that's running meanwhile never sees half a release.
