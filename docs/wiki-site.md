# The wiki site (wiki.theagenthub.app)

The wiki's source is the Markdown in [`docs/wiki/`](wiki/). [`wiki-site/`](../wiki-site/) turns it into a static site: `npm run build` there writes one HTML page per Markdown file into `wiki-site/dist/`, with the sidebar from `docs/wiki/_Sidebar.md`, an "on this page" list, and the landing page's look.

Links between pages stay as they are in the Markdown (`Getting-Started.md`, `harnesses/README.md`); the build turns them into clean URLs (`/Getting-Started`, `/harnesses/`). Links that leave the wiki, like `../deploy.md`, go to the file on GitHub. Headings get the same anchors GitHub gives them.

It's deployed the same way as [the website](website.md): a **Cloudflare Pages** project connected to this repo, which rebuilds on every push to `main` that touches the wiki. No GitHub Actions.

## One-time setup (about 10 minutes, in the Cloudflare account that has the theagenthub.app zone)

1. In the Cloudflare dashboard, open **Workers & Pages**, then **Create**, then the **Pages** tab, then **Connect to Git**.
2. Pick the same GitHub account and this repo (the Cloudflare app already has access if the website project is set up).
3. Set:
   - Project name: `theagenthub-wiki` (this gives `theagenthub-wiki.pages.dev`)
   - Production branch: `main`
   - Framework preset: `None`
   - Build command: `npm run build`
   - Build output directory: `dist`
   - Under **Root directory (advanced)**: `wiki-site`
   - Under **Environment variables (advanced)**: add `NODE_VERSION` = `22` (`wiki-site/.nvmrc` says the same, this is belt and braces)
4. Click **Save and Deploy**. Cloudflare runs `npm ci` in `wiki-site/` and then the build; it takes about a minute.
5. Open the project, then **Custom domains**, then **Set up a custom domain**, and add `wiki.theagenthub.app`. Because the zone is in the same account, Cloudflare adds the `wiki` CNAME record and the certificate itself.
6. So that hub and website changes don't rebuild the wiki, open **Settings**, then **Build**, then **Build watch paths**, and set Include paths to `docs/wiki/*`, `wiki-site/*`, `src/cli/help.ts` (the CLI reference is built from it) and `website/favicon.*`, `website/icon.png` and `website/apple-touch-icon.png` (the wiki copies the website's icons).

## Changing the wiki

Edit the Markdown in `docs/wiki/` and push. Pull requests that touch it get a preview URL as a check; merging to `main` updates wiki.theagenthub.app. A new page also needs a line in `docs/wiki/_Sidebar.md`.

The command sections of [CLI-Reference.md](wiki/CLI-Reference.md) are generated from the CLI's help text in `src/cli/help.ts`, between the BEGIN and END markers in that file. The build regenerates them every time, so the site always shows the current help. To update the copy in the repo too, run `npm run cli-reference` in `wiki-site/`; `npm test` fails until you do. The rest of that page (the intro and the environment and files tables) is written by hand. The rule for keeping the other pages current is in [AGENTS.md](../AGENTS.md#keep-the-wiki-current).

The build loads `help.ts` with Node 22's built-in TypeScript stripping (`--experimental-strip-types`). If that fails, it warns and uses `CLI-Reference.md` as it is in the repo.

To preview locally:

```sh
cd wiki-site && npm ci && npm run serve    # then open http://localhost:8081
```

The local server doesn't strip `.html` the way Cloudflare Pages does, so open `/Getting-Started.html` rather than `/Getting-Started` there.

## Without Cloudflare Pages

The hub server's Caddy can serve `wiki-site/dist/` instead: build it, copy `dist/` to the server, and add a site block like the website one in `deploy/server/Caddyfile` with `try_files {path} {path}.html {path}/index.html`. That route has no automatic deploy on push.
