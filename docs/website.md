# The website (theagenthub.app)

The landing page lives in [`website/`](../website/). It's plain HTML, CSS and JavaScript with no build step, so what's in the folder is what gets served.

It's deployed by **Cloudflare Pages' Git integration**: Cloudflare watches this repo and publishes `website/` on every push to `main` that touches it. This doesn't use GitHub Actions, and every pull request that changes the site gets its own preview URL.

## One-time setup (about 10 minutes, in the Cloudflare account that has the theagenthub.app zone)

1. In the Cloudflare dashboard, open **Workers & Pages**, then **Create**, then the **Pages** tab, then **Connect to Git**.
2. Connect GitHub and give the Cloudflare app access to the `division-software/theagenthub` repo (pick it under "Only select repositories"). Someone with admin rights on the repo has to approve this.
3. Pick the repo and set:
   - Project name: `theagenthub` (this gives `theagenthub.pages.dev`)
   - Production branch: `main`
   - Framework preset: `None`
   - Build command: leave empty
   - Build output directory: `website`
4. Click **Save and Deploy**. The first deploy takes under a minute.
5. Open the project, then **Custom domains**, then **Set up a custom domain**, and add `theagenthub.app`. Do the same for `www.theagenthub.app`. Because the zone is in the same account, Cloudflare creates the DNS records and the certificate itself. Leave the `hub` record alone; it stays "DNS only" and points at the server.
6. So that hub-only changes don't redeploy the site, open **Settings**, then **Build**, then **Build watch paths**, and set Include paths to `website/*`.

To send `www` to the bare domain, add a Redirect Rule in the zone (Rules, then Redirect Rules): when hostname equals `www.theagenthub.app`, redirect to `https://theagenthub.app${http.request.uri.path}` with a 301.

## Changing the site

Edit files in `website/` and push. Previews show up as a check on the pull request; merging to `main` deploys to theagenthub.app. Preview the page locally with:

```sh
cd website && python3 -m http.server 8080    # then open http://localhost:8080
```

The agent picker under **Get started** is built from [`website/agents.js`](../website/agents.js): each agent's install step, whether it needs the CLI or the house rules, and what it can do (notices, the check before going idle, waking when idle). To add an agent, or move one from coming soon to supported, edit that list only. Link straight to one with `?agent=<id>#start`, such as `https://theagenthub.app/?agent=codex#start`.

`website/_headers` sets security headers on Cloudflare Pages. CSS and JS are revalidated on every visit, so a new deploy shows up right away. `website/404.html` is the not-found page.

## Without Cloudflare Pages

The one-server setup can serve the same folder through Caddy instead. See "Serving your website too" in [deploy-server.md](deploy-server.md), and copy `website/` into `deploy/server/site/`. That route has no automatic deploy on push.
