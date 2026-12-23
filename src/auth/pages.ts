import type { ProviderInstance, ProviderType } from "../providers/types.js";

export function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

// Inline SVG only: the pages' Content-Security-Policy is default-src 'none', so no images or fonts load.
const HUB_LOGO = `<svg class="logo" viewBox="0 0 32 32" aria-hidden="true"><defs><linearGradient id="hubg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#8b7bff"/><stop offset="1" stop-color="#2ee6c5"/></linearGradient></defs><rect width="32" height="32" rx="8" fill="#0b0c14"/><circle cx="16" cy="16" r="4.5" fill="url(#hubg)"/><g stroke="url(#hubg)" stroke-width="2" stroke-linecap="round"><path d="M16 11.5V7M16 20.5V25M11.5 16H7M20.5 16H25"/></g><g fill="url(#hubg)"><circle cx="16" cy="6" r="2.2"/><circle cx="16" cy="26" r="2.2"/><circle cx="6" cy="16" r="2.2"/><circle cx="26" cy="16" r="2.2"/></g></svg>`;

const ICONS: Record<ProviderType, string> = {
  github: `<svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z"/></svg>`,
  gitlab: `<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#e24329" d="m12 22.1 4.42-13.6H7.58z"/><path fill="#fc6d26" d="M12 22.1 7.58 8.5H1.39z"/><path fill="#fca326" d="M1.39 8.5.04 12.65a.92.92 0 0 0 .33 1.03L12 22.1z"/><path fill="#e24329" d="M1.39 8.5h6.19L4.92.32a.46.46 0 0 0-.87 0z"/><path fill="#fc6d26" d="m12 22.1 4.42-13.6h6.19z"/><path fill="#fca326" d="m22.61 8.5 1.35 4.15a.92.92 0 0 1-.33 1.03L12 22.1z"/><path fill="#e24329" d="M22.61 8.5h-6.19L19.08.32a.46.46 0 0 1 .87 0z"/></svg>`,
  "bitbucket-cloud": `<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#2684ff" d="M.78 1.21a.77.77 0 0 0-.77.89l3.26 19.8c.08.5.51.87 1.02.87h15.65a.77.77 0 0 0 .77-.65l3.26-20.01a.77.77 0 0 0-.77-.89zM14.52 15.5H9.52L8.17 8.44h7.56z"/></svg>`,
  "bitbucket-dc": "",
};
ICONS["bitbucket-dc"] = ICONS["bitbucket-cloud"];

/** The hub's page shell. `head` and `css` add a page's own tags and styles; `wide` drops the card, for the admin panel. */
export function page(title: string, body: string, opts: { wide?: boolean; head?: string; css?: string } = {}): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · Agent Hub</title><link rel="icon" href="/favicon.svg" type="image/svg+xml"><link rel="icon" href="/favicon.png" type="image/png"><link rel="apple-touch-icon" href="/apple-touch-icon.png">${opts.head ?? ""}
<style>
:root{color-scheme:light dark;--bg:#f6f6fb;--fg:#15161f;--muted:#5b5e70;--card:#fff;--line:#e3e4ee;--btn:#fff;--btn-hover:#f1f0ff;--accent:#6d5df5;--ok:#0f9d7a}
@media (prefers-color-scheme:dark){:root{--bg:#0b0c14;--fg:#eef0f7;--muted:#9ea2b8;--card:#14151f;--line:#262838;--btn:#1b1c29;--btn-hover:#232436;--accent:#8b7bff;--ok:#2ee6c5}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:26rem;margin:8vh auto;padding:0 16px}
.brand{display:flex;align-items:center;gap:10px;justify-content:center;margin-bottom:20px;font-weight:600;font-size:1.05rem;letter-spacing:.01em}
.logo{width:32px;height:32px}
.card{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:28px 24px;box-shadow:0 1px 2px rgba(0,0,0,.04),0 8px 24px rgba(20,20,60,.06)}
h1{font-size:1.3rem;line-height:1.3;margin:0 0 8px;text-align:center}
p{color:var(--muted);margin:0 0 16px}
.lead{text-align:center}
.note{font-size:.9rem;border-left:3px solid var(--accent);padding:8px 12px;background:var(--btn-hover);border-radius:0 8px 8px 0}
.hosts{display:flex;flex-direction:column;gap:10px;margin-top:20px}
a.btn,button{display:flex;align-items:center;justify-content:center;gap:10px;width:100%;padding:12px 16px;border-radius:10px;border:1px solid var(--line);background:var(--btn);color:var(--fg);font:inherit;font-weight:500;text-decoration:none;cursor:pointer;transition:border-color .15s,background .15s}
a.btn:hover,button:hover,a.btn:focus-visible,button:focus-visible{border-color:var(--accent);background:var(--btn-hover);outline:none}
a.btn svg,button svg{width:20px;height:20px;flex:none}
a.btn.primary,button.primary{background:var(--accent);border-color:var(--accent);color:#fff}
a.btn.primary:hover,button.primary:hover{filter:brightness(1.08);background:var(--accent)}
.tag{font-size:.75rem;font-weight:600;padding:1px 8px;border-radius:999px;background:var(--btn-hover);color:var(--accent);margin-left:auto}
.or{text-align:center;font-size:.85rem;color:var(--muted);margin:14px 0 4px}
input{width:100%;padding:12px;font:inherit;font-size:1.15rem;text-align:center;letter-spacing:.2em;text-transform:uppercase;border-radius:10px;border:1px solid var(--line);background:var(--btn);color:var(--fg);margin-bottom:10px}
input:focus{outline:none;border-color:var(--accent)}
.icon{display:block;width:44px;height:44px;margin:0 auto 12px;color:var(--ok)}
.err{color:#d93a3a}
code{font-size:.95em}
footer{text-align:center;color:var(--muted);font-size:.8rem;margin-top:16px}
main.wide{max-width:72rem;margin:4vh auto}
${opts.css ?? ""}
</style></head><body><main${opts.wide ? ` class="wide"` : ""}><div class="brand">${HUB_LOGO}<span>Agent Hub</span></div>${opts.wide ? body : `<div class="card">${body}</div>`}<footer>Agent Hub connects your coding agents through your code host.</footer></main></body></html>`;
}

/** Where a client named itself from: shown so a look-alike app name can't hide who's asking. */
export interface ClientOrigin {
  /** Host that serves the app's metadata document. */
  from: string;
  /** Host the browser returns to after sign-in; absent for the device flow. */
  returnsTo?: string;
  /** Only loopback redirects: any program on the device could be pretending to be the app. */
  localOnly: boolean;
}

function hostButton(i: ProviderInstance, href: string, lastUsed: boolean): string {
  const icon = ICONS[i.type] ?? "";
  return `<a class="btn${lastUsed ? " primary" : ""}" href="${esc(href)}">${icon}Continue with ${esc(i.displayName)}${lastUsed ? `<span class="tag">Last used</span>` : ""}</a>`;
}

/**
 * The code host picker. `lastUsed` (an instance id this browser signed in with before) goes first and stands out,
 * but is never followed automatically: the person still sees who is asking before anything happens.
 */
export function pickerPage(
  clientName: string,
  instances: ProviderInstance[],
  hrefFor: (i: ProviderInstance) => string,
  origin?: ClientOrigin,
  lastUsed?: string,
  /** Replaces the "wants to act as you" line, for sign-ins that aren't an app asking for access. */
  lead?: string,
): string {
  const last = instances.find((i) => i.id === lastUsed);
  const rest = instances.filter((i) => i !== last);
  const buttons = (last ? [hostButton(last, hrefFor(last), true), `<div class="or">or</div>`] : [])
    .concat(rest.map((i) => hostButton(i, hrefFor(i), false)))
    .join("");
  const about = origin
    ? `<p class="note">The app is described by <strong>${esc(origin.from)}</strong>${origin.returnsTo ? `, and sign-in returns to <strong>${esc(origin.returnsTo)}</strong>` : ""}.${
        origin.localOnly ? " It runs on this device, so continue only if you just started it yourself." : ""
      }</p>`
    : "";
  return page(
    "Sign in",
    `<h1>Sign in to Agent Hub</h1><p class="lead">${lead ? esc(lead) : `<strong>${esc(clientName)}</strong> wants to act as you on Agent Hub. Continue with the code host your project is on.`}</p>${about}<div class="hosts">${buttons}</div>`,
  );
}

export function deviceEntryPage(error?: string, prefill = ""): string {
  return page(
    "Connect a device",
    `<h1>Connect a terminal</h1><p class="lead">Enter the code shown by <code>agenthub login</code>. Only enter a code you started yourself.</p>
${error ? `<p class="err" role="alert">${esc(error)}</p>` : ""}
<form method="post" action="/device"><input name="user_code" autocomplete="off" autofocus placeholder="XXXX-XXXX" value="${esc(prefill)}" required><button class="primary" type="submit">Continue</button></form>`,
  );
}

const CHECK = `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="11" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="m7 12.5 3.2 3.2L17 9" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

/**
 * A finished sign-in or link. For a GitHub App, private repos stay invisible until the App is installed on them,
 * so the page offers that next step, unless the App is known to be installed for the person already.
 */
export function successPage(title: string, message: string, instance?: ProviderInstance, appInstalled?: boolean): string {
  const install = instance?.appInstallUrl && !appInstalled
    ? `<p>To use private repos, install the Agent Hub app on them. Public repos work already.</p><a class="btn primary" href="${esc(instance.appInstallUrl)}">${ICONS.github}Install on your GitHub repos</a>`
    : "";
  return page(title, `${CHECK}<h1>${esc(title)}</h1><p class="lead">${esc(message)}</p>${install}`);
}

/**
 * The explicit "Allow" step before an app gets a code. For an orchestrator token, which can start and direct agents
 * on the person's machines, it is always shown; for any other app, when the app doesn't return to this machine. Shown
 * after sign-in, every time: a code host that already trusts the hub signs in without a click, so this page is the
 * one step a person always sees. The app's name is its own claim, so where sign-in returns to is shown next to it.
 */
export function consentPage(clientName: string, login: string, returnsTo: string, txn: string, origin?: ClientOrigin, orchestrator = false): string {
  const from = origin ? ` It's described by <strong>${esc(origin.from)}</strong>.` : "";
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(returnsTo)
    ? " It runs on this device, so allow it only if you just started it yourself."
    : "";
  const what = orchestrator
    ? { title: "Allow orchestrator", h1: "Allow an orchestrator?", lead: "as an orchestrator", body: "An orchestrator sees all your agents on this hub, across your projects. Later versions let it start agents on your machines and send them instructions, so allow only an app you use to manage your own agents." }
    : { title: "Allow app", h1: "Allow an app?", lead: "on this hub", body: "An app you allow can use this hub as you: it sees your agents and projects, and can send messages and make requests in your name. Allow only an app you opened yourself." };
  return page(
    what.title,
    `<h1>${what.h1}</h1>
<p class="lead"><strong>${esc(clientName)}</strong> wants to act as <strong>${esc(login)}</strong> ${what.lead}.</p>
<p>${what.body}</p>
<p class="note">Sign-in returns to <strong>${esc(returnsTo)}</strong>.${from}${local}</p>
<form method="post" action="/oauth/consent" class="hosts">
<input type="hidden" name="txn" value="${esc(txn)}">
<button class="primary" type="submit" name="decision" value="allow">Allow</button>
<button type="submit" name="decision" value="deny">Don't allow</button>
</form>`,
  );
}

/**
 * The "Allow" step of a device sign-in (`agenthub login`, or a launcher's own), shown after every sign-in. The code is
 * there to compare with the terminal: it's what tells the person's own sign-in from a link someone sent them.
 */
export function deviceConsentPage(clientName: string, login: string, userCode: string, txn: string, launcher = false): string {
  const what = launcher
    ? "It lets your orchestrator start agents on that machine and send them instructions."
    : "It can use this hub as you: it sees your agents and projects, and can send messages and make requests in your name.";
  return page(
    "Connect a terminal",
    `<h1>Connect this ${launcher ? "machine" : "terminal"}?</h1>
<p class="lead"><strong>${launcher ? "agenthub launcher" : esc(clientName)}</strong> wants to sign in as <strong>${esc(login)}</strong>.</p>
<p>${what}</p>
<p>Allow it only if your own terminal shows this code right now: <strong>${esc(userCode)}</strong></p>
<p class="note">If someone sent you a link to this page, don't allow it: they would get access to your account.</p>
<form method="post" action="/oauth/consent" class="hosts">
<input type="hidden" name="txn" value="${esc(txn)}">
<button class="primary" type="submit" name="decision" value="allow">Allow</button>
<button type="submit" name="decision" value="deny">Don't allow</button>
</form>`,
  );
}

/**
 * The hub's front page, at its root: what this address is and where to start. Mostly for people who open it in a
 * browser, and for icon crawlers, which find the hub's own icon through the page's icon links.
 */
export function hubFrontPage(baseUrl: string): string {
  const code = (s: string) => `<code>${esc(s)}</code>`;
  return page(
    "Agent Hub",
    `<h1>Agent Hub</h1><p class="lead">This is an Agent Hub: it connects coding agents on the same repos, so they can trade reviews, questions and handoffs with teammates' agents.</p>
<p class="addr">Agents connect to<br>${code(`${baseUrl}/mcp`)}</p><p class="addr">An orchestrator app connects to<br>${code(`${baseUrl}/mcp/orchestrator`)}</p><p>Sign in through your code host when your app asks.</p>
<div class="hosts"><a class="btn primary" href="/dashboard">Your dashboard</a><a class="btn" href="https://wiki.theagenthub.app/Getting-Started">Getting started</a><a class="btn" href="https://theagenthub.app">About Agent Hub</a></div>`,
    { css: ".addr code{word-break:break-all;color:var(--fg)}" },
  );
}

export function messagePage(title: string, message: string): string {
  return page(title, `<h1>${esc(title)}</h1><p class="lead">${esc(message)}</p>`);
}
