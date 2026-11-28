import { esc, page } from "../auth/pages.js";
import type { Operator } from "../auth/server.js";
import { presenceOf, type Card, type Presence } from "../messages/card.js";
import type { MessagingService, QueueEntry } from "../messages/service.js";
import type { Agent, Project, Store, Worker } from "../projects/store.js";
import { ADMIN_CSS, ago, projectHref, topBar } from "./admin.js";
import type { AgentRef } from "./admin-actions.js";
import { cardRows, TYPE_COLOR } from "./admin-graph.js";

/**
 * One agent in the admin panel: its whole card, its presence, and its message queue. The queue is routing only (who,
 * to whom, what kind, how old), never subjects or bodies, like the rest of the panel. Its worker, if a launcher started
 * it, shows its state but not the person's task or the worker's replies.
 */

export function agentHref(ref: AgentRef): string {
  return `/admin/agent?${new URLSearchParams({ project: ref.projectKey, user: ref.userId, name: ref.name })}`;
}

export function refOf(a: Pick<Agent, "projectKey" | "userId" | "name">): AgentRef {
  return { projectKey: a.projectKey, userId: a.userId, name: a.name };
}

/** What the remove links lead to: a confirm page, never the removal itself. */
export type RemoveWhat = "agent" | "offline" | "project";

export function removeHref(what: RemoveWhat, projectKey: string, ref?: AgentRef): string {
  const q: Record<string, string> = { what, project: projectKey };
  if (ref) Object.assign(q, { user: ref.userId, name: ref.name });
  return `/admin/remove?${new URLSearchParams(q)}`;
}

/** The action a removal's form token is for: exactly this removal and nothing else. */
export function removeAction(what: RemoveWhat, projectKey: string, ref?: Pick<AgentRef, "userId" | "name">): string {
  return ["remove", what, projectKey, ref?.userId ?? "", ref?.name ?? ""].join("\n");
}

export interface AgentDetail {
  project: Project;
  agent: Agent;
  owner: string;
  presence: Presence;
  inbox: QueueEntry[];
  sent: QueueEntry[];
  workers: Worker[];
  machines: Map<string, string>;
  directives: number;
  generatedAt: Date;
}

export async function agentDetail(
  store: Store,
  messages: MessagingService,
  loginOf: (userId: string) => Promise<string | undefined>,
  ref: AgentRef,
  now: Date,
): Promise<AgentDetail | undefined> {
  const [project, agent] = await Promise.all([store.getProjectByKey(ref.projectKey), store.getAgent(ref.userId, ref.projectKey, ref.name)]);
  if (!project || !agent) return undefined;
  const [owner, queue, workers, viaHooks, viaLauncher] = await Promise.all([
    loginOf(agent.userId),
    messages.queueOf(agent),
    store.listProjectWorkers(ref.projectKey),
    store.queuedDirectives(ref.userId, ref.projectKey, ref.name, "hooks", now),
    store.queuedDirectives(ref.userId, ref.projectKey, ref.name, "launcher", now),
  ]);
  const mine = workers.filter((w) => w.userId === ref.userId && w.agentName === ref.name);
  const machines = new Map<string, string>();
  for (const w of mine) {
    if (!machines.has(w.machineId)) machines.set(w.machineId, (await store.getMachine(w.machineId))?.name ?? w.machineId);
  }
  return {
    project,
    agent,
    owner: owner ?? agent.agentId.split("/")[0]!,
    presence: presenceOf(agent, now),
    inbox: queue.inbox,
    sent: queue.sent,
    workers: mine,
    machines,
    directives: viaHooks.length + viaLauncher.length,
    generatedAt: now,
  };
}

const typePill = (t: QueueEntry["type"]) => `<span class="pill"><span class="swatch" style="background:${TYPE_COLOR[t]}"></span>${esc(t.replace("_", " "))}</span>`;

function queueTable(rows: QueueEntry[], now: Date, inbox: boolean): string {
  if (!rows.length) return `<p class="empty">${inbox ? "Nothing waiting." : "Nothing open."}</p>`;
  return `<div class="scroll"><table><thead><tr><th>Kind</th><th>${inbox ? "From" : "To"}</th>${inbox ? "<th>To</th>" : ""}<th>Status</th><th>Sent</th><th>Expires</th></tr></thead><tbody>${rows
    .map((m) => {
      const status = m.claimedBy ? `claimed by ${esc(m.claimedBy)}` : esc(m.status);
      return `<tr><td>${typePill(m.type)}${m.priority === "high" ? ` <span class="pill warn">high</span>` : ""}${m.isNew ? ` <span class="pill new">new</span>` : ""}</td><td>${esc(inbox ? m.from : m.to)}</td>${inbox ? `<td class="dim">${esc(m.to)}</td>` : ""}<td>${status}</td><td class="dim">${esc(ago(m.createdAt, now))}</td><td class="dim">${esc(until(m.expiresAt, now))}</td></tr>`;
    })
    .join("")}</tbody></table></div>`;
}

export function until(d: Date, now: Date): string {
  const s = Math.round((d.getTime() - now.getTime()) / 1000);
  if (s <= 0) return "now";
  if (s < 3600) return `in ${Math.max(1, Math.round(s / 60))} min`;
  if (s < 48 * 3600) return `in ${Math.round(s / 3600)} h`;
  return `in ${Math.round(s / 86400)} days`;
}

export const AGENT_CSS = `
.grid2{display:grid;grid-template-columns:repeat(auto-fit,minmax(20rem,1fr));gap:20px;margin-bottom:20px}
.grid2 section{margin:0}
dl.kv{display:grid;grid-template-columns:auto 1fr;gap:6px 14px;margin:0;font-size:.92rem}
dl.kv dt{color:var(--muted)}
dl.kv dd{margin:0;word-break:break-word}
.pill.warn{color:#d93a3a}
.pill.new{color:var(--accent)}
.swatch{display:inline-block;width:8px;height:8px;border-radius:2px;margin-right:5px;vertical-align:middle}
.actions{display:flex;flex-wrap:wrap;gap:10px;margin:-6px 0 20px}
a.danger,button.danger{display:inline-flex;width:auto;padding:7px 14px;font-size:.9rem;border-radius:10px;border:1px solid #d93a3a55;color:#d93a3a;background:transparent;text-decoration:none;font-weight:500}
a.danger:hover,button.danger:hover{background:#d93a3a14;border-color:#d93a3a}
button.danger.solid{background:#d93a3a;color:#fff;border-color:#d93a3a}
button.danger.solid:hover{filter:brightness(1.08);background:#d93a3a}
a.quiet{display:inline-flex;padding:7px 14px;font-size:.9rem;border-radius:10px;border:1px solid var(--line);color:var(--fg);text-decoration:none}
a.quiet:hover{border-color:var(--accent)}
.notice{border-left:3px solid var(--ok);background:var(--card);border-radius:0 10px 10px 0;padding:10px 14px;margin-bottom:20px;color:var(--fg)}
.notice.bad{border-color:#d93a3a}
`;

export function noticeBox(notice: string | undefined, bad = false): string {
  return notice ? `<div class="notice${bad ? " bad" : ""}" role="status">${esc(notice)}</div>` : "";
}

export function agentPage(d: AgentDetail, op: Operator, instanceName: string, notice?: string): string {
  const now = d.generatedAt;
  const a = d.agent;
  const card = a.card as Card;
  const ref = refOf(a);
  const presence = `<span class="dot ${d.presence}"></span>${d.presence}`;
  const kv = (rows: [string, string][]) => `<dl class="kv">${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${v}</dd>`).join("")}</dl>`;

  const status = kv([
    ["Presence", presence],
    ["Owner", esc(d.owner)],
    ["Project", `<a class="plink" href="${projectHref(d.project.key)}">${esc(d.project.projectId)}</a>`],
    ["Last seen", esc(ago(a.lastSeen, now))],
    ["Last active", a.lastActive ? esc(ago(a.lastActive, now)) : `<span class="dim">never</span>`],
    ["Handle lease", a.leaseExpiresAt > now ? esc(`ends ${until(a.leaseExpiresAt, now)}`) : `<span class="dim">ended ${esc(ago(a.leaseExpiresAt, now))}</span>`],
    ["Waiting for it", `${d.inbox.length} message${d.inbox.length === 1 ? "" : "s"}${d.inbox.filter((m) => m.isNew).length ? `, ${d.inbox.filter((m) => m.isNew).length} not seen yet` : ""}`],
    ["Directives queued", String(d.directives)],
  ]);

  const workers = d.workers.length
    ? `<div class="scroll"><table><thead><tr><th>Worker</th><th>State</th><th>Machine</th><th>Harness</th><th>Level</th><th>Started</th><th>Updated</th></tr></thead><tbody>${d.workers
        .map(
          (w) =>
            `<tr><td><code>${esc(w.id)}</code></td><td>${esc(w.state)}${w.error ? ` <span class="pill warn">error</span>` : ""}</td><td>${esc(d.machines.get(w.machineId) ?? w.machineId)}</td><td class="dim">${esc(w.harness)}${w.model ? ` · ${esc(w.model)}` : ""}</td><td class="dim">${esc(w.level)}</td><td class="dim">${esc(ago(w.createdAt, now))}</td><td class="dim">${esc(ago(w.updatedAt, now))}</td></tr>`,
        )
        .join("")}</tbody></table></div><p class="dim" style="margin:10px 0 0;font-size:.85rem">The person's task and the worker's replies stay between them and their orchestrator.</p>`
    : `<p class="empty">Not started by a launcher.</p>`;

  const body = `${topBar(a.agentId, op, instanceName, true)}
${noticeBox(notice)}
<div class="actions"><a class="quiet" href="${projectHref(d.project.key)}">Project</a><a class="danger" href="${esc(removeHref("agent", d.project.key, ref))}">Remove this agent</a></div>
<div class="grid2"><section><h2>Status</h2>${status}</section><section><h2>Card</h2>${kv(cardRows(card).map(([k, v]) => [k, v]))}</section></div>
<section><h2>Waiting for it</h2><p class="dim" style="margin-top:-6px;font-size:.9rem">Open messages it would see in its inbox: sent to it, to its owner, to a capability it has, or to everyone. Who and what kind only, never what they say.</p>${queueTable(d.inbox, now, true)}</section>
<section><h2>Sent and still open</h2>${queueTable(d.sent, now, false)}</section>
<section><h2>Worker</h2>${workers}</section>
<p class="dim" style="text-align:center;font-size:.85rem">Updated ${esc(now.toISOString().replace("T", " ").slice(0, 16))} UTC. The page refreshes every minute.</p>`;
  return page(a.agentId, body, { wide: true, css: ADMIN_CSS + AGENT_CSS, head: `<meta http-equiv="refresh" content="60;url=${esc(agentHref(ref))}">` });
}

export interface ConfirmInput {
  what: RemoveWhat;
  title: string;
  /** Plain sentences about what goes, escaped here. */
  lines: string[];
  projectKey: string;
  ref?: AgentRef | undefined;
  token: string;
  /** For a project: the person types this to confirm. */
  typed?: string | undefined;
  back: string;
  error?: string | undefined;
}

/** The confirm page every removal goes through. No refresh, so it waits for the operator. */
export function confirmPage(c: ConfirmInput, op: Operator, instanceName: string): string {
  const hidden = (k: string, v: string) => `<input type="hidden" name="${k}" value="${esc(v)}">`;
  const fields = [hidden("what", c.what), hidden("project", c.projectKey), hidden("token", c.token)];
  if (c.ref) fields.push(hidden("user", c.ref.userId), hidden("name", c.ref.name));
  const typed = c.typed
    ? `<label for="confirm" style="display:block;margin:4px 0 6px">Type <code>${esc(c.typed)}</code> to confirm:</label><input id="confirm" name="confirm" autocomplete="off" spellcheck="false" required style="text-transform:none;letter-spacing:normal;text-align:left;font-size:1rem">`
    : "";
  const body = `${topBar(c.title, op, instanceName, true)}
${noticeBox(c.error, true)}
<section><h2>This can't be undone</h2>${c.lines.map((l) => `<p style="color:var(--fg)">${esc(l)}</p>`).join("")}
<form method="post" action="/admin/remove">${fields.join("")}${typed}<div class="actions" style="margin:16px 0 0"><button class="danger solid" type="submit">${esc(c.title)}</button><a class="quiet" href="${esc(c.back)}">Cancel</a></div></form></section>`;
  return page(c.title, body, { wide: true, css: ADMIN_CSS + AGENT_CSS });
}
