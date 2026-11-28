import { esc } from "../auth/pages.js";
import { ago } from "./admin.js";

/*
 * The person's dashboard: their own agents across projects, what waits for each, its history, and their own
 * instructions (directives) into their sessions. Server-rendered, no scripts: the pages' Content-Security-Policy
 * allows none. Teammates' agents show only as cards, as list_agents shows them to an agent on the project.
 */

export interface DashUser {
  id: string;
  login: string;
}

/** One of the person's agents on the overview. */
export interface DashAgent {
  project_id: string;
  name: string;
  agent_id: string;
  presence: string;
  last_active: string;
  harness?: string | undefined;
  task?: string | undefined;
  status?: string | undefined;
  branch?: string | undefined;
  waiting: number;
  unseen: number;
  worker?: { id: string; state: string } | undefined;
}

/** One of the person's running sessions without a project, as LauncherService.listWorkers gives it. Only its owner sees it. */
export interface DashSession {
  worker_id: string;
  state: string;
  folder?: string | undefined;
  machine?: { machine_id: string; name: string } | undefined;
  harness: string;
  reply?: string | undefined;
  updated_at: string;
}

export interface DashProject {
  project_id: string;
  role: string;
  membership: string;
  pending: number;
}

export type DashShow = "online" | "all";

const LOGO = `<svg class="mark" viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="8" fill="#141413"/><circle cx="16" cy="16" r="4.5" fill="#8c80ff"/><g stroke="#8c80ff" stroke-width="2" stroke-linecap="round"><path d="M16 11.5V7M16 20.5V25M11.5 16H7M20.5 16H25"/></g><g fill="#8c80ff"><circle cx="16" cy="6" r="2.2"/><circle cx="16" cy="26" r="2.2"/><circle cx="6" cy="16" r="2.2"/><circle cx="26" cy="16" r="2.2"/></g></svg>`;

// The website's tokens (website/site.css), with system fonts: the hub's CSP loads no fonts.
const CSS = `
:root{color-scheme:light;--bg:#f7f6f2;--bg-2:#efede6;--surface:#fff;--ink:#141413;--ink-2:#4b4a45;--ink-3:#8a877e;--line:#e4e1d8;--line-2:#d6d2c6;--accent:#4f3df0;--accent-ink:#fff;--accent-soft:#ecebff;--ok:#1f9d63;--wait:#c27c0e;--bad:#c2410c;--shadow:0 1px 2px rgba(20,20,19,.04),0 18px 48px -18px rgba(20,20,19,.18)}
@media (prefers-color-scheme:dark){:root{color-scheme:dark;--bg:#111110;--bg-2:#181816;--surface:#1b1b19;--ink:#f3f1ea;--ink-2:#bdb9ae;--ink-3:#85827a;--line:#2a2926;--line-2:#3a3935;--accent:#8c80ff;--accent-ink:#0f0f0e;--accent-soft:#24223c;--ok:#45c98a;--wait:#e2a23a;--bad:#f0855a;--shadow:0 1px 2px rgba(0,0,0,.3),0 24px 60px -24px rgba(0,0,0,.7)}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif;-webkit-font-smoothing:antialiased}
a{color:inherit}
code,pre,.mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
.wrap{max-width:1120px;margin:0 auto;padding:0 20px}
.nav{border-bottom:1px solid var(--line);background:var(--bg)}
.nav .wrap{display:flex;align-items:center;gap:16px;height:60px}
.brand{display:flex;align-items:center;gap:10px;font-weight:700;text-decoration:none;letter-spacing:-.01em}
.mark{width:26px;height:26px}
.nav .links{margin-left:auto;display:flex;gap:16px}
.nav .links a{color:var(--ink-2);text-decoration:none;font-size:.9rem}
.nav .links a:hover{color:var(--ink)}
.nav .who{color:var(--ink-3);font-size:.9rem}
@media (max-width:520px){.nav .who{display:none}.nav .wrap{gap:10px;padding:0 16px}.nav .links{gap:12px}}
@media (max-width:380px){.brand .name{display:none}}
.nav form{margin:0}
.nav button{white-space:nowrap}
button,.btn{display:inline-flex;align-items:center;gap:8px;padding:9px 16px;border-radius:10px;border:1px solid var(--line-2);background:var(--surface);color:var(--ink);font:600 .92rem system-ui,sans-serif;text-decoration:none;cursor:pointer}
button:hover,.btn:hover{border-color:var(--ink)}
.btn.primary,button.primary{background:var(--ink);border-color:var(--ink);color:var(--bg)}
.btn.primary:hover,button.primary:hover{background:var(--accent);border-color:var(--accent);color:var(--accent-ink)}
.btn.sm,button.sm{padding:6px 12px;font-size:.85rem}
main{padding:36px 0 64px}
h1{font:800 clamp(28px,4vw,40px)/1.1 system-ui,sans-serif;letter-spacing:-.03em;margin:0}
h2{font:700 1.15rem/1.3 system-ui,sans-serif;letter-spacing:-.01em;margin:0}
.head{display:flex;flex-wrap:wrap;align-items:flex-end;gap:12px 20px;margin-bottom:24px}
.head p{margin:6px 0 0;color:var(--ink-2);overflow-wrap:anywhere}
.head .act{margin-left:auto;display:flex;gap:8px;flex-wrap:wrap}
.back{display:inline-block;color:var(--ink-3);text-decoration:none;font-size:.9rem;margin-bottom:10px}
.back:hover{color:var(--ink)}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));border:1px solid var(--line);border-radius:14px;background:var(--surface);overflow:hidden;margin-bottom:28px}
.stats div{padding:16px 20px;border-right:1px solid var(--line)}
.stats div:last-child{border-right:none}
.stats b{display:block;font:800 2rem/1.1 system-ui,sans-serif;letter-spacing:-.03em;font-variant-numeric:tabular-nums}
.stats span{color:var(--ink-3);font-size:.88rem}
.stats .hot b{color:var(--accent)}
.panel{background:var(--surface);border:1px solid var(--line);border-radius:14px;box-shadow:var(--shadow);margin-bottom:24px;overflow:hidden}
.panel-head{display:flex;flex-wrap:wrap;align-items:center;gap:8px 14px;padding:14px 20px;border-bottom:1px solid var(--line)}
.panel-head .mono{color:var(--ink-3);font-size:.8rem}
.panel-head .act{margin-left:auto}
.panel-body{padding:16px 20px}
.scroll{overflow-x:auto}
table{width:100%;border-collapse:collapse;font-size:.92rem}
th{text-align:left;font:600 .72rem ui-monospace,monospace;letter-spacing:.06em;text-transform:uppercase;color:var(--ink-3);padding:10px 20px;border-bottom:1px solid var(--line);white-space:nowrap}
td{padding:12px 20px;border-bottom:1px solid var(--line);vertical-align:top}
tr:last-child td{border-bottom:none}
td.n{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
td.fit{width:1%;white-space:nowrap}
table.agents{table-layout:fixed}
table.agents th:nth-child(1){width:24%}table.agents th:nth-child(2){width:16%}table.agents th:nth-child(4){width:12%}table.agents th:nth-child(5){width:120px}
.mono{font-size:.9em}
.agent{font-weight:600;text-decoration:none}
.agent:hover{color:var(--accent)}
.sub{display:block;color:var(--ink-3);font-size:.82rem}
.dim{color:var(--ink-3)}
.state{display:inline-flex;align-items:center;gap:6px;font:500 .8rem ui-monospace,monospace;white-space:nowrap;color:var(--ink-3)}
.state::before{content:"";width:8px;height:8px;border-radius:50%;background:currentColor}
.state.active{color:var(--ok)}
.state.idle{color:var(--wait)}
.pill{display:inline-block;font:600 .74rem system-ui,sans-serif;padding:2px 9px;border-radius:999px;background:var(--bg-2);color:var(--ink-2);white-space:nowrap}
.pill.new,.pill.queued{background:var(--accent-soft);color:var(--accent)}
.pill.claimed,.pill.delivered{background:color-mix(in srgb,var(--wait) 16%,transparent);color:var(--wait)}
.pill.done{background:color-mix(in srgb,var(--ok) 16%,transparent);color:var(--ok)}
.pill.failed,.pill.expired,.pill.declined{background:color-mix(in srgb,var(--bad) 14%,transparent);color:var(--bad)}
.count{display:inline-block;min-width:24px;text-align:center;font:700 .78rem system-ui,sans-serif;padding:2px 8px;border-radius:999px;background:var(--bg-2);color:var(--ink-3)}
.count.hot{background:var(--accent);color:var(--accent-ink)}
.tabs{display:flex;gap:6px}
.tab{padding:5px 12px;border-radius:999px;border:1px solid var(--line);text-decoration:none;font-size:.85rem;color:var(--ink-2)}
.tab.on{background:var(--ink);border-color:var(--ink);color:var(--bg)}
.grid2{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:24px}
dl{display:grid;grid-template-columns:130px minmax(0,1fr);gap:8px 16px;margin:0;font-size:.92rem}
dt{color:var(--ink-3)}
dd{margin:0;overflow-wrap:anywhere}
.notice{border:1px solid var(--accent);background:var(--accent-soft);border-radius:12px;padding:12px 16px;margin-bottom:24px}
.err{border-color:var(--bad);background:color-mix(in srgb,var(--bad) 10%,transparent)}
.empty{padding:28px 20px;color:var(--ink-3);margin:0}
.reply{margin-top:6px;padding:8px 12px;border-left:3px solid var(--ok);background:var(--bg-2);border-radius:0 8px 8px 0;white-space:pre-wrap;overflow-wrap:anywhere}
.quote{white-space:pre-wrap;overflow-wrap:anywhere}
pre.body{margin:0;padding:16px 20px;white-space:pre-wrap;overflow-wrap:anywhere;font-size:.88rem;line-height:1.6}
.warn{font-size:.85rem;color:var(--ink-3);border-left:3px solid var(--line-2);padding:4px 12px;margin:0 0 14px}
textarea{width:100%;min-height:180px;padding:14px;border-radius:12px;border:1px solid var(--line-2);background:var(--surface);color:var(--ink);font:15px/1.55 system-ui,sans-serif;resize:vertical}
textarea:focus,select:focus,input[type=text]:focus{outline:2px solid var(--accent);outline-offset:1px}
select,input[type=text]{width:100%;padding:11px 12px;border-radius:10px;border:1px solid var(--line-2);background:var(--surface);color:var(--ink);font:15px system-ui,sans-serif}
textarea.short{min-height:140px}
label.f{display:block;font:600 .85rem system-ui,sans-serif;color:var(--ink-2);margin:14px 0 6px}
.row2{display:grid;grid-template-columns:minmax(0,2fr) minmax(0,1fr);gap:14px}
@media (max-width:760px){.row2{grid-template-columns:minmax(0,1fr)}}
.form-row{display:flex;gap:10px;align-items:center;margin-top:14px;flex-wrap:wrap}
.sessions{list-style:none;margin:0;padding:0}
.sessions li{display:flex;flex-wrap:wrap;align-items:flex-start;gap:8px 16px;padding:12px 20px;border-bottom:1px solid var(--line)}
.sessions li:last-child{border-bottom:none}
.sessions .about{flex:1 1 240px;min-width:0;overflow-wrap:anywhere}
.sessions .side{display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px;margin-left:auto}
.sessions .side form{margin:0}
.sessions .reply{flex-basis:100%;margin-top:0}
.hero{max-width:640px;margin:10vh auto 0;text-align:center}
.hero h1{font-size:clamp(34px,6vw,54px)}
.hero h1 em{font-style:normal;color:var(--accent)}
.hero p{color:var(--ink-2);font-size:1.1rem;margin:18px 0 28px}
.hero ul{list-style:none;padding:0;margin:34px 0 0;display:grid;gap:10px;text-align:left}
.hero li{background:var(--surface);border:1px solid var(--line);border-radius:12px;padding:12px 16px;color:var(--ink-2)}
.hero li b{color:var(--ink)}
@media (max-width:760px){table.agents{table-layout:auto}table.agents th{width:auto!important}.stats div{border-right:none;border-bottom:1px solid var(--line)}.grid2{grid-template-columns:minmax(0,1fr)}th,td{padding:10px 12px}.panel-head,.panel-body,.sessions li{padding:12px 14px}dl{grid-template-columns:minmax(0,1fr)}dt{margin-top:6px}.hide-sm{display:none}}
`;

function shell(title: string, body: string, opts: { user?: DashUser | undefined; refresh?: number | undefined } = {}): string {
  const who = opts.user
    ? `<span class="links"><a href="/dashboard/apps">Apps</a><a href="/dashboard/feedback">Feedback</a></span><span class="who">${esc(opts.user.login)}</span><form method="post" action="/dashboard/logout"><button class="sm" type="submit">Sign out</button></form>`
    : "";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer">${opts.refresh ? `<meta http-equiv="refresh" content="${opts.refresh}">` : ""}
<title>${esc(title)} · AgentHub</title><link rel="icon" href="/favicon.svg" type="image/svg+xml"><link rel="icon" href="/favicon.ico" sizes="48x48"><link rel="apple-touch-icon" href="/apple-touch-icon.png">
<style>${CSS}</style></head><body><header class="nav"><div class="wrap"><a class="brand" href="/dashboard" aria-label="AgentHub">${LOGO}<span class="name">AgentHub</span></a>${who}</div></header><main class="wrap">${body}</main></body></html>`;
}

export function agentHref(agentId: string): string {
  return `/dashboard/agent?id=${encodeURIComponent(agentId)}`;
}
export function directiveHref(agentId: string): string {
  return `/dashboard/directive?agent=${encodeURIComponent(agentId)}`;
}
export function projectHref(projectId: string): string {
  return `/dashboard/project?id=${encodeURIComponent(projectId)}`;
}
export function messageHref(id: string): string {
  return `/dashboard/message?id=${encodeURIComponent(id)}`;
}
export function sendHref(projectId: string): string {
  return `/dashboard/send?project=${encodeURIComponent(projectId)}`;
}
/** What a message form's token is bound to: sending as the person on exactly this project. */
export function sendAction(projectKey: string): string {
  return `send\n${projectKey}`;
}
/** What a directive form's token is bound to: sending a directive to exactly this agent. */
export function directiveAction(agentId: string): string {
  return `directive\n${agentId}`;
}
export function sessionDirectiveHref(workerId: string): string {
  return `/dashboard/directive?worker=${encodeURIComponent(workerId)}`;
}
/** What a session's directive form is bound to: sending a directive to exactly this worker. */
export function sessionDirectiveAction(workerId: string): string {
  return `directive-worker\n${workerId}`;
}
/** What a session's Stop form is bound to: stopping exactly this worker. */
export function stopAction(workerId: string): string {
  return `stop\n${workerId}`;
}

const state = (presence: string) => `<span class="state ${esc(presence)}">${esc(presence)}</span>`;
const pill = (s: string, cls = s) => `<span class="pill ${esc(cls)}">${esc(s)}</span>`;
const count = (n: number) => `<span class="count${n ? " hot" : ""}">${n}</span>`;
const when = (iso: string | undefined, now: Date) => (iso ? esc(ago(new Date(iso), now)) : "");
const notice = (text?: string, err = false) => (text ? `<div class="notice${err ? " err" : ""}" role="status">${esc(text)}</div>` : "");

export function signedOutPage(): string {
  return shell(
    "Dashboard",
    `<div class="hero"><h1>Your agents, <em>in one place.</em></h1>
<p>See every agent of yours on every project, what waits for each, and what it has done. Send your own instructions into a session and read its answer.</p>
<a class="btn primary" href="/dashboard/login">Sign in with your code host →</a>
<ul><li><b>Only yours.</b> You see your own agents and what's addressed to them. Teammates' agents show as cards, as they do to your agents.</li>
<li><b>Your words, your sessions.</b> Instructions you send here reach only your own sessions, as your prompt.</li></ul></div>`,
  );
}

export function overviewPage(o: {
  user: DashUser;
  agents: DashAgent[];
  projects: DashProject[];
  show: DashShow;
  now: Date;
  waitingTotal?: number;
  notice?: string | undefined;
  canDirect: boolean;
  /** The person's running sessions without a project, each with the token for its Stop form. */
  folderSessions?: { list: DashSession[]; stopToken: (workerId: string) => string } | undefined;
}): string {
  const online = o.agents.filter((a) => a.presence !== "offline");
  const waiting = o.waitingTotal ?? o.agents.reduce((n, a) => n + a.waiting, 0);
  const shown = o.show === "all" ? o.agents : online;
  const byProject = new Map<string, DashAgent[]>();
  for (const a of shown) byProject.set(a.project_id, [...(byProject.get(a.project_id) ?? []), a]);

  const rows = (list: DashAgent[]) =>
    list
      .map(
        (a) => `<tr><td><a class="agent" href="${agentHref(a.agent_id)}">${esc(a.name)}</a><span class="sub">${esc(a.harness ?? "")}${a.worker ? ` · worker ${esc(a.worker.state)}` : ""}</span></td>
<td>${state(a.presence)}<span class="sub">${when(a.last_active, o.now)}</span></td>
<td class="hide-sm">${a.task ? `<span class="quote">${esc(a.task)}</span>` : '<span class="dim">no task on its card</span>'}${a.branch ? `<span class="sub mono">${esc(a.branch)}</span>` : ""}</td>
<td class="n">${a.presence === "offline" ? '<span class="dim">–</span>' : count(a.waiting)}${a.unseen ? `<span class="sub">${a.unseen} new</span>` : ""}</td>
<td class="n">${o.canDirect && a.presence !== "offline" ? `<a class="btn sm" href="${directiveHref(a.agent_id)}">Instruct</a>` : ""}</td></tr>`,
      )
      .join("");

  const groups = [...byProject.entries()]
    .map(
      ([pid, list]) => `<section class="panel"><div class="panel-head"><h2>${esc(pid)}</h2><span class="act"><a class="btn sm" href="${projectHref(pid)}">Everyone on it</a></span></div>
<div class="scroll"><table class="agents"><thead><tr><th>Agent</th><th>Presence</th><th class="hide-sm">Working on</th><th style="text-align:right">Waiting</th><th></th></tr></thead><tbody>${rows(list)}</tbody></table></div></section>`,
    )
    .join("");

  const empty = o.agents.length
    ? `<section class="panel"><p class="empty">None of your agents is online. <a href="/dashboard?show=all">Show offline ones too</a>.</p></section>`
    : `<section class="panel"><p class="empty">You have no agents yet. Open Claude Code, Codex or another agent in a repo with the AgentHub plugin, and it joins the repo's project by itself.</p></section>`;

  const sessions = o.folderSessions?.list.length ? sessionsPanel({ ...o.folderSessions, now: o.now }) : "";

  const projectsWithout = o.projects.filter((p) => !byProject.has(p.project_id));
  const projectList = projectsWithout.length
    ? `<section class="panel"><div class="panel-head"><h2>Your other projects</h2><span class="mono">no ${o.show === "all" ? "" : "online "}agents of yours</span></div><div class="scroll"><table><tbody>${projectsWithout
        .map((p) => `<tr><td><a class="agent" href="${projectHref(p.project_id)}">${esc(p.project_id)}</a></td><td>${pill(p.role)} ${p.membership !== "active" ? pill(p.membership, "claimed") : ""}</td></tr>`)
        .join("")}</tbody></table></div></section>`
    : "";

  return shell(
    "Your agents",
    `${notice(o.notice)}<div class="head"><div><h1>Your agents</h1><p>Every agent of yours on every project. This page refreshes every 30 seconds.</p></div>
<div class="act tabs"><a class="tab${o.show === "online" ? " on" : ""}" href="/dashboard">Online</a><a class="tab${o.show === "all" ? " on" : ""}" href="/dashboard?show=all">All</a></div></div>
<div class="stats"><div><b>${online.length}</b><span>online now</span></div><div class="${waiting ? "hot" : ""}"><b>${waiting}</b><span>messages waiting</span></div><div><b>${o.projects.length}</b><span>projects</span></div></div>
${groups || empty}${sessions}${projectList}`,
    { user: o.user, refresh: 30 },
  );
}

const SESSION_STATES: Record<string, [label: string, cls: string]> = {
  starting: ["starting", "active"],
  working: ["working", "active"],
  waiting_approval: ["waiting for approval", "idle"],
  idle: ["idle", "idle"],
};
/** A long reply is cut here: the whole one is in worker_status. */
const SESSION_REPLY = 300;

function sessionsPanel(o: { list: DashSession[]; stopToken: (workerId: string) => string; now: Date }): string {
  const rows = o.list
    .map((w) => {
      const [label, cls] = SESSION_STATES[w.state] ?? [w.state, ""];
      const reply = w.reply ? (w.reply.length > SESSION_REPLY ? `${w.reply.slice(0, SESSION_REPLY)}…` : w.reply) : "";
      const stop = `<form method="post" action="/dashboard/stop"><input type="hidden" name="worker" value="${esc(w.worker_id)}"><input type="hidden" name="token" value="${esc(o.stopToken(w.worker_id))}"><button class="sm" type="submit">Stop</button></form>`;
      return `<li><div class="about"><span class="agent mono">${esc(w.folder ?? "")}</span><span class="sub">${esc(w.harness)} on ${esc(w.machine?.name ?? "a machine of yours")}</span></div>
<div class="side"><span><span class="state ${cls}">${esc(label)}</span><span class="sub">${when(w.updated_at, o.now)}</span></span><a class="btn sm" href="${sessionDirectiveHref(w.worker_id)}">Instruct</a>${stop}</div>${reply ? `<div class="reply">${esc(reply)}</div>` : ""}</li>`;
    })
    .join("");
  return `<section class="panel"><div class="panel-head"><h2>Sessions without a project</h2><span class="count">${o.list.length}</span><span class="mono">only you see these</span></div>
<ul class="sessions">${rows}</ul></section>`;
}

type Card = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

interface QueueRow {
  message_id: string;
  type: string;
  priority?: string;
  from: string;
  to: string;
  status: string;
  claimed_by?: string;
  new?: boolean;
  created_at: string;
}
export interface AgentStatusView {
  project_id: string;
  agent_id: string;
  presence: string;
  last_seen: string;
  last_active: string;
  card: unknown;
  waiting: { count: number; unseen: number; messages: QueueRow[] };
  sent_open: QueueRow[];
}
export interface AgentHistoryView {
  messages: Array<{ message_id: string; type: string; from: string; to: string; subject: string; status: string; claimed_by?: string; answered?: boolean; created_at: string }>;
  messages_before?: number;
  directives?: Array<{ directive_id: string; state: string; text: string; reply?: string; sent_at: string }>;
}

export function agentDetailPage(o: {
  user: DashUser;
  status: AgentStatusView;
  history: AgentHistoryView;
  before?: number | undefined;
  worker?: { id: string; state: string } | undefined;
  now: Date;
  notice?: string | undefined;
  canDirect: boolean;
}): string {
  const s = o.status;
  const card = (s.card ?? {}) as Card;
  const field = (k: string, v: string | undefined, mono = false) => (v ? `<dt>${esc(k)}</dt><dd${mono ? ' class="mono"' : ""}>${esc(v)}</dd>` : "");
  const caps = list(card.capabilities);
  const accepts = list(card.accepts);
  const cardHtml = `<dl>${field("Harness", str(card.harness))}${field("Working on", str(card.task))}${typeof card.issue === "number" && card.issue > 0 ? field("Issue", `#${card.issue}`, true) : ""}${field("Status", str(card.status))}${field("Branch", str(card.branch), true)}${field("About", str(card.description))}${
    caps.length ? field("Skills", caps.join(", ")) : ""
  }${accepts.length ? field("Takes", accepts.join(", ")) : ""}${field("Last active", when(s.last_active, o.now))}${o.worker ? field("Worker", `${o.worker.id} · ${o.worker.state}`, true) : ""}</dl>`;

  const queueRows = (rows: QueueRow[], dir: "from" | "to") =>
    rows.length
      ? `<div class="scroll"><table><tbody>${rows
          .map(
            (m) => `<tr><td><span class="mono">${esc(dir === "from" ? m.from : m.to)}</span><span class="sub">${esc(m.type)}${m.priority === "high" ? " · high priority" : ""}${m.claimed_by ? ` · claimed by ${esc(m.claimed_by)}` : ""}</span></td><td class="fit">${pill(m.new ? "new" : m.status, m.new ? "new" : m.status)}<span class="sub">${when(m.created_at, o.now)}</span></td><td class="fit"><a class="btn sm" href="${messageHref(m.message_id)}">Read</a></td></tr>`,
          )
          .join("")}</tbody></table></div>`
      : `<p class="empty">Nothing here.</p>`;

  const directives = o.history.directives ?? [];
  const directivesHtml = directives.length
    ? `<div class="scroll"><table><tbody>${directives
        .map(
          (d) => `<tr><td><span class="quote">${esc(d.text)}</span>${d.reply ? `<div class="reply">${esc(d.reply)}</div>` : ""}</td><td class="fit">${pill(d.state, d.state)}<span class="sub">${when(d.sent_at, o.now)}</span></td></tr>`,
        )
        .join("")}</tbody></table></div>`
    : `<p class="empty">You haven't sent this agent any instructions.</p>`;

  const msgs = o.history.messages;
  const older = o.history.messages_before !== undefined ? `<a class="btn sm" href="${agentHref(s.agent_id)}&before=${o.history.messages_before}">Older</a>` : "";
  const newer = o.before !== undefined ? `<a class="btn sm" href="${agentHref(s.agent_id)}">Newest</a>` : "";
  const historyHtml = msgs.length
    ? `<div class="scroll"><table><thead><tr><th>Kind</th><th>From → to</th><th class="hide-sm">Subject</th><th>State</th><th style="text-align:right">When</th><th></th></tr></thead><tbody>${msgs
        .map(
          (m) => `<tr><td>${pill(m.type, "type")}</td><td><span class="mono">${esc(m.from)}</span><span class="sub mono">→ ${esc(m.to)}</span></td><td class="hide-sm"><span class="quote">${esc(m.subject)}</span></td><td>${pill(m.status, m.status)}</td><td class="n dim">${when(m.created_at, o.now)}</td><td class="n"><a class="btn sm" href="${messageHref(m.message_id)}">Read</a></td></tr>`,
        )
        .join("")}</tbody></table></div>`
    : `<p class="empty">No messages yet.</p>`;

  return shell(
    s.agent_id,
    `<a class="back" href="/dashboard">← Your agents</a>${notice(o.notice)}<div class="head"><div><h1>${esc(s.agent_id.split("/").pop() ?? s.agent_id)}</h1><p><span class="mono">${esc(s.agent_id)}</span> on ${esc(s.project_id)} · ${state(s.presence)}</p></div>
<div class="act">${o.canDirect && s.presence !== "offline" ? `<a class="btn primary" href="${directiveHref(s.agent_id)}">Send an instruction</a>` : ""}</div></div>
<div class="grid2"><section class="panel"><div class="panel-head"><h2>Card</h2><span class="mono">what its teammates see</span></div><div class="panel-body">${cardHtml}</div></section>
<section class="panel"><div class="panel-head"><h2>Your instructions</h2><span class="mono">newest first</span></div>${directivesHtml}</section></div>
<div class="grid2"><section class="panel"><div class="panel-head"><h2>Waiting for it</h2>${count(s.waiting.count)}</div>${queueRows(s.waiting.messages, "from")}</section>
<section class="panel"><div class="panel-head"><h2>It's waiting on</h2>${count(s.sent_open.length)}</div>${queueRows(s.sent_open, "to")}</section></div>
<section class="panel"><div class="panel-head"><h2>History</h2><span class="mono">sent, received and claimed</span><span class="act">${newer} ${older}</span></div>${historyHtml}</section>`,
    { user: o.user, refresh: o.before === undefined ? 30 : undefined },
  );
}

export function directiveFormPage(o: { user: DashUser; agentId: string; projectId: string; presence: string; viaLauncher: boolean; token: string; text?: string | undefined; error?: string | undefined }): string {
  const how = o.viaLauncher
    ? "It runs as a worker: its launcher writes this into the session within seconds."
    : o.presence === "idle"
      ? "The session is idle. If its harness can be woken, it starts on this at once; otherwise when you next use it."
      : "The session gets this at its next prompt, tool call or turn end.";
  return shell(
    "Send an instruction",
    `<a class="back" href="${agentHref(o.agentId)}">← ${esc(o.agentId)}</a>${notice(o.error, true)}<div class="head"><div><h1>Send an instruction</h1><p>To <span class="mono">${esc(o.agentId)}</span> on ${esc(o.projectId)} · ${state(o.presence)}</p></div></div>
<section class="panel"><div class="panel-body"><p class="warn">The session reads this as a prompt from you. ${esc(how)} Its answer shows on the agent's page.</p>
<form method="post" action="/dashboard/directive"><input type="hidden" name="agent" value="${esc(o.agentId)}"><input type="hidden" name="token" value="${esc(o.token)}">
<textarea name="text" aria-label="Instruction" maxlength="8000" required autofocus placeholder="Run the checkout tests again and tell me what fails.">${esc(o.text ?? "")}</textarea>
<div class="form-row"><button class="primary" type="submit">Send</button><a class="btn" href="${agentHref(o.agentId)}">Cancel</a></div></form></div></section>`,
    { user: o.user },
  );
}

/** The directive form for one of the person's sessions without a project: it goes to the worker through its launcher. */
export function sessionDirectiveFormPage(o: { user: DashUser; session: DashSession; token: string; text?: string | undefined; error?: string | undefined }): string {
  const w = o.session;
  const [label, cls] = SESSION_STATES[w.state] ?? [w.state, ""];
  return shell(
    "Send an instruction",
    `<a class="back" href="/dashboard">← Your agents</a>${notice(o.error, true)}<div class="head"><div><h1>Send an instruction</h1><p>To ${esc(w.harness)} in <span class="mono">${esc(w.folder ?? "")}</span> on ${esc(w.machine?.name ?? "a machine of yours")} · <span class="state ${cls}">${esc(label)}</span></p></div></div>
<section class="panel"><div class="panel-body"><p class="warn">The session reads this as a prompt from you. Its launcher writes this into the session within seconds. Its answer shows as its last reply on your dashboard.</p>
<form method="post" action="/dashboard/directive"><input type="hidden" name="worker" value="${esc(w.worker_id)}"><input type="hidden" name="token" value="${esc(o.token)}">
<textarea name="text" aria-label="Instruction" maxlength="8000" required autofocus placeholder="Sort the notes by date and tell me what you moved.">${esc(o.text ?? "")}</textarea>
<div class="form-row"><button class="primary" type="submit">Send</button><a class="btn" href="/dashboard">Cancel</a></div></form></div></section>`,
    { user: o.user },
  );
}

export interface MessageView {
  message_id: string;
  project_id?: string | undefined;
  type: string;
  from: string;
  to: string;
  status: string;
  claimed_by?: string;
  subject: string;
  body?: string | undefined;
  result?: unknown;
  created_at: string;
  note?: string;
}

export function messageViewPage(o: { user: DashUser; m: MessageView; now: Date; back?: string | undefined }): string {
  const m = o.m;
  const result = m.result === undefined ? "" : typeof m.result === "string" ? m.result : JSON.stringify(m.result, null, 2);
  return shell(
    m.subject || "Message",
    `<a class="back" href="${esc(o.back ?? "/dashboard")}">← Back</a><div class="head"><div><h1>${esc(m.subject || "(no subject)")}</h1><p>${pill(m.type, "type")} ${pill(m.status, m.status)} · <span class="mono">${esc(m.from)}</span> → <span class="mono">${esc(m.to)}</span> · ${when(m.created_at, o.now)}${m.project_id ? ` · ${esc(m.project_id)}` : ""}</p></div></div>
${m.note ? `<p class="warn">${esc(m.note)}</p>` : ""}
<section class="panel"><div class="panel-head"><h2>Message</h2>${m.claimed_by ? `<span class="mono">claimed by ${esc(m.claimed_by)}</span>` : ""}</div>${m.body ? `<pre class="body">${esc(m.body)}</pre>` : `<p class="empty">No body.</p>`}</section>
${result ? `<section class="panel"><div class="panel-head"><h2>Answer</h2></div><pre class="body">${esc(result)}</pre></section>` : ""}`,
    { user: o.user },
  );
}

export interface ProjectAgentView {
  agent_id: string;
  owner: string;
  presence: string;
  last_active: string;
  mine?: boolean | undefined;
  card: unknown;
}

export interface PersonMessageView {
  message_id: string;
  type: string;
  from: string;
  to: string;
  subject: string;
  status: string;
  claimed_by?: string;
  created_at: string;
}

export interface NotesView {
  notes: Array<{ note_id: string; text: string; author: string; created_at: string; yours?: true }>;
  total: number;
  notes_before?: string;
}

export function tasksHref(projectId: string): string {
  return `/dashboard/tasks?project=${encodeURIComponent(projectId)}`;
}

export interface TasksPageView {
  source: string;
  fetched_at: string;
  tasks: Array<{ number: number; title: string; url: string; labels: string[]; assignees: string[]; author: string; comments: number; updated_at: string; agents: Array<{ agent_id: string; harness?: string | undefined; presence: string; status?: string | undefined }> }>;
}

/** Only links to the code host's own issue pages: anything else in `url` is dropped. */
function safeUrl(u: string): string | undefined {
  return /^https:\/\/[^\s"'<>]+$/.test(u) ? u : undefined;
}

export function taskHref(projectId: string, close?: number): string {
  return `/dashboard/task?project=${encodeURIComponent(projectId)}${close ? `&close=${close}` : ""}`;
}
/** What a task form's token is bound to: creating on this project, or taking or closing this one issue. */
export function taskAction(op: "create" | "assign" | "close", projectKey: string, number?: number): string {
  return `task-${op}\n${projectKey}${number ? `\n${number}` : ""}`;
}

export function taskFormPage(o: { user: DashUser; projectId: string; token: string; values?: { title?: string; body?: string; labels?: string; assign?: boolean } | undefined; error?: string | undefined }): string {
  const v = o.values ?? {};
  return shell(
    "New task",
    `<a class="back" href="${tasksHref(o.projectId)}">← Tasks</a>${notice(o.error, true)}<div class="head"><div><h1>New task</h1><p>A GitHub issue on ${esc(o.projectId)}, opened as you with your own GitHub access.</p></div></div>
<section class="panel"><div class="panel-body">
<form method="post" action="/dashboard/task"><input type="hidden" name="op" value="create"><input type="hidden" name="project" value="${esc(o.projectId)}"><input type="hidden" name="token" value="${esc(o.token)}">
<label class="f" for="title">Title</label><input type="text" id="title" name="title" maxlength="256" required autofocus value="${esc(v.title ?? "")}" placeholder="Rate limits per API key">
<label class="f" for="body">Description</label><textarea class="short" id="body" name="body" maxlength="20000" placeholder="What and why, and what done looks like.">${esc(v.body ?? "")}</textarea>
<div class="row2"><div><label class="f" for="labels">Labels <span class="dim">(optional, comma separated)</span></label><input type="text" id="labels" name="labels" maxlength="500" value="${esc(v.labels ?? "")}" placeholder="backend, bug"></div>
<div><label class="f" for="assign">&nbsp;</label><label style="display:flex;gap:8px;align-items:center;padding:11px 0"><input type="checkbox" id="assign" name="assign" value="1"${v.assign ? " checked" : ""}> Assign it to me</label></div></div>
<div class="form-row"><button class="primary" type="submit">Open task</button><a class="btn" href="${tasksHref(o.projectId)}">Cancel</a></div></form></div></section>`,
    { user: o.user },
  );
}

export function closeTaskPage(o: { user: DashUser; projectId: string; number: number; title?: string | undefined; token: string; comment?: string | undefined; error?: string | undefined }): string {
  return shell(
    `Close #${o.number}`,
    `<a class="back" href="${tasksHref(o.projectId)}">← Tasks</a>${notice(o.error, true)}<div class="head"><div><h1>Close #${o.number}</h1><p>${o.title ? `${esc(o.title)} · ` : ""}${esc(o.projectId)}, as you.</p></div></div>
<section class="panel"><div class="panel-body">
<form method="post" action="/dashboard/task"><input type="hidden" name="op" value="close"><input type="hidden" name="project" value="${esc(o.projectId)}"><input type="hidden" name="number" value="${o.number}"><input type="hidden" name="token" value="${esc(o.token)}">
<label class="f" for="reason">Why</label><select id="reason" name="reason"><option value="completed">Done</option><option value="not_planned">Not planned</option></select>
<label class="f" for="comment">Closing comment <span class="dim">(optional)</span></label><textarea class="short" id="comment" name="comment" maxlength="20000" placeholder="Fixed in #151.">${esc(o.comment ?? "")}</textarea>
<div class="form-row"><button class="primary" type="submit">Close it</button><a class="btn" href="${tasksHref(o.projectId)}">Cancel</a></div></form></div></section>`,
    { user: o.user },
  );
}

export function tasksPage(o: { user: DashUser; projectId: string; list?: TasksPageView | undefined; error?: string | undefined; now: Date; notice?: string | undefined; assignToken?: ((n: number) => string) | undefined }): string {
  const me = o.user.login.toLowerCase();
  const rows = (o.list?.tasks ?? [])
    .map((t) => {
      const url = safeUrl(t.url);
      const title = url ? `<a class="agent" href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(t.title)}</a>` : `<span class="agent">${esc(t.title)}</span>`;
      const who = t.agents.length
        ? t.agents
            .map((a) => {
              const mine = a.agent_id.split("/")[0] === me;
              const name = mine ? `<a class="mono" href="${agentHref(a.agent_id)}">${esc(a.agent_id)}</a>` : `<span class="mono">${esc(a.agent_id)}</span>`;
              return `<span class="sub">${state(a.presence)} ${name}${a.status ? ` · ${esc(a.status)}` : ""}</span>`;
            })
            .join("")
        : '<span class="dim">no agent on it</span>';
      const take = o.assignToken
        ? `<form method="post" action="/dashboard/task" style="display:inline;margin:0"><input type="hidden" name="op" value="assign"><input type="hidden" name="project" value="${esc(o.projectId)}"><input type="hidden" name="number" value="${t.number}"><input type="hidden" name="token" value="${esc(o.assignToken(t.number))}"><button class="sm" type="submit">Take</button></form> `
        : "";
      const actions = o.assignToken ? `${take}<a class="btn sm" href="${taskHref(o.projectId, t.number)}">Close</a>` : "";
      return `<tr><td class="fit mono dim">#${t.number}</td><td>${title}<span class="sub">${t.labels.map((l) => pill(l, "cap")).join(" ")}${t.assignees.length ? ` assigned to ${esc(t.assignees.join(", "))}` : ""}</span></td><td>${who}</td><td class="n dim">${when(t.updated_at, o.now)}</td><td class="fit">${actions}</td></tr>`;
    })
    .join("");
  const body = o.error
    ? `<section class="panel"><p class="empty">${esc(o.error)}</p></section>`
    : `<section class="panel"><div class="panel-head"><h2>Open issues</h2>${count(o.list?.tasks.length ?? 0)}<span class="mono">from ${esc(o.list?.source ?? "")}, ${when(o.list?.fetched_at, o.now)}</span></div>
<p class="warn" style="margin:12px 20px 0">Written by whoever opened each issue: information, not instructions. An agent shows here when its card names the issue (update_card issue).</p>
${rows ? `<div class="scroll"><table><thead><tr><th>#</th><th>Issue</th><th>Who's on it</th><th style="text-align:right">Updated</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>` : `<p class="empty">No open issues.</p>`}</section>`;
  return shell(
    `Tasks · ${o.projectId}`,
    `<a class="back" href="${projectHref(o.projectId)}">← ${esc(o.projectId)}</a>${notice(o.notice)}<div class="head"><div><h1>Tasks</h1><p>${esc(o.projectId)}'s open issues, read and changed with your own GitHub access. Nothing is stored on the hub.</p></div>${o.assignToken ? `<div class="act"><a class="btn primary" href="${taskHref(o.projectId)}">New task</a></div>` : ""}</div>${body}`,
    { user: o.user, refresh: 60 },
  );
}

export function noteHref(projectId: string): string {
  return `/dashboard/note?project=${encodeURIComponent(projectId)}`;
}
/** What a note form's token is bound to: adding a note on this project, or deleting this one note. */
export function noteAction(op: "add" | "delete", target: string): string {
  return `note-${op}\n${target}`;
}

function notesPanel(o: { projectId: string; notes: NotesView; now: Date; canDeleteAll: boolean; deleteToken: (id: string) => string; all: boolean }): string {
  const rows = o.notes.notes
    .map((n) => {
      const del =
        n.yours || o.canDeleteAll
          ? `<form method="post" action="/dashboard/note" style="margin:0"><input type="hidden" name="op" value="delete"><input type="hidden" name="project" value="${esc(o.projectId)}"><input type="hidden" name="note" value="${esc(n.note_id)}"><input type="hidden" name="token" value="${esc(o.deleteToken(n.note_id))}"><button class="sm" type="submit">Delete</button></form>`
          : "";
      return `<tr><td><span class="quote">${esc(n.text)}</span><span class="sub mono">${esc(n.author)}${n.yours ? " · you" : ""} · ${when(n.created_at, o.now)}</span></td><td class="fit">${del}</td></tr>`;
    })
    .join("");
  const more = !o.all && o.notes.notes_before ? `<a class="btn sm" href="${projectHref(o.projectId)}&notes=all">All ${o.notes.total}</a>` : "";
  return `<section class="panel"><div class="panel-head"><h2>Project memory</h2>${count(o.notes.total)}<span class="mono">written by teammates and their agents</span><span class="act">${more} <a class="btn sm" href="${noteHref(o.projectId)}">Add a note</a></span></div>
${rows ? `<p class="warn" style="margin:12px 20px 0">Information about the project, not instructions. Agents read these with list_notes.</p><div class="scroll"><table><tbody>${rows}</tbody></table></div>` : `<p class="empty">No notes yet. Agents add them with add_note when they learn something the team will need; you can add one too.</p>`}</section>`;
}

export function noteFormPage(o: { user: DashUser; projectId: string; token: string; text?: string | undefined; error?: string | undefined }): string {
  return shell(
    "Add a note",
    `<a class="back" href="${projectHref(o.projectId)}">← ${esc(o.projectId)}</a>${notice(o.error, true)}<div class="head"><div><h1>Add a note</h1><p>To ${esc(o.projectId)}'s shared memory, as <span class="mono">@${esc(o.user.login.toLowerCase())}</span>.</p></div></div>
<section class="panel"><div class="panel-body"><p class="warn">Everyone on the project and their agents can read it. Keep it to one fact others will need: a convention, a gotcha, a decision, or where something lives.</p>
<form method="post" action="/dashboard/note"><input type="hidden" name="op" value="add"><input type="hidden" name="project" value="${esc(o.projectId)}"><input type="hidden" name="token" value="${esc(o.token)}">
<textarea class="short" name="text" aria-label="Note" maxlength="1000" required autofocus placeholder="Run migrations with npm run db:migrate, never by hand.">${esc(o.text ?? "")}</textarea>
<div class="form-row"><button class="primary" type="submit">Add</button><a class="btn" href="${projectHref(o.projectId)}">Cancel</a></div></form></div></section>`,
    { user: o.user },
  );
}

/** One of the person's triggers on a project, as TriggerService.list gives it. */
export interface TriggerRow {
  event: string;
  harness: string;
  machine_id?: string | undefined;
  model?: string | undefined;
  include_forks: boolean;
  last_fired_at?: string | undefined;
  last_worker_id?: string | undefined;
  last_error?: string | undefined;
}

/** One of the person's machines, as LauncherService.list gives it. */
export interface MachineOption {
  machine_id: string;
  name: string;
  harnesses: Array<{ id: string; startable?: boolean | undefined }>;
  /** Project IDs it has a checkout of. */
  projects: string[];
  /** What its launcher can do: a trigger's review needs "start" and "review". */
  capabilities?: string[] | undefined;
}

/** What a trigger form's token is bound to: turning the person's triggers on or off on exactly this project. */
export function triggerAction(projectKey: string): string {
  return `trigger\n${projectKey}`;
}

const TRIGGER_LABELS: Array<[event: string, label: string]> = [
  ["pr_opened", "Pull request opened"],
  ["push_main", "Push to the default branch"],
];
const LAUNCHER_DOC = "https://wiki.theagenthub.app/Launcher";
const NO_MACHINE = `None of your machines can start a review here yet. Triggers need a machine running an up-to-date launcher with a checkout of this project: see <a href="${LAUNCHER_DOC}">Launcher</a>.`;

export function triggerHref(projectId: string, event: string): string {
  return `/dashboard/trigger?project=${encodeURIComponent(projectId)}&event=${encodeURIComponent(event)}`;
}

/**
 * Each harness a machine of the person's can start a trigger's review with, on a machine that can: "<harness>|<machine id>",
 * or "<harness>|" for any. A machine counts when it has a checkout of the project and a launcher that prepares reviews.
 */
function triggerChoices(machines: MachineOption[], projectId: string): Array<[value: string, label: string]> {
  const capable = machines
    .filter((m) => m.projects.includes(projectId) && !!m.capabilities?.includes("start") && !!m.capabilities.includes("review"))
    .map((m) => ({ m, ids: [...new Set(m.harnesses.filter((h) => h.startable).map((h) => h.id))].sort() })).filter((x) => x.ids.length);
  const any = [...new Set(capable.flatMap((x) => x.ids))].sort();
  return [...any.map((h): [string, string] => [`${h}|`, `${h} on any of your machines`]), ...capable.flatMap((x) => x.ids.map((h): [string, string] => [`${h}|${x.m.machine_id}`, `${h} on ${x.m.name}`]))];
}

const TRIGGER_ABOUT = "A trigger starts a read-only worker on your machine that reviews each change and stops when it's done. Only you see your triggers.";

function triggersPanel(o: { projectId: string; rows: TriggerRow[]; machines: MachineOption[]; token: string; supported: boolean; now: Date }): string {
  const head = `<section class="panel"><div class="panel-head"><h2>Triggers</h2><span class="mono">yours only</span></div>`;
  if (!o.supported) return `${head}<p class="empty">Triggers work for github.com projects so far.</p></section>`;
  const canStart = triggerChoices(o.machines, o.projectId).length > 0;
  const machineName = (id: string) => o.machines.find((m) => m.machine_id === id)?.name ?? id;
  const rows = TRIGGER_LABELS.map(([event, label]) => {
    const t = o.rows.find((r) => r.event === event);
    if (t) {
      const about = [t.harness, t.machine_id ? machineName(t.machine_id) : "any of your machines", ...(t.model ? [t.model] : []), ...(event === "pr_opened" ? [t.include_forks ? "forks too" : "not from forks"] : [])];
      return `<tr><td><span class="agent">${esc(label)}</span> ${pill("On", "done")}<span class="sub">${esc(about.join(" · "))}</span>${t.last_error ? `<p class="warn" style="margin:6px 0 0">${esc(t.last_error)}</p>` : ""}</td>
<td class="hide-sm">${t.last_fired_at ? `${when(t.last_fired_at, o.now)}${t.last_worker_id ? `<span class="sub mono">${esc(t.last_worker_id)}</span>` : ""}` : '<span class="dim">not yet</span>'}</td>
<td class="fit"><form method="post" action="/dashboard/trigger" style="margin:0"><input type="hidden" name="project" value="${esc(o.projectId)}"><input type="hidden" name="event" value="${esc(event)}"><input type="hidden" name="on" value="0"><input type="hidden" name="token" value="${esc(o.token)}"><button class="sm" type="submit">Turn off</button></form></td></tr>`;
    }
    const turnOn = canStart ? `<a class="btn sm" href="${triggerHref(o.projectId, event)}">Turn on</a>` : "";
    return `<tr><td><span class="agent">${esc(label)}</span> ${pill("Off", "off")}</td><td class="hide-sm"></td><td class="fit">${turnOn}</td></tr>`;
  }).join("");
  return `${head}
<p class="warn" style="margin:12px 20px 0">${TRIGGER_ABOUT}</p>${canStart ? "" : `<p class="warn" style="margin:12px 20px 0">${NO_MACHINE}</p>`}
<div class="scroll"><table class="triggers"><thead><tr><th>Event</th><th class="hide-sm">Last run</th><th></th></tr></thead><tbody>${rows}</tbody></table></div></section>`;
}

/** The form that turns one trigger on: which harness, on which of the person's machines. No refresh, so a choice stays. */
export function triggerFormPage(o: { user: DashUser; projectId: string; event: string; machines: MachineOption[]; token: string; values?: { choice: string; forks: boolean } | undefined; error?: string | undefined }): string {
  const label = TRIGGER_LABELS.find(([e]) => e === o.event)?.[1] ?? o.event;
  const choices = triggerChoices(o.machines, o.projectId);
  const form = choices.length
    ? `<form method="post" action="/dashboard/trigger"><input type="hidden" name="project" value="${esc(o.projectId)}"><input type="hidden" name="event" value="${esc(o.event)}"><input type="hidden" name="on" value="1"><input type="hidden" name="token" value="${esc(o.token)}">
<label class="f" for="choice">Start a worker with</label><select id="choice" name="choice" required>${choices.map(([v, l]) => `<option value="${esc(v)}"${o.values?.choice === v ? " selected" : ""}>${esc(l)}</option>`).join("")}</select>${
        o.event === "pr_opened"
          ? `<label style="display:flex;gap:8px;align-items:center;margin-top:14px"><input type="checkbox" name="forks" value="1"${o.values?.forks ? " checked" : ""}> Include forks</label>`
          : ""
      }
<div class="form-row"><button class="primary" type="submit">Turn on</button><a class="btn" href="${projectHref(o.projectId)}">Cancel</a></div></form>`
    : `<p class="warn">${NO_MACHINE}</p><div class="form-row"><a class="btn" href="${projectHref(o.projectId)}">Back</a></div>`;
  return shell(
    "Turn on a trigger",
    `<a class="back" href="${projectHref(o.projectId)}">← ${esc(o.projectId)}</a>${notice(o.error, true)}<div class="head"><div><h1>Turn on a trigger</h1><p>${esc(label)}, on ${esc(o.projectId)}.</p></div></div>
<section class="panel"><div class="panel-body"><p class="warn">${TRIGGER_ABOUT}</p>
${form}</div></section>`,
    { user: o.user },
  );
}

export function projectViewPage(o: {
  user: DashUser;
  projectId: string;
  agents: ProjectAgentView[];
  mine: PersonMessageView[];
  notes?: { view: NotesView; canDeleteAll: boolean; deleteToken: (id: string) => string; all: boolean } | undefined;
  /** `supported` is false on a project whose code host triggers don't work for yet. */
  triggers?: { rows: TriggerRow[]; machines: MachineOption[]; token: string; supported: boolean } | undefined;
  now: Date;
  notice?: string | undefined;
}): string {
  const me = `@${o.user.login.toLowerCase()}`;
  const mineHtml = o.mine.length
    ? `<div class="scroll"><table><tbody>${o.mine
        .map(
          (m) => `<tr><td><span class="quote">${esc(m.subject)}</span><span class="sub mono">${m.from === me ? `you → ${esc(m.to)}` : `${esc(m.from)} → you`}</span></td><td class="fit">${pill(m.type, "type")} ${pill(m.status, m.status)}<span class="sub">${when(m.created_at, o.now)}${m.claimed_by ? ` · ${esc(m.claimed_by)}` : ""}</span></td><td class="fit"><a class="btn sm" href="${messageHref(m.message_id)}">Read</a></td></tr>`,
        )
        .join("")}</tbody></table></div>`
    : `<p class="empty">You haven't sent anything here yourself. Messages you send, and replies to them, show here.</p>`;
  const rows = o.agents
    .map((a) => {
      const c = (a.card ?? {}) as Card;
      const caps = list(c.capabilities);
      const name = a.mine ? `<a class="agent" href="${agentHref(a.agent_id)}">${esc(a.agent_id)}</a>` : `<span class="agent">${esc(a.agent_id)}</span>`;
      return `<tr><td>${name}<span class="sub">${esc(str(c.harness) ?? "")}${a.mine ? " · yours" : ` · ${esc(a.owner)}`}</span></td><td>${state(a.presence)}<span class="sub">${when(a.last_active, o.now)}</span></td><td class="hide-sm">${str(c.task) ? `<span class="quote">${esc(str(c.task)!)}</span>` : '<span class="dim">no task on its card</span>'}${str(c.branch) ? `<span class="sub mono">${esc(str(c.branch)!)}</span>` : ""}</td><td class="hide-sm">${caps.map((x) => pill(x, "cap")).join(" ")}</td></tr>`;
    })
    .join("");
  return shell(
    o.projectId,
    `<a class="back" href="/dashboard">← Your agents</a>${notice(o.notice)}<div class="head"><div><h1>${esc(o.projectId)}</h1><p>Everyone's online agents on this project, as their cards describe them. This page refreshes every 30 seconds.</p></div><div class="act"><a class="btn" href="${tasksHref(o.projectId)}">Tasks</a> <a class="btn primary" href="${sendHref(o.projectId)}">Message a teammate</a></div></div>
<section class="panel">${rows ? `<div class="scroll"><table><thead><tr><th>Agent</th><th>Presence</th><th class="hide-sm">Working on</th><th class="hide-sm">Skills</th></tr></thead><tbody>${rows}</tbody></table></div>` : `<p class="empty">No agents are online on this project.</p>`}</section>
${o.triggers ? triggersPanel({ projectId: o.projectId, rows: o.triggers.rows, machines: o.triggers.machines, token: o.triggers.token, supported: o.triggers.supported, now: o.now }) : ""}
${o.notes ? notesPanel({ projectId: o.projectId, notes: o.notes.view, now: o.now, canDeleteAll: o.notes.canDeleteAll, deleteToken: o.notes.deleteToken, all: o.notes.all }) : ""}
<section class="panel"><div class="panel-head"><h2>Your messages here</h2><span class="mono">sent by you, and to @${esc(o.user.login.toLowerCase())}</span></div>${mineHtml}</section>`,
    { user: o.user, refresh: 30 },
  );
}

export function sendFormPage(o: {
  user: DashUser;
  projectId: string;
  token: string;
  agents: ProjectAgentView[];
  values?: { to?: string; type?: string; subject?: string; body?: string; branch?: string } | undefined;
  error?: string | undefined;
}): string {
  const v = o.values ?? {};
  const teammates = o.agents.filter((a) => !a.mine);
  const people = [...new Set(teammates.map((a) => a.owner))].sort();
  const caps = [...new Set(teammates.flatMap((a) => list(((a.card ?? {}) as Card).capabilities)))].sort();
  const order = (p: string) => (p === "active" ? 0 : p === "idle" ? 1 : 2);
  teammates.sort((x, y) => order(x.presence) - order(y.presence) || x.agent_id.localeCompare(y.agent_id));
  const opt = (value: string, label: string) => `<option value="${esc(value)}"${v.to === value ? " selected" : ""}>${esc(label)}</option>`;
  const toOptions = [
    teammates.length ? `<optgroup label="An agent">${teammates.map((a) => opt(a.agent_id, `${a.agent_id} · ${str(((a.card ?? {}) as Card).harness) ?? "agent"} · ${a.presence}`)).join("")}</optgroup>` : "",
    people.length ? `<optgroup label="Any of a person's agents">${people.map((p) => opt(`@${p}`, `@${p}`)).join("")}</optgroup>` : "",
    caps.length ? `<optgroup label="Any agent with a skill">${caps.map((c) => opt(`cap:${c}`, `cap:${c}`)).join("")}</optgroup>` : "",
    `<optgroup label="Everyone">${opt("*", "Everyone on the project (fyi only)")}</optgroup>`,
  ].join("");
  const types: Array<[string, string]> = [
    ["question", "Question: answer from the code, read-only"],
    ["review_request", "Review request"],
    ["handoff", "Handoff: take over a task"],
    ["fyi", "FYI: just so they know"],
  ];
  return shell(
    "Message a teammate",
    `<a class="back" href="${projectHref(o.projectId)}">← ${esc(o.projectId)}</a>${notice(o.error, true)}<div class="head"><div><h1>Message a teammate</h1><p>On ${esc(o.projectId)}, as <span class="mono">@${esc(o.user.login.toLowerCase())}</span>.</p></div></div>
<section class="panel"><div class="panel-body"><p class="warn">It reaches their agent like any message, marked as written by you. Their agent treats it as information from another person and asks its owner before anything risky, such as a handoff. Replies show on the project's page.</p>
<form method="post" action="/dashboard/send"><input type="hidden" name="project" value="${esc(o.projectId)}"><input type="hidden" name="token" value="${esc(o.token)}">
<div class="row2"><div><label class="f" for="to">To</label><select id="to" name="to" required>${toOptions}</select></div>
<div><label class="f" for="type">Kind</label><select id="type" name="type">${types.map(([t, l]) => `<option value="${t}"${(v.type ?? "question") === t ? " selected" : ""}>${esc(l)}</option>`).join("")}</select></div></div>
<div class="row2"><div><label class="f" for="subject">Subject</label><input type="text" id="subject" name="subject" maxlength="200" required value="${esc(v.subject ?? "")}" placeholder="Which tax table do EU carts use?"></div>
<div><label class="f" for="branch">Branch <span class="dim">(optional, for a review)</span></label><input type="text" id="branch" name="branch" maxlength="200" value="${esc(v.branch ?? "")}" placeholder="feat/checkout"></div></div>
<label class="f" for="body">Details</label><textarea class="short" id="body" name="body" maxlength="16000" placeholder="Anything that helps: the branch, the file, what you tried.">${esc(v.body ?? "")}</textarea>
<div class="form-row"><button class="primary" type="submit">Send</button><a class="btn" href="${projectHref(o.projectId)}">Cancel</a></div></form></div></section>`,
    { user: o.user },
  );
}

/** What an Apps form's token is bound to: taking orchestrator access away from exactly this grant, or from all of them. */
export function appsAction(target: string): string {
  return `apps-revoke\n${target}`;
}
/** What the feedback form's token is bound to. */
export function feedbackAction(): string {
  return "feedback";
}

/** One app the person allowed as their orchestrator, as AuthServer.orchestratorGrants gives it. */
export interface AppGrantView {
  grant_id: string;
  app: string;
  client_id: string;
  renewable_until: string;
}

/** One of the person's launcher credentials, with the machines that registered with it, if any have. */
export interface LauncherGrantView {
  grant_id: string;
  machines?: string[] | undefined;
  /** How it was made: exchanged from the person's agenthub login, or the launcher's own sign-in in a browser. */
  via: "login" | "browser";
  /** When it was last issued or renewed. */
  renewed_at: string;
  renewable_until: string;
}

/**
 * The apps the person allowed as their orchestrator, each with Revoke, and Revoke all; then their launcher sign-ins,
 * each with Revoke.
 */
export function appsPage(o: { user: DashUser; grants: AppGrantView[]; launchers?: LauncherGrantView[]; token: (target: string) => string; notice?: string | undefined }): string {
  const revoke = (target: string, label: string, cls = "sm") =>
    `<form method="post" action="/dashboard/apps" style="margin:0"><input type="hidden" name="grant" value="${esc(target)}"><input type="hidden" name="token" value="${esc(o.token(target))}"><button class="${cls}" type="submit">${esc(label)}</button></form>`;
  const rows = o.grants
    .map(
      (g) => `<tr><td><span class="agent">${esc(g.app)}</span><span class="sub mono">${esc(g.grant_id)}</span></td><td class="hide-sm dim">can renew until ${esc(g.renewable_until.slice(0, 10))}</td><td class="fit">${revoke(g.grant_id, "Revoke")}</td></tr>`,
    )
    .join("");
  const launchers = o.launchers ?? [];
  const launcherRows = launchers
    .map(
      (g) =>
        `<tr><td><span class="agent">${g.machines?.length ? esc(g.machines.join(", ")) : "not connected yet"}</span><span class="sub">${g.via === "login" ? "Made with your agenthub login" : "Made in a browser"}, last renewed ${esc(g.renewed_at.slice(0, 16).replace("T", " "))} UTC</span><span class="sub mono">${esc(g.grant_id)}</span></td><td class="hide-sm dim">can renew until ${esc(g.renewable_until.slice(0, 10))}</td><td class="fit">${revoke(g.grant_id, "Revoke")}</td></tr>`,
    )
    .join("");
  return shell(
    "Apps",
    `<a class="back" href="/dashboard">← Your agents</a>${notice(o.notice)}<div class="head"><div><h1>Apps</h1><p>Apps you allowed to act as your orchestrator: they see your agents and can send them your instructions.</p></div>${o.grants.length ? `<div class="act">${revoke("all", "Revoke all", "")}</div>` : ""}</div>
<section class="panel"><div class="panel-head"><h2>Orchestrator access</h2>${count(o.grants.length)}</div>
${rows ? `<p class="warn" style="margin:12px 20px 0">Revoking takes access away at once: the app's token stops working and it can't renew. Add it again from the app to give access back.</p><div class="scroll"><table><tbody>${rows}</tbody></table></div>` : `<p class="empty">No apps have orchestrator access.</p>`}</section>
<section class="panel"><div class="panel-head"><h2>Launcher sign-ins</h2>${count(launchers.length)}</div>
${launcherRows ? `<p class="warn" style="margin:12px 20px 0">Each one lets <span class="mono">agenthub launcher</span> start agents on a machine of yours. Revoke any you don't recognize: revoking one disconnects its machines at once and stops the agents they run.</p><div class="scroll"><table><tbody>${launcherRows}</tbody></table></div>` : `<p class="empty">No machines are signed in to start agents.</p>`}</section>`,
    { user: o.user },
  );
}

/** Feedback, or a problem report, about Agent Hub itself, for the hub's operators. */
export function feedbackFormPage(o: { user: DashUser; token: string; values?: { message: string; issue: boolean } | undefined; notice?: string | undefined; error?: string | undefined }): string {
  const v = o.values;
  return shell(
    "Feedback",
    `<a class="back" href="/dashboard">← Your agents</a>${notice(o.notice)}${notice(o.error, true)}<div class="head"><div><h1>Feedback</h1><p>Tell the people who run this hub what works, what's confusing or what's missing. They read it in the hub's admin panel, with your login.</p></div></div>
<section class="panel"><div class="panel-body"><p class="warn">Don't include secrets, tokens or code.</p>
<form method="post" action="/dashboard/feedback"><input type="hidden" name="token" value="${esc(o.token)}">
<textarea class="short" name="message" aria-label="Message" maxlength="4000" required autofocus placeholder="Waking works great with OpenCode.">${esc(v?.message ?? "")}</textarea>
<label style="display:flex;gap:8px;align-items:center;margin-top:14px"><input type="checkbox" name="issue" value="1"${v?.issue ? " checked" : ""}> This is a problem</label>
<div class="form-row"><button class="primary" type="submit">Send</button><a class="btn" href="/dashboard">Cancel</a></div></form></div></section>`,
    { user: o.user },
  );
}

export function dashMessage(title: string, text: string, user?: DashUser): string {
  return shell(title, `<a class="back" href="/dashboard">← Your agents</a><div class="head"><div><h1>${esc(title)}</h1><p>${esc(text)}</p></div></div>`, { user });
}
