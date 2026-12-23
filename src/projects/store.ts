import type {
  AuditEntry,
  HubEvent,
  InboxQuery,
  Message,
  MessageCondition,
  MessagePatch,
  NewMessage,
} from "../messages/types.js";
import { workerFeedKey } from "../messages/changes.js";
import { CLAIMABLE, OPEN_STATUSES } from "../messages/types.js";
import type { AccessLevel } from "../providers/types.js";

/**
 * Storage interface. v1 ships the in-memory store for tests and local dev;
 * the Postgres store implements the same interface.
 */

export interface User {
  id: string;
  /** Hub handle, used as the user part of agent IDs. Comes from the login token, never from the client. */
  login: string;
  /** Set when the token belongs to a bot client: the bot may only join this project. */
  bot?: { clientId: string; projectKey: string } | undefined;
  /**
   * Set when the token is a worker's own (issued to its launcher for it): it may only join the worker's project, as
   * the worker's agent, and only while the worker runs.
   */
  worker?: WorkerBinding | undefined;
  /**
   * Which endpoint the token is bound to, when it isn't `/mcp`: `orchestrator` for `/mcp/orchestrator` (allowed on the
   * consent page), `launcher` for `/api/launcher/*` (one machine's `agenthub launcher`). A token works only on its own
   * endpoint.
   */
  audience?: Audience | undefined;
  /** The token family, for a launcher token: it identifies the one credential a machine is bound to. */
  familyId?: string | undefined;
}

export type Audience = "orchestrator" | "launcher";

export interface WorkerBinding {
  workerId: string;
  /** Unset for a worker without a project: its token then joins no project and acts as no agent. */
  projectKey?: string | undefined;
  agentName: string;
}

/** A worker's own token's client ID: this prefix and the worker ID. */
export const WORKER_CLIENT_PREFIX = "ahworker_";

/** The states in which a worker runs, and its own token works. */
export const RUNNING_WORKER_STATES: readonly WorkerState[] = ["starting", "working", "waiting_approval", "idle"];

/** A harness the launcher found on a machine. */
export interface MachineHarness {
  /** The harness id, as in `agenthub hooks install`, e.g. claude-code or codex. */
  id: string;
  version?: string | undefined;
  /** The launcher can start workers with it. */
  startable?: boolean | undefined;
}

/**
 * A machine running `agenthub launcher`, connected out to the hub. It's bound to the token family of its own launcher
 * credential: revoking the machine revokes that credential, and nothing else.
 */
export interface Machine {
  id: string;
  userId: string;
  familyId: string;
  /** The machine's host name, as the launcher reported it. */
  name: string;
  os: string;
  harnesses: MachineHarness[];
  /** Projects the machine has a checkout of. Paths stay on the machine. */
  projectKeys: string[];
  /** What its launcher can do, e.g. `start` (start workers). Older launchers report nothing. */
  capabilities?: string[] | undefined;
  createdAt: Date;
  /** Updated on register and on every ping of its stream; online means seen within a few pings. */
  lastSeen: Date;
  revokedAt?: Date | undefined;
}

export type WorkerState = "starting" | "working" | "waiting_approval" | "idle" | "stopped" | "failed";

/** An agent session an orchestrator started on one of its person's machines. */
export interface Worker {
  id: string;
  userId: string;
  machineId: string;
  /** The project it works on; unset when it runs in a folder outside any hub project. */
  projectKey?: string | undefined;
  /**
   * The folder it runs in instead of a worktree, as start_session got it: an absolute path on its machine, or one
   * starting with `~` that the launcher resolves. With a project too, it joins that project from this folder. Unset
   * when it runs in a worktree of its project.
   */
  folder?: string | undefined;
  /** The agent name it joins the project with, chosen by the hub. */
  agentName: string;
  harness: string;
  model?: string | undefined;
  /** What it may do: `read` (no edits, no commands that need approval) or `edit`. */
  level: "read" | "edit";
  state: WorkerState;
  /** The orchestrator's first instruction. */
  task: string;
  /** The worker's last reply, trimmed. */
  reply?: string | undefined;
  /** Its recent activity, oldest first, as its launcher last reported it. */
  activity?: ActivityEntry[] | undefined;
  error?: string | undefined;
  /** The webhook trigger event that started it; such a worker is stopped once its review turn ends. */
  trigger?: TriggerEvent | undefined;
  createdAt: Date;
  updatedAt: Date;
}

/** One line of a worker's recent activity. */
export interface ActivityEntry {
  at: string;
  /** `prompt` (its task), `directive`, `said` (its own text), `tool` (a tool it used), `turn` (a turn ended). */
  kind: "prompt" | "directive" | "said" | "tool" | "turn";
  text: string;
  /** Its number in the worker's log, from 1, so a long log can be read a page at a time. */
  n?: number;
}

/** Something the hub asks a machine's launcher to do. Sent until the launcher acknowledges it, or it expires. */
export interface LauncherCommand {
  id: string;
  machineId: string;
  workerId: string;
  kind: "start" | "stop" | "directive" | "approval";
  payload: Record<string, unknown>;
  createdAt: Date;
  expiresAt: Date;
  ackedAt?: Date | undefined;
}

export type TriggerEvent = "push_main" | "pr_opened";

/** A person's choice to have a read-only worker started on one project when the code host reports an event. */
export interface Trigger {
  userId: string;
  projectKey: string;
  event: TriggerEvent;
  harness: string;
  machineId?: string | undefined;
  model?: string | undefined;
  /** Also for pull requests from forks (off by default: their code and text come from outside the repo). */
  includeForks: boolean;
  createdAt: Date;
  lastFiredAt?: Date | undefined;
  /** Why the last try didn't start a worker, if it didn't. */
  lastError?: string | undefined;
  /** The worker it last started, to follow with worker_status. */
  lastWorkerId?: string | undefined;
}

/** A person's choice to have a worker started for requests on one project while none of their agents is online. */
export interface AutoStart {
  userId: string;
  projectKey: string;
  harness: string;
  /** A fixed machine; else any of theirs that's online, can start the harness and has a checkout. */
  machineId?: string | undefined;
  model?: string | undefined;
  createdAt: Date;
  lastStartedAt?: Date | undefined;
  /** Why the last try didn't start a worker, if it didn't. */
  lastError?: string | undefined;
}

/** A note in a project's shared memory: written on purpose, signed, read as data. */
export interface ProjectNote {
  id: string;
  projectKey: string;
  authorUserId: string;
  /** Who wrote it: an agent ID (`alice/shop/main`) or a person from their dashboard (`@alice`). */
  author: string;
  text: string;
  createdAt: Date;
}

/** Feedback or a problem report about the hub itself, for the hub's operators. */
export interface Feedback {
  id: string;
  userId: string;
  kind: "feedback" | "issue";
  message: string;
  /** Optional context the sender gave: harness, version, OS, steps to reproduce. */
  details: Record<string, string>;
  projectKey?: string | undefined;
  agentId?: string | undefined;
  via: "agent" | "orchestrator" | "cli" | "dashboard";
  createdAt: Date;
}

/** `withdrawn`: closed without the person's answer, because the worker no longer needed it (answered in the Claude app, or its turn ended). */
export type ApprovalState = "pending" | "allowed" | "denied" | "expired" | "withdrawn";

/** A worker's permission prompt, forwarded to its person. No answer by the deadline means no. */
export interface Approval {
  id: string;
  userId: string;
  workerId: string;
  /** The tool it wants to use, e.g. Bash. */
  tool: string;
  /** What it wants to do: the harness's description and the tool's input, trimmed. */
  summary: string;
  state: ApprovalState;
  createdAt: Date;
  deadline: Date;
  answeredAt?: Date | undefined;
}

/**
 * Something that happened to one of a person's workers, once: a finished turn (`replied`, on its move into idle), a
 * permission prompt (`needs_approval`, with the approval's ID), one it withdrew before the person answered
 * (`approval_closed`, with the same ID), or its end (`stopped`, `failed`). `seq` is one sequence
 * for everyone, so a person's events are read in order after a cursor.
 */
export interface WorkerLogEvent {
  seq: number;
  userId: string;
  workerId: string;
  kind: "replied" | "needs_approval" | "approval_closed" | "stopped" | "failed";
  approvalId?: string | undefined;
  createdAt: Date;
}

export type DirectiveState = "queued" | "delivered" | "done" | "failed" | "expired";

/**
 * The person's own instruction, sent through their orchestrator into one of their sessions. Unlike a message from
 * another agent, the session reads it as a prompt.
 */
export interface Directive {
  id: string;
  userId: string;
  /** The target's project; unset for a worker that runs outside any hub project. */
  projectKey?: string | undefined;
  /** The target agent's name in the project; with `userId`, it names one of the person's agents. */
  agentName: string;
  /** Set when the target is a worker: its launcher delivers it. */
  workerId?: string | undefined;
  via: "launcher" | "hooks";
  text: string;
  state: DirectiveState;
  /** The session's answer, when its launcher can tell (workers). */
  reply?: string | undefined;
  error?: string | undefined;
  createdAt: Date;
  updatedAt: Date;
  expiresAt: Date;
}

export interface LinkedAccount {
  userId: string;
  instanceId: string;
  providerUserId: string;
  /** Decrypted code-host access token. Never leaves the hub. */
  accessToken: string;
  /** Code-host refresh token, for hosts whose access tokens expire (GitHub Apps, GitLab). */
  refreshToken?: string | undefined;
  expiresAt?: Date | undefined;
  scopes?: string[] | undefined;
}

export type MembershipMode = "auto" | "approval";

/**
 * Why a handle stopped working: a newer join took the name, the agent left, repo access was lost, or the hub's
 * operator removed the agent (or its project).
 */
export type RetiredReason = "replaced" | "left" | "revoked" | "removed";

/** What removing a project took with it. */
export interface RemovedProject {
  project: Project;
  agents: Agent[];
}

export interface Project {
  /** Stable internal key: `<instanceId>:<externalRepoId>`. Survives renames and transfers. */
  key: string;
  /** Current canonical project ID, e.g. `github.com/acme/shop`. */
  projectId: string;
  instanceId: string;
  externalId: string;
  /** Every project ID this repo has been known by; old ones keep resolving after a rename. */
  aliases: string[];
  isPublic: boolean;
  membershipMode: MembershipMode;
  /** Minimum repo access for joining without an invite. Ignored (always write) on public repos. */
  minAccess: Exclude<AccessLevel, "none" | "admin">;
  createdAt: Date;
}

export interface Membership {
  userId: string;
  projectKey: string;
  role: "member" | "admin";
  /** `bot`: a bot client's membership, created by a project admin; not re-checked against the code host. */
  source: "repo-access" | "invite" | "bot";
  status: "active" | "pending";
  checkedAt: Date;
}

export interface Agent {
  userId: string;
  projectKey: string;
  name: string;
  agentId: string;
  handle: string;
  leaseExpiresAt: Date;
  card: Record<string, unknown>;
  /** The last sign of life from the agent's session: any call, a hook, or a session keepalive. */
  lastSeen: Date;
  /** The last time the agent did something: a hub call, a prompt or a tool call. Unset on older rows. */
  lastActive?: Date | undefined;
  /** Set by the harness (e.g. when a turn ends); any tool call clears it. */
  idle?: boolean | undefined;
  /** True once `agent_left` was published for this agent going quiet. */
  offlineNotified?: boolean | undefined;
  /** Last event seq this agent was shown. */
  eventCursor?: number | undefined;
  /** Last message seq this agent was shown. */
  messageCursor?: number | undefined;
}

/** What a live agent's own calls change. Fields left out keep their value, so calls that overlap don't undo each other. */
export interface AgentPatch {
  leaseExpiresAt?: Date;
  lastSeen?: Date;
  lastActive?: Date;
  idle?: boolean;
  offlineNotified?: boolean;
  /** Cursors only move forward: a lower one is ignored. */
  eventCursor?: number;
  messageCursor?: number;
  /** Card fields to set; the others stay. */
  card?: Record<string, unknown>;
}

/** A message's routing only: the admin panel draws who talks to whom, never what they said. */
export type Traffic = Pick<Message, "fromAgentId" | "toKind" | "toValue" | "claimedBy" | "type" | "status" | "createdAt">;

export interface Store {
  getLinkedAccount(userId: string, instanceId: string): Promise<LinkedAccount | undefined>;
  putLinkedAccount(a: LinkedAccount): Promise<void>;
  listLinkedAccounts(userId: string): Promise<LinkedAccount[]>;

  getProjectByKey(key: string): Promise<Project | undefined>;
  /** The project at a path, or once there. When a new repo took over a renamed one's path, the one there now. */
  getProjectByAlias(projectId: string): Promise<Project | undefined>;
  /** Writes the whole project. For a project that exists, use the two updates below: each leaves the other's fields alone. */
  upsertProject(p: Project): Promise<void>;
  /**
   * Records where the code host says the repo is now and whether it's public. The path becomes this project's alone:
   * another one that had it was renamed or deleted. Undefined when there's no such project.
   */
  updateProjectRepo(key: string, projectId: string, isPublic: boolean): Promise<Project | undefined>;
  /** Changes who may join. Undefined when there's no such project. */
  updateProjectSettings(key: string, change: Partial<Pick<Project, "membershipMode" | "minAccess">>): Promise<Project | undefined>;
  /** Every project on the hub, oldest first. For the operator's admin panel. */
  listProjects(): Promise<Project[]>;

  getMembership(userId: string, projectKey: string): Promise<Membership | undefined>;
  putMembership(m: Membership): Promise<void>;
  hasInvite(projectKey: string, login: string): Promise<boolean>;
  /** The same, only for an invite from before invites kept the exact username (see `isInvited`). */
  hasOldInvite(projectKey: string, login: string): Promise<boolean>;
  /** Stores the exact username; one stored before exact matching becomes exact. */
  addInvite(projectKey: string, login: string): Promise<void>;
  deleteInvite(projectKey: string, login: string): Promise<void>;
  listInvites(projectKey: string): Promise<string[]>;
  /** Every membership on the project, pending ones included. */
  listProjectMemberships(projectKey: string): Promise<Membership[]>;
  deleteMembership(userId: string, projectKey: string): Promise<void>;
  /** Active memberships last checked before `before`, oldest first. */
  listStaleMemberships(before: Date, limit: number): Promise<Membership[]>;

  getAgent(userId: string, projectKey: string, name: string): Promise<Agent | undefined>;
  getAgentByHandle(handle: string): Promise<Agent | undefined>;
  /** Places an agent on a project, for a join. Everything else goes through `updateAgent`, which can't bring one back. */
  putAgent(a: Agent): Promise<void>;
  /** Changes a live agent; undefined, and nothing written, when no agent has this handle any more. */
  updateAgent(handle: string, patch: AgentPatch): Promise<Agent | undefined>;
  /** Marks a handle as replaced by a newer join with the same name. */
  retireHandle(handle: string, reason: RetiredReason): Promise<void>;
  handleRetiredReason(handle: string): Promise<RetiredReason | undefined>;
  deleteAgent(handle: string): Promise<void>;
  /**
   * Removes one agent for good, in one step: its handle is retired as `removed` and the agent is deleted. Returns the
   * agent, or undefined when there's none by that name.
   */
  removeAgent(userId: string, projectKey: string, name: string): Promise<Agent | undefined>;
  /**
   * Removes a project and everything on it, in one step: every agent's handle is retired as `removed`, and its
   * memberships, invites, agents, messages, events, bot clients, directives, auto-start settings and finished workers
   * are deleted. Workers still running are left for their launcher to stop. Returns what was removed, or undefined
   * when there's no such project.
   */
  removeProject(key: string): Promise<RemovedProject | undefined>;
  listAgents(projectKey: string): Promise<Agent[]>;
  listAgentsByUser(userId: string): Promise<Agent[]>;
  /** Marks agents not seen since `before` as offline (`offlineNotified`), each once, and returns them. */
  markStaleAgents(before: Date): Promise<Agent[]>;
  listMemberships(userId: string): Promise<Membership[]>;

  getMachine(id: string): Promise<Machine | undefined>;
  /** Inserts or updates a machine. Never clears `revokedAt`: once revoked, a machine stays revoked. */
  putMachine(m: Machine): Promise<void>;
  /**
   * Renews a machine's last-seen time, only while it isn't revoked and is bound to `familyId`. Returns the machine,
   * or undefined when it isn't. One conditional write, so a ping can't race a revoke or a rebind.
   */
  touchMachine(id: string, familyId: string, at: Date): Promise<Machine | undefined>;
  /** Marks a machine revoked (keeping an earlier time), and returns it. */
  revokeMachine(id: string, at: Date): Promise<Machine | undefined>;
  /** A user's machines, revoked ones included, newest first. */
  listMachines(userId: string): Promise<Machine[]>;

  getWorker(id: string): Promise<Worker | undefined>;
  putWorker(w: Worker): Promise<void>;
  /** Changes a worker that's in one of the states `from`, at once: undefined, and no change, when it isn't. */
  updateWorker(id: string, from: readonly WorkerState[], patch: Partial<Pick<Worker, "state" | "reply" | "error">>, at: Date): Promise<Worker | undefined>;
  /** A user's workers, newest first, at most `limit`. */
  listWorkers(userId: string, limit: number): Promise<Worker[]>;
  listMachineWorkers(machineId: string): Promise<Worker[]>;
  /** A project's workers, newest first. */
  listProjectWorkers(projectKey: string): Promise<Worker[]>;
  /** Replaces a worker's recent activity. */
  setWorkerActivity(id: string, activity: ActivityEntry[]): Promise<void>;
  /**
   * Adds numbered entries to a worker's log: only those after the last number it has (a report sent twice adds
   * nothing), keeping the last `keep`. In one step, so two reports can't interleave.
   */
  appendWorkerActivity(id: string, entries: ActivityEntry[], keep: number): Promise<void>;
  /** Queues a command; signals the machine's stream (`machine:<id>`) on every hub instance. */
  insertCommand(c: LauncherCommand): Promise<void>;
  /** Commands for a machine that aren't acknowledged or expired, oldest first. */
  pendingCommands(machineId: string, now: Date): Promise<LauncherCommand[]>;
  ackCommand(machineId: string, id: string, at: Date): Promise<LauncherCommand | undefined>;
  /** Unacknowledged commands past their expiry, which are then marked acknowledged so they're returned once. */
  takeExpiredCommands(now: Date): Promise<LauncherCommand[]>;

  /** Stores a new directive; signals its project, so the target's stream picks it up. */
  insertDirective(d: Directive): Promise<void>;
  getDirective(id: string): Promise<Directive | undefined>;
  /** Changes a directive's state, only from one of `from`. Returns it, or undefined when it wasn't in one. */
  updateDirective(id: string, from: DirectiveState[], patch: Partial<Pick<Directive, "state" | "reply" | "error">>, at: Date): Promise<Directive | undefined>;
  /** Queued directives for one agent, to be delivered by `via`, oldest first. */
  queuedDirectives(userId: string, projectKey: string, agentName: string, via: Directive["via"], now: Date): Promise<Directive[]>;
  /** Marks queued and delivered directives past their expiry as expired. */
  expireDirectives(now: Date): Promise<void>;
  getAutoStart(userId: string, projectKey: string): Promise<AutoStart | undefined>;
  putAutoStart(a: AutoStart): Promise<void>;
  deleteAutoStart(userId: string, projectKey: string): Promise<void>;
  listAutoStarts(userId: string): Promise<AutoStart[]>;
  putTrigger(t: Trigger): Promise<void>;
  deleteTrigger(userId: string, projectKey: string, event: TriggerEvent): Promise<void>;
  listTriggers(userId: string): Promise<Trigger[]>;
  /** Everyone's triggers for one event on one project. */
  listProjectTriggers(projectKey: string, event: TriggerEvent): Promise<Trigger[]>;
  /** Records a webhook delivery; false when it was recorded before (a redelivery). */
  recordDelivery(id: string, at: Date): Promise<boolean>;
  purgeDeliveries(before: Date): Promise<void>;
  insertNote(n: ProjectNote): Promise<void>;
  getNote(id: string): Promise<ProjectNote | undefined>;
  /** A project's notes, newest first: at most `limit`, older than `before` when given, containing `query` (any case). */
  listNotes(projectKey: string, opts: { limit: number; before?: Date | undefined; query?: string | undefined }): Promise<ProjectNote[]>;
  countNotes(projectKey: string): Promise<number>;
  deleteNote(id: string): Promise<boolean>;
  insertFeedback(f: Feedback): Promise<void>;
  /** The newest feedback first, at most `limit`. */
  listFeedback(limit: number): Promise<Feedback[]>;
  /** Deletes feedback older than `before`. */
  purgeFeedback(before: Date): Promise<void>;
  insertApproval(a: Approval): Promise<void>;
  getApproval(id: string): Promise<Approval | undefined>;
  /** Answers a pending approval, once. Returns it, or undefined when it wasn't pending. */
  answerApproval(id: string, state: Exclude<ApprovalState, "pending">, at: Date): Promise<Approval | undefined>;
  /** A user's pending approvals, oldest first. */
  pendingApprovals(userId: string): Promise<Approval[]>;
  /** Marks pending approvals past their deadline as expired, and returns them. */
  expireApprovals(now: Date): Promise<Approval[]>;
  /** Marks a worker's pending approvals expired, when it has ended. */
  closeWorkerApprovals(workerId: string, at: Date): Promise<void>;
  /** Logs something that happened to a worker, with the next `seq`. */
  addWorkerEvent(e: Omit<WorkerLogEvent, "seq">): Promise<WorkerLogEvent>;
  /** A person's worker events after `afterSeq`, oldest first, at most `limit`. */
  listWorkerEvents(userId: string, afterSeq: number, limit: number): Promise<WorkerLogEvent[]>;
  /** The person's last event seq created before `at`; 0 when there is none. */
  workerEventSeqBefore(userId: string, at: Date): Promise<number>;
  /**
   * Deletes finished orchestration records last changed before `before`: closed directives, stopped or failed workers
   * (their texts and replies with them), handled commands and worker events. The audit log keeps what happened,
   * without the texts.
   */
  purgeOrchestration(before: Date): Promise<void>;

  insertMessage(m: NewMessage): Promise<Message>;
  getMessage(id: string): Promise<Message | undefined>;
  /** Applies the patch only if the message still matches the condition; returns the updated message. */
  updateMessage(id: string, cond: MessageCondition, patch: MessagePatch): Promise<Message | undefined>;
  /** Open messages in the project whose address could match this agent, except its own and its person's, oldest first. */
  listInbox(projectKey: string, q: InboxQuery): Promise<Message[]>;
  /** Open messages this agent sent. */
  listSent(projectKey: string, fromAgentId: string): Promise<Message[]>;
  listThread(threadId: string): Promise<Message[]>;
  /** Who sent what to whom in a project since `since`, newest first, without subjects or bodies. For the admin panel. */
  listTraffic(projectKey: string, since: Date, limit: number): Promise<Traffic[]>;
  /** Closes a message with its reply to the sender: both are stored, or neither. Undefined if it no longer matches. */
  closeMessage(id: string, cond: MessageCondition, patch: MessagePatch, reply: NewMessage): Promise<{ message: Message; reply: Message } | undefined>;
  /** Marks open fyis and replies past their expiry as expired, and returns how many. Requests need `closeMessage`. */
  expireMessages(now: Date): Promise<number>;
  /** Open requests past their expiry, whose senders are still to be told, oldest first. */
  listExpiredRequests(now: Date, limit: number): Promise<Message[]>;
  /**
   * An agent left: its open direct messages go to its person instead (as if sent to `@owner`), and requests it had
   * claimed go back to the pool, so nothing waits on an agent that's gone. They're new to whoever gets them now, in the
   * order they were sent. Returns how many messages changed.
   */
  handOverMessages(projectKey: string, agentId: string, owner: string): Promise<number>;
  /**
   * One agent's messages, any status, newest first: those it sent, those sent to it or to its person, and those it
   * claimed. `beforeSeq` pages back.
   */
  listAgentMessages(projectKey: string, agentId: string, owner: string, beforeSeq: number | undefined, limit: number): Promise<Message[]>;
  /** The directives sent to one agent, newest first. */
  listAgentDirectives(userId: string, projectKey: string, agentName: string, limit: number): Promise<Directive[]>;
  addEvent(e: Omit<HubEvent, "seq">): Promise<HubEvent>;
  listEvents(projectKey: string, afterSeq: number, limit: number): Promise<HubEvent[]>;
  audit(entry: AuditEntry): Promise<void>;
  /** Deletes closed messages, events and agents older than `before`. */
  purgeMessaging(before: Date): Promise<void>;
}

/** Plain-object match for an update condition. Shared by the memory store and its tests. */
export function matchesCondition(m: Message, cond: MessageCondition): boolean {
  if (!cond.statuses.includes(m.status)) return false;
  if (cond.claimedBy !== undefined && m.claimedBy !== cond.claimedBy) return false;
  if (cond.declines !== undefined && m.declinedBy.length !== cond.declines) return false;
  if (cond.claimExpiredBefore && !(m.claimExpiresAt && m.claimExpiresAt <= cond.claimExpiredBefore)) return false;
  return true;
}

export function applyPatch(m: Message, patch: MessagePatch): Message {
  const out: Message = { ...m, declinedBy: [...m.declinedBy] };
  if (patch.status) out.status = patch.status;
  if (patch.claimedBy !== undefined) out.claimedBy = patch.claimedBy ?? undefined;
  if (patch.claimedByUserId !== undefined) out.claimedByUserId = patch.claimedByUserId ?? undefined;
  if (patch.claimExpiresAt !== undefined) out.claimExpiresAt = patch.claimExpiresAt ?? undefined;
  if (patch.declinedBy) out.declinedBy = [...patch.declinedBy];
  if (patch.result !== undefined) out.result = patch.result;
  if (patch.closedAt) out.closedAt = patch.closedAt;
  return out;
}

export function addressMatches(m: Message, q: InboxQuery): boolean {
  switch (m.toKind) {
    case "agent":
      return m.toValue === q.agentId;
    case "user":
      return m.toValue === q.owner;
    case "cap":
      return q.caps.includes(m.toValue);
    case "all":
      return true;
  }
}

export class MemoryStore implements Store {
  /** Called after a new message or event is stored; Postgres does this with a trigger. */
  onChange: ((projectKey: string) => void) | undefined;
  linked = new Map<string, LinkedAccount>();
  projects = new Map<string, Project>();
  memberships = new Map<string, Membership>();
  invites = new Set<string>();
  /** The keys of `invites` from before they kept the exact username. */
  private oldInvites = new Set<string>();
  agents = new Map<string, Agent>();
  machines = new Map<string, Machine>();
  workers = new Map<string, Worker>();
  directives = new Map<string, Directive>();
  approvals = new Map<string, Approval>();
  workerEvents: WorkerLogEvent[] = [];
  private workerSeq = 0;
  feedback: Feedback[] = [];
  notes = new Map<string, ProjectNote>();
  autoStarts = new Map<string, AutoStart>();
  triggers = new Map<string, Trigger>();
  deliveries = new Map<string, Date>();
  commands = new Map<string, LauncherCommand>();
  retired = new Map<string, RetiredReason>();
  messages = new Map<string, Message>();
  events: HubEvent[] = [];
  auditLog: AuditEntry[] = [];
  private seq = 0;

  addLinkedAccount(a: LinkedAccount) {
    this.linked.set(`${a.userId}|${a.instanceId}`, a);
  }
  async addInvite(projectKey: string, login: string) {
    this.invites.add(`${projectKey}|${login}`);
    this.oldInvites.delete(`${projectKey}|${login}`);
  }
  /** An invite as hubs stored it before exact matching, for tests. */
  addOldInvite(projectKey: string, login: string) {
    this.invites.add(`${projectKey}|${login}`);
    this.oldInvites.add(`${projectKey}|${login}`);
  }
  async deleteInvite(projectKey: string, login: string) {
    this.invites.delete(`${projectKey}|${login}`);
    this.oldInvites.delete(`${projectKey}|${login}`);
  }
  async listInvites(projectKey: string) {
    return [...this.invites].filter((k) => k.startsWith(`${projectKey}|`)).map((k) => k.slice(projectKey.length + 1));
  }
  async listProjectMemberships(projectKey: string) {
    return [...this.memberships.values()].filter((m) => m.projectKey === projectKey);
  }

  async getLinkedAccount(userId: string, instanceId: string) {
    return this.linked.get(`${userId}|${instanceId}`);
  }
  async putLinkedAccount(a: LinkedAccount) {
    this.addLinkedAccount(a);
  }
  async listLinkedAccounts(userId: string) {
    return [...this.linked.values()].filter((a) => a.userId === userId);
  }
  async getProjectByKey(key: string) {
    return this.projects.get(key);
  }
  async getProjectByAlias(projectId: string) {
    const now = (p: Project) => (p.projectId === projectId ? 1 : 0);
    return [...this.projects.values()].filter((p) => p.aliases.includes(projectId)).sort((a, b) => now(b) - now(a) || b.createdAt.getTime() - a.createdAt.getTime())[0];
  }
  async upsertProject(p: Project) {
    this.projects.set(p.key, { ...p, aliases: [...p.aliases] });
  }
  async updateProjectRepo(key: string, projectId: string, isPublic: boolean) {
    const p = this.projects.get(key);
    if (!p) return undefined;
    for (const [k, o] of this.projects) if (k !== key && o.aliases.includes(projectId)) this.projects.set(k, { ...o, aliases: o.aliases.filter((a) => a !== projectId) });
    const next = { ...p, projectId, isPublic, aliases: p.aliases.includes(projectId) ? p.aliases : [...p.aliases, projectId] };
    this.projects.set(key, next);
    return next;
  }
  async updateProjectSettings(key: string, change: Partial<Pick<Project, "membershipMode" | "minAccess">>) {
    const p = this.projects.get(key);
    if (!p) return undefined;
    const next = { ...p, membershipMode: change.membershipMode ?? p.membershipMode, minAccess: change.minAccess ?? p.minAccess };
    this.projects.set(key, next);
    return next;
  }
  async listProjects() {
    return [...this.projects.values()].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  }
  async getMembership(userId: string, projectKey: string) {
    return this.memberships.get(`${userId}|${projectKey}`);
  }
  async putMembership(m: Membership) {
    this.memberships.set(`${m.userId}|${m.projectKey}`, m);
  }
  async hasInvite(projectKey: string, login: string) {
    return this.invites.has(`${projectKey}|${login}`);
  }
  async hasOldInvite(projectKey: string, login: string) {
    return this.oldInvites.has(`${projectKey}|${login}`);
  }
  async deleteMembership(userId: string, projectKey: string) {
    this.memberships.delete(`${userId}|${projectKey}`);
  }
  async listStaleMemberships(before: Date, limit: number) {
    return [...this.memberships.values()]
      .filter((m) => m.status === "active" && m.source !== "bot" && m.checkedAt < before)
      .sort((a, b) => a.checkedAt.getTime() - b.checkedAt.getTime())
      .slice(0, limit);
  }
  async getAgent(userId: string, projectKey: string, name: string) {
    return this.agents.get(`${userId}|${projectKey}|${name}`);
  }
  async getAgentByHandle(handle: string) {
    for (const a of this.agents.values()) if (a.handle === handle) return a;
    return undefined;
  }
  async putAgent(a: Agent) {
    this.agents.set(`${a.userId}|${a.projectKey}|${a.name}`, a);
  }
  async updateAgent(handle: string, patch: AgentPatch) {
    // Read and written with nothing awaited between, so calls that overlap don't undo each other.
    const a = [...this.agents.values()].find((x) => x.handle === handle);
    if (!a) return undefined;
    const given = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
    const next: Agent = { ...a, ...given, card: { ...a.card, ...patch.card } };
    for (const k of ["eventCursor", "messageCursor"] as const) if (patch[k] !== undefined) next[k] = Math.max(a[k] ?? 0, patch[k]);
    await this.putAgent(next);
    return next;
  }
  async retireHandle(handle: string, reason: RetiredReason) {
    this.retired.set(handle, reason);
  }
  async handleRetiredReason(handle: string) {
    return this.retired.get(handle);
  }
  async deleteAgent(handle: string) {
    for (const [k, a] of this.agents) if (a.handle === handle) this.agents.delete(k);
  }
  async removeAgent(userId: string, projectKey: string, name: string) {
    const key = `${userId}|${projectKey}|${name}`;
    const a = this.agents.get(key);
    if (!a) return undefined;
    this.retired.set(a.handle, "removed");
    this.agents.delete(key);
    return { ...a };
  }
  async removeProject(key: string) {
    const project = this.projects.get(key);
    if (!project) return undefined;
    const agents = [...this.agents.values()].filter((a) => a.projectKey === key);
    for (const a of agents) {
      this.retired.set(a.handle, "removed");
      this.agents.delete(`${a.userId}|${a.projectKey}|${a.name}`);
    }
    for (const [k, m] of this.memberships) if (m.projectKey === key) this.memberships.delete(k);
    for (const set of [this.invites, this.oldInvites]) for (const k of set) if (k.startsWith(`${key}|`)) set.delete(k);
    for (const [id, m] of this.messages) if (m.projectKey === key) this.messages.delete(id);
    this.events = this.events.filter((e) => e.projectKey !== key);
    const finished = (id: string | undefined) => !id || ["stopped", "failed"].includes(this.workers.get(id)?.state ?? "stopped");
    for (const [id, d] of this.directives) if (d.projectKey === key && finished(d.workerId)) this.directives.delete(id);
    for (const [k, a] of this.autoStarts) if (a.projectKey === key) this.autoStarts.delete(k);
    for (const [id, n] of this.notes) if (n.projectKey === key) this.notes.delete(id);
    for (const [k, t] of this.triggers) if (t.projectKey === key) this.triggers.delete(k);
    for (const [id, w] of this.workers) {
      if (w.projectKey !== key || !["stopped", "failed"].includes(w.state)) continue;
      this.workers.delete(id);
      for (const [aid, a] of this.approvals) if (a.workerId === id) this.approvals.delete(aid);
      for (const [cid, c] of this.commands) if (c.workerId === id) this.commands.delete(cid);
    }
    this.projects.delete(key);
    return { project: { ...project }, agents: agents.map((a) => ({ ...a })) };
  }
  async listAgents(projectKey: string) {
    return [...this.agents.values()].filter((a) => a.projectKey === projectKey);
  }
  async listAgentsByUser(userId: string) {
    return [...this.agents.values()].filter((a) => a.userId === userId);
  }
  async markStaleAgents(before: Date) {
    const stale = [...this.agents.values()].filter((a) => a.lastSeen < before && !a.offlineNotified).map((a) => ({ ...a, offlineNotified: true }));
    for (const a of stale) await this.putAgent(a);
    return stale;
  }
  async listMemberships(userId: string) {
    return [...this.memberships.values()].filter((m) => m.userId === userId);
  }
  async getMachine(id: string) {
    const m = this.machines.get(id);
    return m && { ...m, harnesses: [...m.harnesses], projectKeys: [...m.projectKeys], capabilities: [...(m.capabilities ?? [])] };
  }
  async putMachine(m: Machine) {
    const revokedAt = this.machines.get(m.id)?.revokedAt ?? m.revokedAt;
    this.machines.set(m.id, { ...m, harnesses: [...m.harnesses], projectKeys: [...m.projectKeys], revokedAt });
  }
  async touchMachine(id: string, familyId: string, at: Date) {
    const m = this.machines.get(id);
    if (!m || m.revokedAt || m.familyId !== familyId) return undefined;
    m.lastSeen = at;
    return this.getMachine(id);
  }
  async revokeMachine(id: string, at: Date) {
    const m = this.machines.get(id);
    if (!m) return undefined;
    m.revokedAt ??= at;
    return this.getMachine(id);
  }
  async getWorker(id: string) {
    const w = this.workers.get(id);
    return w && { ...w };
  }
  async putWorker(w: Worker) {
    // Like Postgres: activity is set on its own, and a write from a stale copy keeps it.
    const old = this.workers.get(w.id);
    // Like Postgres, a re-put keeps what the worker started with: its trigger, project and folder.
    this.workers.set(w.id, { ...w, activity: old?.activity ?? w.activity, trigger: old ? old.trigger : w.trigger, projectKey: old ? old.projectKey : w.projectKey, folder: old ? old.folder : w.folder });
  }
  async listWorkers(userId: string, limit: number) {
    return [...this.workers.values()]
      .filter((w) => w.userId === userId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, limit)
      .map((w) => ({ ...w }));
  }
  async listProjectWorkers(projectKey: string) {
    return [...this.workers.values()]
      .filter((w) => w.projectKey === projectKey)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .map((w) => ({ ...w }));
  }
  async setWorkerActivity(id: string, activity: ActivityEntry[]) {
    const w = this.workers.get(id);
    if (w) w.activity = activity.map((e) => ({ ...e }));
  }
  async appendWorkerActivity(id: string, entries: ActivityEntry[], keep: number) {
    const w = this.workers.get(id);
    if (!w) return;
    w.activity = mergeActivity(w.activity ?? [], entries, keep);
  }
  async listAgentMessages(projectKey: string, agentId: string, owner: string, beforeSeq: number | undefined, limit: number) {
    return [...this.messages.values()]
      .filter((m) => m.projectKey === projectKey && (beforeSeq === undefined || m.seq < beforeSeq))
      .filter((m) => m.fromAgentId === agentId || (m.toKind === "agent" && m.toValue === agentId) || (m.toKind === "user" && m.toValue === owner) || m.claimedBy === agentId)
      .sort((a, b) => b.seq - a.seq)
      .slice(0, limit)
      .map((m) => ({ ...m }));
  }
  async listAgentDirectives(userId: string, projectKey: string, agentName: string, limit: number) {
    return [...this.directives.values()]
      .filter((d) => d.userId === userId && d.projectKey === projectKey && d.agentName === agentName)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, limit)
      .map((d) => ({ ...d }));
  }
  async updateWorker(id: string, from: readonly WorkerState[], patch: Partial<Pick<Worker, "state" | "reply" | "error">>, at: Date) {
    const w = this.workers.get(id);
    if (!w || !from.includes(w.state)) return undefined;
    Object.assign(w, patch, { updatedAt: at });
    return { ...w };
  }
  async listMachineWorkers(machineId: string) {
    return [...this.workers.values()].filter((w) => w.machineId === machineId).map((w) => ({ ...w }));
  }
  async insertCommand(c: LauncherCommand) {
    this.commands.set(c.id, { ...c });
    this.onChange?.(`machine:${c.machineId}`);
  }
  async pendingCommands(machineId: string, now: Date) {
    return [...this.commands.values()]
      .filter((c) => c.machineId === machineId && !c.ackedAt && c.expiresAt > now)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .map((c) => ({ ...c }));
  }
  async ackCommand(machineId: string, id: string, at: Date) {
    const c = this.commands.get(id);
    if (!c || c.machineId !== machineId) return undefined;
    c.ackedAt ??= at;
    return { ...c };
  }
  async takeExpiredCommands(now: Date) {
    const out = [];
    for (const c of this.commands.values()) {
      if (c.ackedAt || c.expiresAt > now) continue;
      c.ackedAt = now;
      out.push({ ...c });
    }
    return out;
  }
  async insertDirective(d: Directive) {
    this.directives.set(d.id, { ...d });
    if (d.projectKey) this.onChange?.(d.projectKey);
  }
  async getDirective(id: string) {
    const d = this.directives.get(id);
    return d && { ...d };
  }
  async updateDirective(id: string, from: DirectiveState[], patch: Partial<Pick<Directive, "state" | "reply" | "error">>, at: Date) {
    const d = this.directives.get(id);
    if (!d || !from.includes(d.state)) return undefined;
    Object.assign(d, patch, { updatedAt: at });
    return { ...d };
  }
  async queuedDirectives(userId: string, projectKey: string, agentName: string, via: Directive["via"], now: Date) {
    return [...this.directives.values()]
      .filter((d) => d.userId === userId && d.projectKey === projectKey && d.agentName === agentName && d.via === via && d.state === "queued" && d.expiresAt > now)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .map((d) => ({ ...d }));
  }
  async expireDirectives(now: Date) {
    for (const d of this.directives.values()) if ((d.state === "queued" || d.state === "delivered") && d.expiresAt <= now) Object.assign(d, { state: "expired", updatedAt: now });
  }
  async putTrigger(t: Trigger) {
    this.triggers.set(`${t.userId}|${t.projectKey}|${t.event}`, { ...t });
  }
  async deleteTrigger(userId: string, projectKey: string, event: TriggerEvent) {
    this.triggers.delete(`${userId}|${projectKey}|${event}`);
  }
  async listTriggers(userId: string) {
    return [...this.triggers.values()].filter((t) => t.userId === userId).map((t) => ({ ...t }));
  }
  async listProjectTriggers(projectKey: string, event: TriggerEvent) {
    return [...this.triggers.values()].filter((t) => t.projectKey === projectKey && t.event === event).map((t) => ({ ...t }));
  }
  async recordDelivery(id: string, at: Date) {
    if (this.deliveries.has(id)) return false;
    this.deliveries.set(id, at);
    return true;
  }
  async purgeDeliveries(before: Date) {
    for (const [id, at] of this.deliveries) if (at < before) this.deliveries.delete(id);
  }
  async getAutoStart(userId: string, projectKey: string) {
    const a = this.autoStarts.get(`${userId}|${projectKey}`);
    return a && { ...a };
  }
  async putAutoStart(a: AutoStart) {
    this.autoStarts.set(`${a.userId}|${a.projectKey}`, { ...a });
  }
  async deleteAutoStart(userId: string, projectKey: string) {
    this.autoStarts.delete(`${userId}|${projectKey}`);
  }
  async listAutoStarts(userId: string) {
    return [...this.autoStarts.values()].filter((a) => a.userId === userId).map((a) => ({ ...a }));
  }
  async insertNote(n: ProjectNote) {
    this.notes.set(n.id, { ...n });
  }
  async getNote(id: string) {
    const n = this.notes.get(id);
    return n && { ...n };
  }
  async listNotes(projectKey: string, opts: { limit: number; before?: Date | undefined; query?: string | undefined }) {
    const q = opts.query?.toLowerCase();
    return [...this.notes.values()]
      .filter((n) => n.projectKey === projectKey && (!opts.before || n.createdAt < opts.before) && (!q || n.text.toLowerCase().includes(q)))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id))
      .slice(0, opts.limit)
      .map((n) => ({ ...n }));
  }
  async countNotes(projectKey: string) {
    return [...this.notes.values()].filter((n) => n.projectKey === projectKey).length;
  }
  async deleteNote(id: string) {
    return this.notes.delete(id);
  }
  async insertFeedback(f: Feedback) {
    this.feedback.push({ ...f, details: { ...f.details } });
  }
  async listFeedback(limit: number) {
    return [...this.feedback].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()).slice(0, limit).map((f) => ({ ...f, details: { ...f.details } }));
  }
  async purgeFeedback(before: Date) {
    this.feedback = this.feedback.filter((f) => f.createdAt >= before);
  }
  async insertApproval(a: Approval) {
    this.approvals.set(a.id, { ...a });
  }
  async getApproval(id: string) {
    const a = this.approvals.get(id);
    return a && { ...a };
  }
  async answerApproval(id: string, state: Exclude<ApprovalState, "pending">, at: Date) {
    const a = this.approvals.get(id);
    if (!a || a.state !== "pending") return undefined;
    Object.assign(a, { state, answeredAt: at });
    return { ...a };
  }
  async pendingApprovals(userId: string) {
    return [...this.approvals.values()]
      .filter((a) => a.userId === userId && a.state === "pending")
      .sort((x, y) => x.createdAt.getTime() - y.createdAt.getTime())
      .map((a) => ({ ...a }));
  }
  async closeWorkerApprovals(workerId: string, at: Date) {
    for (const a of this.approvals.values()) if (a.workerId === workerId && a.state === "pending") Object.assign(a, { state: "expired", answeredAt: at });
  }
  async expireApprovals(now: Date) {
    const out = [];
    for (const a of this.approvals.values()) {
      if (a.state !== "pending" || a.deadline > now) continue;
      Object.assign(a, { state: "expired", answeredAt: now });
      out.push({ ...a });
    }
    return out;
  }
  async addWorkerEvent(e: Omit<WorkerLogEvent, "seq">) {
    const ev: WorkerLogEvent = { seq: ++this.workerSeq, userId: e.userId, workerId: e.workerId, kind: e.kind, ...(e.approvalId ? { approvalId: e.approvalId } : {}), createdAt: e.createdAt };
    this.workerEvents.push(ev);
    this.onChange?.(workerFeedKey(ev.userId));
    return { ...ev };
  }
  async listWorkerEvents(userId: string, afterSeq: number, limit: number) {
    return this.workerEvents.filter((e) => e.userId === userId && e.seq > afterSeq).slice(0, limit).map((e) => ({ ...e }));
  }
  async workerEventSeqBefore(userId: string, at: Date) {
    return this.workerEvents.reduce((m, e) => (e.userId === userId && e.createdAt < at && e.seq > m ? e.seq : m), 0);
  }
  async purgeOrchestration(before: Date) {
    this.workerEvents = this.workerEvents.filter((e) => e.createdAt >= before);
    for (const [id, a] of this.approvals) if (a.state !== "pending" && (a.answeredAt ?? a.deadline) < before) this.approvals.delete(id);
    for (const [id, d] of this.directives) if (["done", "failed", "expired"].includes(d.state) && d.updatedAt < before) this.directives.delete(id);
    for (const [id, c] of this.commands) if ((c.ackedAt ?? c.expiresAt) < before) this.commands.delete(id);
    for (const [id, w] of this.workers) {
      if (!["stopped", "failed"].includes(w.state) || w.updatedAt >= before) continue;
      this.workers.delete(id);
      for (const [did, d] of this.directives) if (d.workerId === id) this.directives.delete(did);
      for (const [aid, a] of this.approvals) if (a.workerId === id) this.approvals.delete(aid);
      for (const [cid, c] of this.commands) if (c.workerId === id) this.commands.delete(cid);
    }
  }
  async listMachines(userId: string) {
    return [...this.machines.values()]
      .filter((m) => m.userId === userId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .map((m) => ({ ...m, harnesses: [...m.harnesses], projectKeys: [...m.projectKeys], capabilities: [...(m.capabilities ?? [])] }));
  }
  async insertMessage(m: NewMessage) {
    if (this.messages.has(m.id)) throw new Error(`message ${m.id} exists`);
    const msg: Message = { ...m, seq: ++this.seq, declinedBy: [...m.declinedBy] };
    this.messages.set(msg.id, msg);
    this.onChange?.(msg.projectKey);
    return { ...msg };
  }
  async getMessage(id: string) {
    const m = this.messages.get(id);
    return m && { ...m };
  }
  async updateMessage(id: string, cond: MessageCondition, patch: MessagePatch) {
    const m = this.messages.get(id);
    if (!m || !matchesCondition(m, cond)) return undefined;
    const next = applyPatch(m, patch);
    if (patch.reoffer) next.seq = ++this.seq;
    this.messages.set(id, next);
    if (patch.reoffer) this.onChange?.(next.projectKey);
    return { ...next };
  }
  async listInbox(projectKey: string, q: InboxQuery) {
    return [...this.messages.values()]
      .filter((m) => m.projectKey === projectKey && OPEN_STATUSES.includes(m.status) && addressMatches(m, q) && m.seq > (q.afterSeq ?? 0))
      .filter((m) => m.fromAgentId !== q.agentId && m.fromAgentId !== `@${q.owner}` && (m.toKind !== "all" || m.seq > (q.broadcastsAfterSeq ?? 0)))
      .sort((a, b) => a.seq - b.seq)
      .slice(0, q.limit ?? 500);
  }
  async listSent(projectKey: string, fromAgentId: string) {
    return [...this.messages.values()]
      .filter((m) => m.projectKey === projectKey && m.fromAgentId === fromAgentId && OPEN_STATUSES.includes(m.status))
      .sort((a, b) => a.seq - b.seq);
  }
  async listTraffic(projectKey: string, since: Date, limit: number) {
    return [...this.messages.values()]
      .filter((m) => m.projectKey === projectKey && m.createdAt >= since)
      .sort((a, b) => b.seq - a.seq)
      .slice(0, limit)
      .map(({ fromAgentId, toKind, toValue, claimedBy, type, status, createdAt }) => ({ fromAgentId, toKind, toValue, claimedBy, type, status, createdAt }));
  }
  async listThread(threadId: string) {
    return [...this.messages.values()].filter((m) => m.threadId === threadId).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.seq - b.seq);
  }
  async handOverMessages(projectKey: string, agentId: string, owner: string) {
    let n = 0;
    for (const [id, m] of [...this.messages].sort(([, x], [, y]) => x.seq - y.seq)) {
      if (m.projectKey !== projectKey || !OPEN_STATUSES.includes(m.status)) continue;
      const direct = m.toKind === "agent" && m.toValue === agentId;
      const held = m.status === "claimed" && m.claimedBy === agentId;
      if (!direct && !held) continue;
      const next: Message = { ...m, seq: ++this.seq, ...(direct ? { toKind: "user" as const, toValue: owner, to: `@${owner}` } : {}) };
      if (held) Object.assign(next, { status: "pending", claimedBy: undefined, claimedByUserId: undefined, claimExpiresAt: undefined });
      this.messages.set(id, next);
      n++;
    }
    if (n) this.onChange?.(projectKey);
    return n;
  }
  async closeMessage(id: string, cond: MessageCondition, patch: MessagePatch, reply: NewMessage) {
    const before = this.messages.get(id);
    const message = await this.updateMessage(id, cond, patch);
    if (!message) return undefined;
    try {
      return { message, reply: await this.insertMessage(reply) };
    } catch (err) {
      this.messages.set(id, before!);
      throw err;
    }
  }
  async expireMessages(now: Date) {
    let n = 0;
    for (const m of this.messages.values()) {
      if (!OPEN_STATUSES.includes(m.status) || m.expiresAt > now || CLAIMABLE.has(m.type)) continue;
      this.messages.set(m.id, applyPatch(m, { status: "expired", closedAt: now }));
      n++;
    }
    return n;
  }
  async listExpiredRequests(now: Date, limit: number) {
    return [...this.messages.values()]
      .filter((m) => OPEN_STATUSES.includes(m.status) && m.expiresAt <= now && CLAIMABLE.has(m.type))
      .sort((a, b) => a.seq - b.seq)
      .slice(0, limit)
      .map((m) => ({ ...m }));
  }
  async addEvent(e: Omit<HubEvent, "seq">) {
    const ev = { ...e, seq: ++this.seq };
    this.events.push(ev);
    this.onChange?.(ev.projectKey);
    return ev;
  }
  async listEvents(projectKey: string, afterSeq: number, limit: number) {
    return this.events.filter((e) => e.projectKey === projectKey && e.seq > afterSeq).slice(0, limit);
  }
  async audit(entry: AuditEntry) {
    this.auditLog.push(entry);
  }
  async purgeMessaging(before: Date) {
    for (const [id, m] of this.messages) if (m.closedAt && m.closedAt < before) this.messages.delete(id);
    this.events = this.events.filter((e) => e.createdAt >= before);
    for (const [k, a] of this.agents) if (a.lastSeen < before) this.agents.delete(k);
  }
}

/** A worker's log with numbered entries added: only those past its last number, the last `keep` of them. */
export function mergeActivity(log: ActivityEntry[], entries: ActivityEntry[], keep: number): ActivityEntry[] {
  const last = log.reduce((m, e) => Math.max(m, e.n ?? 0), 0);
  const fresh = entries.filter((e) => typeof e.n === "number" && e.n > last).sort((a, b) => a.n! - b.n!);
  return [...log, ...fresh].slice(-keep).map((e) => ({ ...e }));
}
