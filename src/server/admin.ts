import { esc, page } from "../auth/pages.js";
import type { Operator } from "../auth/server.js";
import { presenceOf, type Card, type Presence } from "../messages/card.js";
import type { Agent, Feedback, Project, Store } from "../projects/store.js";
import { AGENT_CSS, agentHref, noticeBox, removeHref } from "./admin-agent.js";

/**
 * The hub operator's admin panel at /admin: every project, who is a member or waiting
 * for approval, and every agent with its status. Project admins still manage their own
 * projects with the MCP tools; the operator can remove agents and projects, each through
 * a confirm page (admin-actions.ts).
 */

export interface AdminAgent {
  agentId: string;
  projectKey: string;
  projectId: string;
  userId: string;
  name: string;
  task?: string | undefined;
  status?: string | undefined;
  presence: Presence;
  harness?: string | undefined;
  working?: string | undefined;
  lastSeen: Date;
}

export interface AdminProject {
  project: Project;
  members: number;
  admins: number;
  pending: { login: string; since: Date }[];
  invites: number;
  agents: AdminAgent[];
  count: Record<Presence, number>;
}

export interface AdminOverview {
  projects: AdminProject[];
  /** The newest feedback and problem reports, with their senders' logins. */
  feedback: Array<Feedback & { login: string; project?: string | undefined }>;
  /** People with at least one active membership anywhere. */
  people: number;
  generatedAt: Date;
}

const ORDER: Record<Presence, number> = { active: 0, idle: 1, offline: 2 };

export async function adminOverview(store: Store, loginOf: (userId: string) => Promise<string | undefined>, now: Date): Promise<AdminOverview> {
  const people = new Set<string>();
  const logins = new Map<string, string>();
  const login = async (id: string) => {
    if (!logins.has(id)) logins.set(id, (await loginOf(id)) ?? id);
    return logins.get(id)!;
  };
  const projects: AdminProject[] = [];
  for (const project of await store.listProjects()) {
    const [memberships, agents, invites] = await Promise.all([
      store.listProjectMemberships(project.key),
      store.listAgents(project.key),
      store.listInvites(project.key),
    ]);
    const active = memberships.filter((m) => m.status === "active");
    for (const m of active) people.add(m.userId);
    const pending = await Promise.all(
      memberships.filter((m) => m.status === "pending").map(async (m) => ({ login: await login(m.userId), since: m.checkedAt })),
    );
    const list = agents
      .map((a: Agent): AdminAgent => {
        const card = a.card as Card;
        return {
          agentId: a.agentId,
          projectKey: project.key,
          projectId: project.projectId,
          userId: a.userId,
          name: a.name,
          presence: presenceOf(a, now),
          harness: card.harness,
          working: card.branch ?? card.task,
          task: card.task,
          status: card.status,
          lastSeen: a.lastSeen,
        };
      })
      .sort((x, y) => ORDER[x.presence] - ORDER[y.presence] || y.lastSeen.getTime() - x.lastSeen.getTime());
    const count: Record<Presence, number> = { active: 0, idle: 0, offline: 0 };
    for (const a of list) count[a.presence]++;
    projects.push({
      project,
      members: active.length,
      admins: active.filter((m) => m.role === "admin").length,
      pending: pending.sort((a, b) => a.since.getTime() - b.since.getTime()),
      invites: invites.length,
      agents: list,
      count,
    });
  }
  // Busiest first, then newest.
  projects.sort(
    (a, b) =>
      b.count.active + b.count.idle - (a.count.active + a.count.idle) ||
      b.pending.length - a.pending.length ||
      b.project.createdAt.getTime() - a.project.createdAt.getTime(),
  );
  const feedback = [];
  for (const f of await store.listFeedback(50)) {
    const project = f.projectKey ? projects.find((p) => p.project.key === f.projectKey)?.project.projectId : undefined;
    feedback.push({ ...f, login: await login(f.userId), project });
  }
  return { projects, feedback, people: people.size, generatedAt: now };
}

export function projectHref(key: string): string {
  return `/admin/project?key=${encodeURIComponent(key)}`;
}

export function ago(d: Date, now: Date): string {
  const s = Math.max(0, Math.round((now.getTime() - d.getTime()) / 1000));
  if (s < 60) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}

export const ADMIN_CSS = `
.top{display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:20px}
.top h1{text-align:left;margin:0;flex:1}
.who{color:var(--muted);font-size:.9rem}
.top form{margin:0}
.top button{width:auto;padding:6px 14px;font-size:.9rem}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(10rem,1fr));gap:12px;margin-bottom:24px}
.stat{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:14px 16px}
.stat b{display:block;font-size:1.8rem;line-height:1.2;font-variant-numeric:tabular-nums}
.stat span{color:var(--muted);font-size:.85rem}
.stat.warn b{color:var(--accent)}
section{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:18px 20px;margin-bottom:20px}
h2{font-size:1.05rem;margin:0 0 12px}
.scroll{overflow-x:auto}
table{width:100%;border-collapse:collapse;font-size:.92rem}
th{text-align:left;font-weight:600;color:var(--muted);font-size:.8rem;text-transform:uppercase;letter-spacing:.04em;padding:6px 10px;border-bottom:1px solid var(--line);white-space:nowrap}
td{padding:8px 10px;border-bottom:1px solid var(--line);vertical-align:top}
tr:last-child td{border-bottom:none}
td.n{font-variant-numeric:tabular-nums;text-align:right}
td.nw{white-space:nowrap}
th.n{text-align:right}
.pill{display:inline-block;font-size:.75rem;font-weight:600;padding:1px 8px;border-radius:999px;background:var(--btn-hover);color:var(--muted);white-space:nowrap}
.dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:6px;vertical-align:middle;background:var(--muted)}
.dot.active{background:var(--ok)}
.dot.idle{background:#e0a100}
.dot.offline{background:var(--line)}
.dim{color:var(--muted)}
details{border-top:1px solid var(--line);padding:10px 0}
details:first-of-type{border-top:none}
summary{cursor:pointer;font-weight:600}
summary .dim{font-weight:400;font-size:.9rem;margin-left:8px}
details table{margin-top:8px}
.empty{color:var(--muted);margin:0}
a.plink{color:inherit;text-decoration:none;border-bottom:1px dashed var(--line)}
a.plink:hover{color:var(--accent);border-color:var(--accent)}
a.plink.back{border:none;color:var(--muted);font-size:.9rem;flex-basis:100%}
a.plink.small{font-size:.8rem;font-weight:500;margin-left:10px;color:var(--accent);border:none}
.tabs{display:flex;gap:6px;flex-wrap:wrap;margin:-4px 0 12px}
a.tab{padding:4px 12px;border-radius:999px;border:1px solid var(--line);color:var(--fg);text-decoration:none;font-size:.88rem}
a.tab:hover{border-color:var(--accent)}
a.tab.on{background:var(--btn-hover);border-color:var(--accent)}
`;

export function topBar(title: string, op: Operator, instanceName: string, back = false): string {
  return `<div class="top">${back ? `<a class="plink back" href="/admin">← All projects</a>` : ""}<h1>${esc(title)}</h1><span class="who">Signed in as ${esc(op.username)} on ${esc(instanceName)}</span><form method="post" action="/admin/logout"><button type="submit">Sign out</button></form></div>`;
}

/** Which agents the overview lists: online ones (active or idle, the default), offline ones, or all. */
export type AgentFilter = "online" | "offline" | "all";

export function adminPage(o: AdminOverview, op: Operator, instanceName: string, show: AgentFilter = "online", notice?: string): string {
  const now = o.generatedAt;
  const total = { projects: o.projects.length, active: 0, idle: 0, offline: 0, pending: 0 };
  for (const p of o.projects) {
    total.active += p.count.active;
    total.idle += p.count.idle;
    total.offline += p.count.offline;
    total.pending += p.pending.length;
  }
  const stat = (n: number, label: string, warn = false) => `<div class="stat${warn && n ? " warn" : ""}"><b>${n}</b><span>${esc(label)}</span></div>`;

  const waiting = o.projects.flatMap((p) => p.pending.map((w) => ({ project: p.project.projectId, key: p.project.key, ...w })));
  const pendingSection = waiting.length
    ? `<section><h2>Waiting for approval</h2><p class="dim">A project admin approves these with <code>approve_member</code>.</p><div class="scroll"><table><thead><tr><th>Project</th><th>Person</th><th>Waiting since</th></tr></thead><tbody>${waiting
        .map((w) => `<tr><td><a class="plink" href="${projectHref(w.key)}">${esc(w.project)}</a></td><td>${esc(w.login)}</td><td class="dim">${esc(ago(w.since, now))}</td></tr>`)
        .join("")}</tbody></table></div></section>`
    : "";

  const projectRows = o.projects
    .map((p) => {
      const pr = p.project;
      return `<tr><td><a class="plink" href="${projectHref(pr.key)}"><strong>${esc(pr.projectId)}</strong></a></td><td><span class="pill">${pr.isPublic ? "public" : "private"}</span> <span class="pill">${pr.membershipMode === "approval" ? "approval" : "auto join"}</span></td><td class="n">${p.members}</td><td class="n">${p.pending.length || '<span class="dim">0</span>'}</td><td class="n">${p.count.active}</td><td class="n">${p.count.idle}</td><td class="n dim">${p.count.offline}</td><td class="dim">${esc(ago(pr.createdAt, now))}</td></tr>`;
    })
    .join("");
  const projectsSection = `<section><h2>Projects</h2>${
    o.projects.length
      ? `<div class="scroll"><table><thead><tr><th>Project</th><th>Settings</th><th class="n">Members</th><th class="n">Waiting</th><th class="n">Active</th><th class="n">Idle</th><th class="n">Offline</th><th>Created</th></tr></thead><tbody>${projectRows}</tbody></table></div>`
      : `<p class="empty">No projects yet. A project appears when the first agent joins it.</p>`
  }</section>`;

  const everyone = o.projects.flatMap((p) => p.agents).sort((x, y) => ORDER[x.presence] - ORDER[y.presence] || y.lastSeen.getTime() - x.lastSeen.getTime());
  const listed = everyone.filter((a) => show === "all" || (show === "offline" ? a.presence === "offline" : a.presence !== "offline"));
  const tab = (f: AgentFilter, label: string, n: number) =>
    `<a class="tab${f === show ? " on" : ""}" href="/admin?show=${f}#agents"${f === show ? ` aria-current="page"` : ""}>${esc(label)} <span class="dim">${n}</span></a>`;
  const online = everyone.filter((a) => a.presence !== "offline").length;
  const agentsSection = `<section id="agents"><h2>Agents</h2><div class="tabs">${tab("online", "Online", online)}${tab("offline", "Offline", everyone.length - online)}${tab("all", "All", everyone.length)}</div>${
    listed.length
      ? `<div class="scroll"><table><thead><tr><th>Agent</th><th>Project</th><th>Status</th><th>Harness</th><th>Working on</th><th>Last seen</th><th></th></tr></thead><tbody>${listed
          .map((a) => {
            const ref = { projectKey: a.projectKey, userId: a.userId, name: a.name };
            return `<tr><td><a class="plink" href="${esc(agentHref(ref))}">${esc(a.agentId)}</a></td><td><a class="plink" href="${projectHref(a.projectKey)}">${esc(a.projectId)}</a></td><td><span class="dot ${a.presence}"></span>${a.presence}${a.status ? `<div class="dim" style="font-size:.85rem">${esc(a.status)}</div>` : ""}</td><td class="dim nw">${esc(a.harness ?? "")}</td><td>${esc(a.working ?? "")}${a.task && a.task !== a.working ? `<div class="dim" style="font-size:.85rem">${esc(a.task)}</div>` : ""}</td><td class="dim nw">${esc(ago(a.lastSeen, now))}</td><td><a class="plink small" href="${esc(removeHref("agent", a.projectKey, ref))}">remove</a></td></tr>`;
          })
          .join("")}</tbody></table></div>`
      : `<p class="empty">${everyone.length ? "None here. The other tabs list the rest." : "No agents have joined yet."}</p>`
  }</section>`;

  const week = o.feedback.filter((f) => now.getTime() - f.createdAt.getTime() < 7 * 24 * 3600e3);
  const feedbackSection = `<section><h2>Feedback and problem reports</h2>${
    o.feedback.length
      ? `<p class="dim">Sent with <code>send_feedback</code>, <code>agenthub feedback</code> or the dashboard. Newest first; kept for 180 days.</p><div class="scroll"><table><thead><tr><th>When</th><th>Kind</th><th>From</th><th>Message</th><th>Details</th></tr></thead><tbody>${o.feedback
          .map((f) => {
            const details = Object.entries(f.details)
              .map(([k, v]) => `<div><span class="dim">${esc(k)}:</span> ${esc(v)}</div>`)
              .join("");
            const where = [f.via === "cli" ? "CLI" : f.via, f.project, f.agentId].filter(Boolean).map((x) => esc(String(x))).join(" · ");
            return `<tr><td class="dim">${esc(ago(f.createdAt, now))}</td><td><span class="pill">${f.kind === "issue" ? "issue" : "feedback"}</span></td><td>${esc(f.login)}<div class="dim">${where}</div></td><td style="white-space:pre-wrap">${esc(f.message)}</td><td>${details}</td></tr>`;
          })
          .join("")}</tbody></table></div>`
      : `<p class="empty">No feedback yet. People send it with <code>send_feedback</code> from their agent, or from the Feedback page of their dashboard.</p>`
  }</section>`;

  const body = `${topBar("Hub admin", op, instanceName)}
<div class="stats">${stat(total.projects, "projects")}${stat(o.people, "people in projects")}${stat(total.active, "agents active")}${stat(total.idle, "agents idle")}${stat(total.pending, "waiting for approval", true)}${stat(week.filter((f) => f.kind === "issue").length, "problems reported this week", true)}</div>
${noticeBox(notice)}${pendingSection}${agentsSection}${projectsSection}${feedbackSection}
<p class="dim" style="text-align:center;font-size:.85rem">Updated ${esc(now.toISOString().replace("T", " ").slice(0, 16))} UTC. The page refreshes every minute.</p>`;
  return page("Hub admin", body, { wide: true, css: ADMIN_CSS + AGENT_CSS, head: `<meta http-equiv="refresh" content="60;url=/admin?show=${show}">` });
}
