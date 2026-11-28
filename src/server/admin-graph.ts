import { esc, page } from "../auth/pages.js";
import type { Operator } from "../auth/server.js";
import { presenceOf, type Card, type Presence } from "../messages/card.js";
import type { MessageType } from "../messages/types.js";
import type { Agent, Project, Store, Traffic } from "../projects/store.js";
import { ADMIN_CSS, ago, projectHref, topBar } from "./admin.js";
import type { AgentRef } from "./admin-actions.js";
import { AGENT_CSS, agentHref, noticeBox, removeHref } from "./admin-agent.js";

/**
 * One project in the admin panel: its agents around the hub, like the landing page,
 * with a line between every two agents that messaged each other in the last 7 days.
 * Only routing is shown (who, to whom, what type), never subjects or bodies.
 */

export const TRAFFIC_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const TRAFFIC_LIMIT = 5000;

export interface GraphAgent {
  agentId: string;
  ref: AgentRef;
  owner: string;
  presence: Presence;
  harness?: string | undefined;
  working?: string | undefined;
  lastSeen: Date;
  sent: number;
  received: number;
  card: Card;
}

export interface GraphEdge {
  a: string;
  b: string;
  total: number;
  types: Partial<Record<MessageType, number>>;
}

export interface ProjectDetail {
  project: Project;
  agents: GraphAgent[];
  edges: GraphEdge[];
  /** Requests still in the pool (`@person` or `cap:` not yet claimed) and broadcasts, per sender. */
  unrouted: { agentId: string; broadcasts: number; pooled: number }[];
  members: { login: string; role: string; status: string; source: string; checkedAt: Date }[];
  invites: string[];
  messages: number;
  generatedAt: Date;
}

/** Who a message reached: the agent it named, or the one that claimed it. */
function recipient(t: Traffic): string | undefined {
  if (t.toKind === "agent") return t.toValue;
  return t.claimedBy;
}

export async function projectDetail(
  store: Store,
  loginOf: (userId: string) => Promise<string | undefined>,
  key: string,
  now: Date,
): Promise<ProjectDetail | undefined> {
  const project = await store.getProjectByKey(key);
  if (!project) return undefined;
  const [agents, memberships, invites, traffic] = await Promise.all([
    store.listAgents(key),
    store.listProjectMemberships(key),
    store.listInvites(key),
    store.listTraffic(key, new Date(now.getTime() - TRAFFIC_WINDOW_MS), TRAFFIC_LIMIT),
  ]);
  const byId = new Map<string, GraphAgent>();
  for (const a of agents as Agent[]) {
    const card = a.card as Card;
    byId.set(a.agentId, {
      agentId: a.agentId,
      ref: { projectKey: a.projectKey, userId: a.userId, name: a.name },
      owner: a.agentId.split("/")[0]!,
      presence: presenceOf(a, now),
      harness: card.harness,
      working: card.branch ?? card.task,
      lastSeen: a.lastSeen,
      sent: 0,
      received: 0,
      card,
    });
  }
  const edges = new Map<string, GraphEdge>();
  const unrouted = new Map<string, { agentId: string; broadcasts: number; pooled: number }>();
  for (const t of traffic) {
    const from = byId.get(t.fromAgentId);
    if (from) from.sent++;
    const to = recipient(t);
    if (!to) {
      const u = unrouted.get(t.fromAgentId) ?? { agentId: t.fromAgentId, broadcasts: 0, pooled: 0 };
      if (t.toKind === "all") u.broadcasts++;
      else u.pooled++;
      unrouted.set(t.fromAgentId, u);
      continue;
    }
    const target = byId.get(to);
    if (target) target.received++;
    if (!from || !target || to === t.fromAgentId) continue;
    const [a, b] = [t.fromAgentId, to].sort() as [string, string];
    const e = edges.get(`${a}|${b}`) ?? { a, b, total: 0, types: {} };
    e.total++;
    e.types[t.type] = (e.types[t.type] ?? 0) + 1;
    edges.set(`${a}|${b}`, e);
  }
  const members = await Promise.all(
    memberships.map(async (m) => ({ login: (await loginOf(m.userId)) ?? m.userId, role: m.role, status: m.status, source: m.source, checkedAt: m.checkedAt })),
  );
  members.sort((x, y) => (x.status === y.status ? x.login.localeCompare(y.login) : x.status === "pending" ? -1 : 1));
  return {
    project,
    // A person's agents sit next to each other on the ring.
    agents: [...byId.values()].sort((x, y) => x.owner.localeCompare(y.owner) || x.agentId.localeCompare(y.agentId)),
    edges: [...edges.values()].sort((x, y) => y.total - x.total),
    unrouted: [...unrouted.values()],
    members,
    invites,
    messages: traffic.length,
    generatedAt: now,
  };
}

/** The landing page's message colors. */
export const TYPE_COLOR: Record<MessageType, string> = {
  review_request: "#2ee6c5",
  question: "#a597ff",
  handoff: "#ffb547",
  reply: "#5ee58a",
  fyi: "#ff6b8a",
};
const STATUS_COLOR: Record<Presence, string> = { active: "#5ee58a", idle: "#ffb547", offline: "#5b5e70" };

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const f = (n: number) => Math.round(n * 10) / 10;

/** The type a line is drawn in: the most frequent request type, replies only when there's nothing else. */
function dominant(types: GraphEdge["types"]): MessageType {
  const entries = Object.entries(types) as [MessageType, number][];
  const requests = entries.filter(([t]) => t !== "reply");
  return (requests.length ? requests : entries).sort((x, y) => y[1] - x[1])[0]![0];
}

function describe(types: GraphEdge["types"]): string {
  return (Object.entries(types) as [MessageType, number][])
    .sort((x, y) => y[1] - x[1])
    .map(([t, n]) => `${n} ${t.replace("_", " ")}`)
    .join(", ");
}

/** Inline SVG: the hub in the middle, agents on a ring, spokes to the hub, and curved lines between agents that talked. */
export function relationGraph(d: ProjectDetail): string {
  const n = d.agents.length;
  const W = 170, H = 50;
  const R = Math.max(190, (n * (W + 24)) / (2 * Math.PI));
  const cx = R + W / 2 + 30, cy = R + H / 2 + 30;
  const width = 2 * cx, height = 2 * cy;
  const pos = new Map<string, { x: number; y: number }>();
  d.agents.forEach((a, i) => {
    const t = -Math.PI / 2 + (i * 2 * Math.PI) / Math.max(n, 1);
    pos.set(a.agentId, { x: cx + Math.cos(t) * R, y: cy + Math.sin(t) * R });
  });
  const busiest = Math.max(1, ...d.agents.map((a) => a.sent + a.received));

  const spokes = d.agents
    .map((a) => {
      const p = pos.get(a.agentId)!;
      const w = 1 + (2.5 * (a.sent + a.received)) / busiest;
      return `<line x1="${f(cx)}" y1="${f(cy)}" x2="${f(p.x)}" y2="${f(p.y)}" class="spoke${a.presence === "offline" ? " off" : ""}" stroke-width="${f(w)}"/>`;
    })
    .join("");

  const maxEdge = Math.max(1, ...d.edges.map((e) => e.total));
  const lines = d.edges
    .map((e) => {
      const p = pos.get(e.a)!, q = pos.get(e.b)!;
      const mx = (p.x + q.x) / 2, my = (p.y + q.y) / 2;
      // Bow each line toward the hub, so lines between neighbours don't run under the cards.
      const c = { x: mx + (cx - mx) * 0.45, y: my + (cy - my) * 0.45 };
      const color = TYPE_COLOR[dominant(e.types)];
      const w = 1.6 + (4 * e.total) / maxEdge;
      return `<path d="M${f(p.x)} ${f(p.y)} Q${f(c.x)} ${f(c.y)} ${f(q.x)} ${f(q.y)}" class="rel" stroke="${color}" stroke-width="${f(w)}"><title>${esc(`${e.a} ⇄ ${e.b}: ${describe(e.types)}`)}</title></path>`;
    })
    .join("");

  const nodes = d.agents
    .map((a, i) => {
      const p = pos.get(a.agentId)!;
      const tip = `${a.agentId}: ${a.presence}, last seen ${ago(a.lastSeen, d.generatedAt)}${a.harness ? `, ${a.harness}` : ""}${a.working ? `, on ${a.working}` : ""}. Sent ${a.sent}, received ${a.received} in the last 7 days.`;
      return `<a href="#card-${i}"><g class="node ${a.presence}" transform="translate(${f(p.x - W / 2)} ${f(p.y - H / 2)})"><title>${esc(tip)}</title><rect width="${W}" height="${H}" rx="12" class="node-bg"/><circle cx="14" cy="18" r="4" fill="${STATUS_COLOR[a.presence]}"/><text x="26" y="22" class="node-name">${esc(cut(a.harness ?? a.owner, 18))}</text><text x="14" y="38" class="node-user">${esc(cut(a.agentId, 23))}</text></g></a>`;
    })
    .join("");

  return `<svg class="graph" viewBox="0 0 ${f(width)} ${f(height)}" role="img" aria-label="Agents on ${esc(d.project.projectId)} and who messaged whom">
<defs><radialGradient id="hubGlow"><stop offset="0" stop-color="#8b7bff" stop-opacity=".5"/><stop offset="1" stop-color="#8b7bff" stop-opacity="0"/></radialGradient><linearGradient id="hubFill" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#8b7bff"/><stop offset="1" stop-color="#2ee6c5"/></linearGradient></defs>
<circle cx="${f(cx)}" cy="${f(cy)}" r="${f(R)}" class="ring"/><circle cx="${f(cx)}" cy="${f(cy)}" r="${f(R * 0.66)}" class="ring"/>
${spokes}${lines}
<circle cx="${f(cx)}" cy="${f(cy)}" r="110" fill="url(#hubGlow)"/>
<circle cx="${f(cx)}" cy="${f(cy)}" r="44" fill="#0d0f19" stroke="url(#hubFill)" stroke-width="2"/>
<text x="${f(cx)}" y="${f(cy - 4)}" text-anchor="middle" class="hub-label">agent</text><text x="${f(cx)}" y="${f(cy + 14)}" text-anchor="middle" class="hub-label">hub</text>
${nodes}</svg>`;
}

const KNOWN = new Set(["kind", "notify", "harness", "description", "capabilities", "accepts", "mute", "task", "branch", "status"]);
const chips = (xs: string[]) => xs.map((x) => `<span class="pill">${esc(x.replace("_", " "))}</span>`).join(" ");

/** An agent's card as label and HTML rows, with every field it set. Labels are plain text. */
export function cardRows(c: Card): [string, string][] {
  const rows: [string, string][] = [];
  if (c.description) rows.push(["About", esc(c.description)]);
  if (c.branch) rows.push(["Branch", `<code>${esc(c.branch)}</code>`]);
  if (c.task) rows.push(["Task", esc(c.task)]);
  if (c.status) rows.push(["Status note", esc(c.status)]);
  if (c.harness) rows.push(["Harness", esc(c.harness)]);
  if (c.kind) rows.push(["Kind", esc(c.kind)]);
  rows.push(["Capabilities", c.capabilities?.length ? chips(c.capabilities) : `<span class="dim">none</span>`]);
  rows.push(["Accepts", c.accepts ? (c.accepts.length ? chips(c.accepts) : `<span class="dim">nothing</span>`) : `<span class="dim">all message types</span>`]);
  if (c.mute?.length) rows.push(["Muted", chips(c.mute)]);
  if (c.notify) rows.push(["Notified by", esc(c.notify)]);
  for (const [k, v] of Object.entries(c)) {
    if (KNOWN.has(k) || v === undefined) continue;
    rows.push([k, `<code>${esc(cut(typeof v === "string" ? v : JSON.stringify(v), 200))}</code>`]);
  }
  return rows;
}

/** An agent's card as it joined or last updated it, with every field it set. */
function agentCard(a: GraphAgent, i: number, now: Date, href: string): string {
  const c = a.card;
  const rows = cardRows(c).filter(([k]) => k !== "Harness" && k !== "Kind");
  return `<article class="acard ${a.presence}" id="card-${i}"><header><span class="dot ${a.presence}"></span><a class="plink" href="${esc(href)}"><strong>${esc(a.agentId)}</strong></a></header><div class="ameta">${a.harness ? `<span class="pill">${esc(a.harness)}</span> ` : ""}${c.kind ? `<span class="pill">${esc(c.kind)}</span> ` : ""}<span class="dim">${a.presence}, seen ${esc(ago(a.lastSeen, now))} · sent ${a.sent}, received ${a.received}</span></div><dl>${rows
    .map(([k, v]) => `<dt>${esc(k)}</dt><dd>${v}</dd>`)
    .join("")}</dl></article>`;
}

const GRAPH_CSS = `
.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(19rem,1fr));gap:12px}
.acard{border:1px solid var(--line);border-radius:12px;padding:14px 16px;background:var(--bg);scroll-margin-top:16px}
.acard:target{border-color:var(--accent);box-shadow:0 0 0 3px var(--btn-hover)}
.acard.offline{opacity:.7}
.acard header{display:flex;align-items:center;gap:2px;word-break:break-all}
.ameta{margin:6px 0 10px;font-size:.85rem}
.acard dl{display:grid;grid-template-columns:auto 1fr;gap:6px 12px;margin:0;font-size:.88rem}
.acard dt{color:var(--muted)}
.acard dd{margin:0;word-break:break-word}
.graph a{cursor:pointer}
.graph a:hover .node-bg{stroke:#8b7bff}
.stage{background:radial-gradient(ellipse at 30% 0%,#2a1f6b 0%,transparent 55%),radial-gradient(ellipse at 100% 100%,#0e3b34 0%,transparent 50%),#090a12;border:1px solid #262838;border-radius:16px;padding:16px;margin-bottom:20px;color:#eef0f7}
.stage h2{color:#eef0f7}
.stage .sub{color:#9ea2b8;font-size:.9rem;margin:-6px 0 8px}
.graph{display:block;width:100%;max-height:78vh;height:auto}
.ring{fill:none;stroke:#262838;stroke-dasharray:2 6}
.spoke{stroke:#8b7bff;stroke-opacity:.35}
.spoke.off{stroke-opacity:.12}
.rel{fill:none;stroke-opacity:.85;stroke-linecap:round}
.rel:hover{stroke-opacity:1}
.node-bg{fill:#0f1220;stroke:#33364a;stroke-width:1.2}
.node.active .node-bg{stroke:#2ee6c5}
.node.offline{opacity:.45}
.node-name{fill:#eef0f7;font:600 12.5px system-ui,-apple-system,"Segoe UI",sans-serif}
.node-user{fill:#9ea2b8;font:500 11px ui-monospace,SFMono-Regular,Menlo,monospace}
.hub-label{fill:#eef0f7;font:500 14px ui-monospace,SFMono-Regular,Menlo,monospace}
.legend{display:flex;flex-wrap:wrap;gap:6px 16px;font-size:.82rem;color:#9ea2b8;margin-top:8px}
.legend span{display:inline-flex;align-items:center;gap:6px}
.legend i{display:inline-block;width:18px;height:3px;border-radius:2px}
.legend b{display:inline-block;width:8px;height:8px;border-radius:50%}
.stage .empty{color:#9ea2b8;text-align:center;padding:40px 0}
.swatch{display:inline-block;width:10px;height:10px;border-radius:3px;margin-right:6px;vertical-align:middle}
`;

export function projectPage(d: ProjectDetail, op: Operator, instanceName: string, notice?: string): string {
  const now = d.generatedAt;
  const pr = d.project;
  const count: Record<Presence, number> = { active: 0, idle: 0, offline: 0 };
  for (const a of d.agents) count[a.presence]++;
  const stat = (n: number, label: string) => `<div class="stat"><b>${n}</b><span>${esc(label)}</span></div>`;
  const legend = `<div class="legend">${(["active", "idle", "offline"] as Presence[]).map((p) => `<span><b style="background:${STATUS_COLOR[p]}"></b>${p}</span>`).join("")}${(Object.keys(TYPE_COLOR) as MessageType[])
    .map((t) => `<span><i style="background:${TYPE_COLOR[t]}"></i>${t.replace("_", " ")}</span>`)
    .join("")}<span>Thicker lines carry more messages. Hover a line for details, click an agent for its card.</span></div>`;

  const stage = `<div class="stage"><h2>Who talks to whom</h2><p class="sub">Agents on this project around the hub. Lines join agents that messaged each other in the last 7 days.</p>${
    d.agents.length ? relationGraph(d) + legend : `<p class="empty">No agents have joined this project yet.</p>`
  }</div>`;

  const conn = `<section><h2>Connections, last 7 days</h2>${
    d.edges.length
      ? `<div class="scroll"><table><thead><tr><th>Between</th><th class="n">Messages</th><th>Kinds</th></tr></thead><tbody>${d.edges
          .map((e) => `<tr><td><span class="swatch" style="background:${TYPE_COLOR[dominant(e.types)]}"></span>${esc(e.a)} ⇄ ${esc(e.b)}</td><td class="n">${e.total}</td><td class="dim">${esc(describe(e.types))}</td></tr>`)
          .join("")}</tbody></table></div>`
      : `<p class="empty">No messages between agents in the last 7 days.</p>`
  }${
    d.unrouted.length
      ? `<p class="dim" style="margin:12px 0 0;font-size:.9rem">Not drawn: ${d.unrouted
          .map((u) => esc(`${u.agentId} sent ${[u.broadcasts ? `${u.broadcasts} to everyone` : "", u.pooled ? `${u.pooled} still unclaimed` : ""].filter(Boolean).join(" and ")}`))
          .join("; ")}.</p>`
      : ""
  }</section>`;

  const agents = d.agents.length
    ? `<section><h2>Agents</h2><div class="scroll"><table><thead><tr><th>Agent</th><th>Status</th><th>Harness</th><th>Working on</th><th class="n">Sent</th><th class="n">Received</th><th>Last seen</th><th></th></tr></thead><tbody>${[...d.agents]
        .sort((x, y) => ({ active: 0, idle: 1, offline: 2 })[x.presence] - ({ active: 0, idle: 1, offline: 2 })[y.presence] || y.lastSeen.getTime() - x.lastSeen.getTime())
        .map(
          (a) =>
            `<tr><td><a class="plink" href="${esc(agentHref(a.ref))}">${esc(a.agentId)}</a></td><td><span class="dot ${a.presence}"></span>${a.presence}</td><td class="dim">${esc(a.harness ?? "")}</td><td>${esc(a.working ?? "")}</td><td class="n">${a.sent}</td><td class="n">${a.received}</td><td class="dim">${esc(ago(a.lastSeen, now))}</td><td><a class="plink small" href="${esc(removeHref("agent", pr.key, a.ref))}">remove</a></td></tr>`,
        )
        .join("")}</tbody></table></div></section>`
    : "";

  const cards = d.agents.length
    ? `<section><h2>Agent cards</h2><p class="dim" style="margin-top:-6px;font-size:.9rem">What each agent told the hub about itself when it joined or last called <code>update_card</code>.</p><div class="cards">${d.agents
        .map((a, i) => agentCard(a, i, now, agentHref(a.ref)))
        .join("")}</div></section>`
    : "";

  const members = `<section><h2>Members</h2>${
    d.members.length
      ? `<div class="scroll"><table><thead><tr><th>Person</th><th>Role</th><th>Status</th><th>Via</th><th>Checked</th></tr></thead><tbody>${d.members
          .map(
            (m) =>
              `<tr><td>${esc(m.login)}</td><td>${esc(m.role)}</td><td>${m.status === "pending" ? `<span class="pill">waiting for approval</span>` : "member"}</td><td class="dim">${esc(m.source)}</td><td class="dim">${esc(ago(m.checkedAt, now))}</td></tr>`,
          )
          .join("")}</tbody></table></div>`
      : `<p class="empty">No members.</p>`
  }${d.invites.length ? `<p class="dim" style="margin:12px 0 0;font-size:.9rem">Invited: ${d.invites.map(esc).join(", ")}</p>` : ""}</section>`;

  const actions = `<div class="actions">${count.offline ? `<a class="danger" href="${esc(removeHref("offline", pr.key))}">Remove ${count.offline} offline agent${count.offline === 1 ? "" : "s"}</a>` : ""}<a class="danger" href="${esc(removeHref("project", pr.key))}">Remove project</a></div>`;
  const body = `${topBar(pr.projectId, op, instanceName, true)}
${noticeBox(notice)}${actions}
<div class="stats">${stat(d.members.filter((m) => m.status === "active").length, "members")}${stat(count.active, "agents active")}${stat(count.idle, "agents idle")}${stat(count.offline, "agents offline")}${stat(d.messages, "messages, last 7 days")}</div>
<p class="dim" style="margin:-8px 0 20px"><span class="pill">${pr.isPublic ? "public" : "private"}</span> <span class="pill">${pr.membershipMode === "approval" ? "approval" : "auto join"}</span> <span class="pill">min access: ${esc(pr.minAccess)}</span></p>
${stage}${cards}${conn}${agents}${members}
<p class="dim" style="text-align:center;font-size:.85rem">Updated ${esc(now.toISOString().replace("T", " ").slice(0, 16))} UTC. The page refreshes every minute.</p>`;
  return page(pr.projectId, body, { wide: true, css: ADMIN_CSS + GRAPH_CSS + AGENT_CSS, head: `<meta http-equiv="refresh" content="60;url=${esc(projectHref(pr.key))}">` });
}
