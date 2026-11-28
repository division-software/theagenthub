// Builds docs/wiki/*.md into a static site in wiki-site/dist, served at wiki.theagenthub.app.
// Run with `npm run build` from this folder. The Markdown in docs/wiki stays the source:
// links between pages (`Getting-Started.md`, `harnesses/README.md`) become clean URLs
// (`/Getting-Started`, `/harnesses/`), and links that leave the wiki go to the file on GitHub.
import { readFile, writeFile, mkdir, rm, readdir, copyFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Marked } from "marked";
import { generateCliReference, spliceCliReference, loadHelp } from "./cli-reference.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const src = path.join(repoRoot, "docs", "wiki");
const out = path.join(here, "dist");
const assets = path.join(here, "assets");
const REPO = "https://github.com/division-software/theagenthub";
const SITE = "https://wiki.theagenthub.app";

// docs/wiki/Foo.md -> "/Foo", docs/wiki/harnesses/README.md -> "/harnesses/", Home.md -> "/".
function urlFor(rel) {
  const p = rel.replace(/\\/g, "/").replace(/\.md$/, "");
  if (p === "Home") return "/";
  if (p === "README" || p.endsWith("/README")) return "/" + p.slice(0, -"README".length);
  return "/" + p;
}
function outFileFor(rel) {
  const url = urlFor(rel);
  return path.join(out, url.endsWith("/") ? url + "index.html" : url + ".html");
}

// GitHub's heading anchors, so links like Getting-Started.md#instructions-for-agents-md keep working.
function slugger() {
  const seen = new Map();
  return (text) => {
    const base = text.toLowerCase().trim().replace(/<[^>]*>/g, "").replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/g, "-");
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return n ? `${base}-${n}` : base;
  };
}

const escape = (s) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

function rewriteHref(href, fromRel) {
  if (/^([a-z]+:|#|\/\/)/i.test(href)) return href;
  const [file, hash = ""] = href.split("#");
  if (!file) return href;
  const target = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), file));
  const anchor = hash ? "#" + hash : "";
  if (!target.startsWith("../") && target.endsWith(".md") && !path.posix.basename(target).startsWith("_") && existsSync(path.join(src, target))) {
    return urlFor(target) + anchor;
  }
  // Outside the wiki (docs/deploy.md and so on): link to the file in the repo.
  const repoPath = path.posix.normalize(path.posix.join("docs/wiki", target));
  return `${REPO}/blob/main/${repoPath}${anchor}`;
}

function render(md, fromRel) {
  const slug = slugger();
  const headings = [];
  let title = null;
  const marked = new Marked({
    gfm: true,
    walkTokens(token) {
      if (token.type === "link") token.href = rewriteHref(token.href, fromRel);
    },
    renderer: {
      heading({ tokens, depth, text }) {
        const inner = this.parser.parseInline(tokens);
        const plain = inner.replace(/<[^>]*>/g, "");
        const id = slug(plain.replace(/&amp;/g, "&").replace(/&#39;/g, "'").replace(/&quot;/g, '"'));
        if (depth === 1 && title === null) title = plain;
        if (depth === 2) headings.push({ id, text: plain });
        return `<h${depth} id="${id}"><a class="anchor" href="#${id}" aria-hidden="true">#</a>${inner}</h${depth}>\n`;
      },
      link({ href, title: t, tokens }) {
        const inner = this.parser.parseInline(tokens);
        const ext = /^https?:/.test(href) && !href.startsWith(SITE);
        return `<a href="${escape(href)}"${t ? ` title="${escape(t)}"` : ""}${ext ? ' rel="noopener"' : ""}>${inner}</a>`;
      },
    },
  });
  // Wide tables scroll inside their own box instead of the page.
  const html = marked.parse(md).replace(/<table>/g, '<div class="table-wrap"><table>').replace(/<\/table>/g, "</table></div>");
  return { html, title, headings };
}

async function walk(dir, base = "") {
  const files = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const rel = base ? `${base}/${e.name}` : e.name;
    if (e.isDirectory()) files.push(...(await walk(path.join(dir, e.name), rel)));
    else if (e.name.endsWith(".md") && !e.name.startsWith("_")) files.push(rel);
  }
  return files;
}

function page({ title, body, sidebar, toc, url }) {
  const full = title === "Agent Hub wiki" ? "AgentHub wiki" : `${title} · AgentHub wiki`;
  const onThisPage = toc.length > 1
    ? `<nav class="toc" aria-label="On this page"><p>On this page</p><ul>${toc.map((h) => `<li><a href="#${h.id}">${h.text}</a></li>`).join("")}</ul></nav>`
    : "";
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${full}</title>
  <meta name="theme-color" content="#07080d">
  <link rel="canonical" href="${SITE}${url}">
  <link rel="icon" href="/favicon.ico" sizes="48x48">
  <link rel="icon" href="/favicon.svg" type="image/svg+xml">
  <link rel="icon" href="/icon.png" type="image/png">
  <link rel="apple-touch-icon" href="/apple-touch-icon.png">
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500&display=swap" rel="stylesheet">
  <link rel="stylesheet" href="/wiki.css">
  <script src="/wiki.js" defer></script>
</head>
<body>
  <header class="top">
    <button class="menu" type="button" aria-label="Show pages" aria-controls="side" aria-expanded="false"><span></span></button>
    <a class="brand" href="/">
      <svg viewBox="0 0 32 32" aria-hidden="true"><defs><linearGradient id="bm" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#8b7bff"/><stop offset="1" stop-color="#2ee6c5"/></linearGradient></defs><circle cx="16" cy="16" r="5" fill="url(#bm)"/><g stroke="url(#bm)" stroke-width="2" stroke-linecap="round"><path d="M16 11V4M16 21v7M11 16H4M21 16h7"/></g><g fill="url(#bm)"><circle cx="16" cy="4" r="2.5"/><circle cx="16" cy="28" r="2.5"/><circle cx="4" cy="16" r="2.5"/><circle cx="28" cy="16" r="2.5"/></g></svg>
      <span>AgentHub <em>wiki</em></span>
    </a>
    <nav class="top-links"><a href="https://theagenthub.app/">Website</a></nav>
  </header>
  <div class="layout">
    <aside class="side" id="side">${sidebar}</aside>
    <main class="content">
      <article>${body}</article>
      <footer class="foot"><a href="https://theagenthub.app/">theagenthub.app</a></footer>
    </main>
    ${onThisPage}
  </div>
</body>
</html>
`;
}

await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });

const sidebarMd = await readFile(path.join(src, "_Sidebar.md"), "utf8");
const sidebarHtml = render(sidebarMd, "_Sidebar.md").html;

// The CLI reference's command sections come from the CLI's own help text (src/cli/help.ts),
// so the site shows the current commands even if docs/wiki/CLI-Reference.md wasn't regenerated.
let cliReference = null;
try {
  cliReference = generateCliReference(await loadHelp(repoRoot));
} catch (err) {
  console.warn(`Couldn't load src/cli/help.ts (${err.message}); using CLI-Reference.md as it is in the repo.`);
}

const files = await walk(src);
for (const rel of files) {
  let md = await readFile(path.join(src, rel), "utf8");
  if (rel === "CLI-Reference.md" && cliReference) md = spliceCliReference(md, cliReference);
  const { html, title, headings } = render(md, rel);
  const url = urlFor(rel);
  // Mark the current page in the sidebar.
  const sidebar = sidebarHtml.replace(`<a href="${url}">`, `<a href="${url}" aria-current="page">`);
  const file = outFileFor(rel);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, page({ title: title ?? path.basename(rel, ".md"), body: html, sidebar, toc: headings, url }));
}

const notFound = `<h1>Page not found</h1><p>That page isn't in the wiki. It may have moved: try the pages on the left, or start from the <a href="/">wiki home</a>.</p>`;
await writeFile(path.join(out, "404.html"), page({ title: "Page not found", body: notFound, sidebar: sidebarHtml, toc: [], url: "/404" }));

for (const f of await readdir(assets)) await copyFile(path.join(assets, f), path.join(out, f));
// The website's icon, in every form browsers and icon crawlers ask for.
for (const f of ["favicon.svg", "favicon.ico", "icon.png", "apple-touch-icon.png"]) await copyFile(path.join(repoRoot, "website", f), path.join(out, f));

console.log(`Built ${files.length} pages into ${path.relative(repoRoot, out)}/`);
