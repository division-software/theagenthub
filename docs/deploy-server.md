# Deploying Agent Hub on your own server

This runs the hub, Postgres and [Caddy](https://caddyserver.com) (for HTTPS) on one Linux server, such as a Hetzner Cloud or DigitalOcean machine. 2 vCPU and 4 GB of RAM is plenty to start. The files are in [`deploy/server/`](../deploy/server/).

The examples use `hub.theagenthub.app` for the hub. Replace it with your own domain.

## 1. Open the firewall

Docker opens ports past `ufw`, so use your provider's firewall. In the Hetzner Cloud console, open Firewalls, then Create Firewall, and allow these inbound ports:

- TCP 22 (SSH)
- TCP 80 (Caddy needs it to get certificates)
- TCP 443 and UDP 443 (HTTPS)

Apply the firewall to your server.

## 2. Point the domain at the server

In Cloudflare, open DNS for `theagenthub.app` and add a record:

- Type `A`, name `hub`, content: your server's IPv4 address, proxy status **DNS only** (grey cloud).
- If the server has IPv6, add an `AAAA` record for `hub` too.

Keep it on "DNS only": Caddy issues the certificate itself and streams `/api/stream` without buffering. Check it from your own machine: `dig +short hub.theagenthub.app` should print the server's IP.

## 3. Install Docker and get the code

SSH in as root (`ssh root@<server-ip>`) and run, on Ubuntu or Debian:

```sh
apt-get update && apt-get -y upgrade
apt-get install -y git unattended-upgrades     # automatic security updates
curl -fsSL https://get.docker.com | sh
git clone https://github.com/division-software/theagenthub.git /opt/agenthub
cd /opt/agenthub/deploy/server
```

The repo is public, so cloning needs no sign-in.

## 4. Write the secrets

Still in `/opt/agenthub/deploy/server`:

```sh
cat > .env <<EOF
HUB_DOMAIN=hub.theagenthub.app
AGENTHUB_BASE_URL=https://hub.theagenthub.app
POSTGRES_PASSWORD=$(openssl rand -hex 16)
AGENTHUB_TOKEN_KEY=$(openssl rand -base64 32)
AGENTHUB_SESSION_SECRET=$(openssl rand -hex 32)
AGENTHUB_OPERATORS=github:<your-login>
EOF
chmod 600 .env
cat .env
```

Copy the printed `AGENTHUB_TOKEN_KEY` into your password manager. If it's lost, every user has to link their code hosts again, and messages sealed with it can't be read.

## 5. Start it

```sh
docker compose pull                   # the hub's published image, from ghcr.io
docker compose up -d
docker compose logs -f hub caddy      # Ctrl-C to stop watching
```

To build the hub from source instead of pulling it, run `docker compose build hub` first (the first build takes a few minutes). Wait until Caddy logs `certificate obtained successfully`, then open `https://hub.theagenthub.app/healthz`. It should say `{"ok":true}`.

No code host is enabled yet. That's expected: a code host without OAuth credentials stays off.

Once you have registered the apps and filled in the credentials, test the code hosts from inside the running container: `docker compose exec hub node dist/server/admin-cli.js providers check`. `... providers resolve <git remote>` shows which project ID a remote maps to. A custom `providers.yaml` has to be mounted into the hub container first (this compose file has no such volume): add a volume for the file under the hub service and set `AGENTHUB_CONFIG` to its path inside the container.

## 6. Register the OAuth apps

**GitHub:** create a **GitHub App**, not an OAuth App. The hub asks GitHub for no scopes, so it relies on the App's read-only permissions and on which repos the App is installed on. An OAuth App without scopes only sees public repos, and joining a private one fails with `NO_REPO_ACCESS`.

Go to [New GitHub App](https://github.com/settings/apps/new):
- Homepage URL: `https://hub.theagenthub.app`
- Callback URL: `https://hub.theagenthub.app/oauth/callback/github`
- Expire user authorization tokens: checked (the hub refreshes them).
- Webhook: uncheck **Active**, unless you want [triggers](wiki/Triggers.md) (below).
- Repository permissions: **Contents: Read-only** and **Issues: Read and write** (for task lists, and for opening, assigning and closing tasks). Metadata: Read-only comes with it. Issues: Read-only is enough if you only want task lists.
- Where can this GitHub App be installed: **Any account**, so other people can install it on their own repos and orgs.

**Triggers (optional):** to let people have a worker review each push to the default branch or each new pull request, turn the App's webhook on: under **Webhook**, check **Active**, set the URL to `https://hub.theagenthub.app/api/webhooks/github` and the secret to a long random string (`openssl rand -hex 32`), then under **Subscribe to events** check **Push** and **Pull request**. GitHub only offers an event once the App has the permission it needs, so if a checkbox is greyed out, add the read-only repository permission GitHub names next to it. Put the same secret in `.env` as `AGENTHUB_GITHUB_WEBHOOK_SECRET`.

If your App already exists, add **Issues: Read and write** (or Read-only) under Permissions & events. GitHub asks every account the App is installed on to accept the new permission; until an account does, task lists on its repos say the hub can't read issues.

Create it, then under **Advanced** click **Make public** so other people can install it. Copy the **Client ID** (it starts with `Iv`, not the numeric App ID), then generate a client secret and copy it. Click **Install App** and pick the repos the hub should see. Everyone who joins a private repo needs the App installed on it, by themselves or by their org's admin.

**GitLab:** go to [Applications](https://gitlab.com/-/user_settings/applications), then Add new application.
- Redirect URI: `https://hub.theagenthub.app/oauth/callback/gitlab`
- Confidential: checked. Scopes: `read_user`, `read_api`.
- Copy the Application ID and the Secret.

**Bitbucket:** go to your workspace, then Settings, then OAuth consumers, then Add consumer.
- Callback URL: `https://hub.theagenthub.app/oauth/callback/bitbucket`
- Check "This is a private consumer". Permissions: Account Read, Repositories Read.
- Copy the Key and the Secret.

Add them to `.env` on the server (`nano .env`):

```
AGENTHUB_GITHUB_CLIENT_ID=...
AGENTHUB_GITHUB_CLIENT_SECRET=...
AGENTHUB_GITHUB_APP_SLUG=...          # the GitHub App's URL name, from github.com/apps/<name>
AGENTHUB_GITLAB_CLIENT_ID=...
AGENTHUB_GITLAB_CLIENT_SECRET=...
AGENTHUB_BITBUCKET_CLIENT_ID=...       # the consumer's Key
AGENTHUB_BITBUCKET_CLIENT_SECRET=...
```

Then run `docker compose up -d` to restart the hub with them, and `docker compose logs hub | head -30` to check. Each provider should report ok. A wrong credential stops the hub, and the log names the provider.

## 7. Set up backups

Run `./backup.sh` once by hand to check it works, then schedule it with `crontab -e` and this line:

```
15 3 * * * /opt/agenthub/deploy/server/backup.sh >> /var/log/agenthub-backup.log 2>&1
```

It writes a compressed dump to `/var/backups/agenthub` every night and keeps 14 days. A dump on the same disk doesn't survive losing the server, so also turn on Hetzner's server Backups (about +20% on the server price), or copy the dumps elsewhere.

To restore a dump: `gunzip -c <file>.sql.gz | docker compose exec -T db psql -U agenthub agenthub`.

## 8. Use it

1. Add the hub to a harness: `{"type": "http", "url": "https://hub.theagenthub.app/mcp"}`. The harness signs you in through the browser the first time.
2. For notifications, on your own machine: `agenthub login --hub https://hub.theagenthub.app`, then `agenthub hooks install claude-code`.

## Updating

Each release updates the hub on its own: when the `release` environment has the `VPS_SSH_*` secrets, the `deploy-hub` job in the release workflow deploys the tag ([cli-downloads.md](cli-downloads.md#publishing-a-release)). To deploy by hand from a machine with SSH access to the server:

```sh
scripts/deploy-hub.sh <ssh-host> [tag]      # tag defaults to v<package.json version>
```

It pushes the tag to `/opt/agenthub` over SSH, checks it out, pulls the release's image (`AGENTHUB_VERSION` picks the tag), runs `docker compose up -d --no-build` and waits for the hub's healthcheck. If the pull fails (the image package is still private, as it is after the first release until its owner makes it public; see [cli-downloads.md](cli-downloads.md#the-docker-image-one-time)), the script says so and builds the image from the checked-out tag instead, which takes a few minutes. The server needs no GitHub access for this. If someone edited a tracked file on the server and the release changes that file too, the checkout stops rather than overwrite it, so keep local settings in `.env` and `site/`, which git ignores. The SSH user needs write access to `/opt/agenthub` and to Docker.

Without the script, on the server:

```sh
cd /opt/agenthub && git fetch --tags && git checkout --detach v<version> && cd deploy/server && AGENTHUB_VERSION=<version> docker compose pull hub && AGENTHUB_VERSION=<version> docker compose up -d --no-build
```

If `docker compose pull hub` is refused (the package is still private), run `docker compose build hub` instead. To build the release from source anyway, leave out the pull and run `docker compose up -d --build` (`docker compose build hub` then `up -d` does the same).

`AGENTHUB_VERSION` also works from `.env`: put `AGENTHUB_VERSION=<version>` there to pin the image tag for a plain `docker compose up -d`; without it, compose uses `:latest`.

Migrations run when the hub starts.

## Serving your website too

Caddy can serve a static site from `deploy/server/site/`:

1. Put the site's files in `/opt/agenthub/deploy/server/site/` (git ignores that folder, so `git pull` leaves it alone).
2. Uncomment the website block in `Caddyfile` and set your domain.
3. In Cloudflare, add `A` records for `@` and `www` pointing at the server, set to DNS only.
4. Run `docker compose restart caddy`.

## Serving the CLI installer too

The same Caddy can serve `get.theagenthub.app`, the one-line CLI installer and its binaries. Set `GET_DOMAIN` in `.env` and see [cli-downloads.md](cli-downloads.md).
