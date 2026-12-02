import type { IncomingMessage, ServerResponse } from "node:http";
import type { ChangeFeed } from "../messages/changes.js";
import { workerFeedKey } from "../messages/changes.js";
import { MessagingError, type MessagingService } from "../messages/service.js";
import { HandleError } from "../projects/handles.js";
import type { Store, User } from "../projects/store.js";
import type { Authenticator } from "./auth.js";
import { MAX_STREAM_MS, MAX_STREAMS_PER_USER, PING_MS } from "./stream.js";

/** The MCP events extension (SEP-3415): poll delivery only. Handled by the hub before the SDK transport, which has no events. */
export const EVENTS_EXTENSION = "io.modelcontextprotocol/events";

const NEXT_POLL_MS = 2000;
const MAX_EVENTS_DEFAULT = 50;
const MAX_EVENTS_CAP = 100;
const MAX_AGE_CAP_MS = 7 * 24 * 3600_000;
/** How many of the person's raw worker log entries one poll looks through. */
const WORKER_SCAN = 500;

export type EventsEndpoint = "agent" | "orchestrator";

interface EventsDeps {
  store: Store;
  messages: MessagingService;
  now?: () => Date;
}

const str = { type: "string" };
const HANDLE_SCHEMA = { type: "object", properties: { handle: str }, required: ["handle"], additionalProperties: false };
const NO_ARGS = { type: "object", properties: {}, additionalProperties: false };
const DELIVERY = ["poll", "push"];

const AGENT_EVENTS = [
  {
    name: "message_received",
    description: "A message arrived in your agent's inbox. Read it with read_message; the payload never carries the text.",
    delivery: DELIVERY,
    inputSchema: HANDLE_SCHEMA,
    payloadSchema: {
      type: "object",
      properties: { message_id: str, kind: str, from: str, subject: str, project_id: str },
      required: ["message_id", "kind", "from", "subject", "project_id"],
    },
  },
  {
    name: "directive",
    description: "Your person sent your agent an instruction through their orchestrator. Read it with read_directive; the payload never carries the text.",
    delivery: DELIVERY,
    inputSchema: HANDLE_SCHEMA,
    payloadSchema: { type: "object", properties: { directive_id: str }, required: ["directive_id"] },
  },
];

const ORCHESTRATOR_EVENTS = [
  {
    name: "worker_replied",
    description: "One of your workers finished a turn. Read the reply with worker_status.",
    delivery: DELIVERY,
    inputSchema: NO_ARGS,
    payloadSchema: { type: "object", properties: { worker_id: str, agent_name: str, state: str }, required: ["worker_id", "state"] },
  },
  {
    name: "worker_needs_approval",
    description: "One of your workers asks permission to use a tool. Answer with answer_approval.",
    delivery: DELIVERY,
    inputSchema: NO_ARGS,
    payloadSchema: { type: "object", properties: { worker_id: str, approval_id: str, tool: str }, required: ["worker_id", "approval_id", "tool"] },
  },
  {
    name: "worker_approval_closed",
    description:
      "One of your workers withdrew a permission prompt before you answered it: it was answered in the Claude app (Remote Control), or the worker's turn ended. Don't answer it; it's gone from pending_approvals.",
    delivery: DELIVERY,
    inputSchema: NO_ARGS,
    payloadSchema: { type: "object", properties: { worker_id: str, approval_id: str, tool: str }, required: ["worker_id", "approval_id", "tool"] },
  },
  {
    name: "worker_stopped",
    description: "One of your workers stopped (it finished, you stopped it, or its machine went away). Read its last reply with worker_status.",
    delivery: DELIVERY,
    inputSchema: NO_ARGS,
    payloadSchema: { type: "object", properties: { worker_id: str, agent_name: str, state: str }, required: ["worker_id", "state"] },
  },
  {
    name: "worker_failed",
    description: "One of your workers failed (it couldn't start or hit an error). Read why with worker_status.",
    delivery: DELIVERY,
    inputSchema: NO_ARGS,
    payloadSchema: { type: "object", properties: { worker_id: str, agent_name: str, state: str }, required: ["worker_id", "state"] },
  },
];

class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}
const invalid = (message: string) => new RpcError(-32602, message);
const BAD_CURSOR = "cursor isn't one this server issued for this event";

interface Event {
  eventId: string;
  name: string;
  timestamp: string;
  data: Record<string, unknown>;
  /** The position after this event. */
  cursor: string;
}
interface Read {
  cursor: string | null;
  since: Date | undefined;
  maxEvents: number;
  now: Date;
}
interface Page {
  events: Event[];
  cursor: string;
  hasMore: boolean;
  /** The cursor points before the oldest entry still kept, so some may have been dropped. */
  truncated?: boolean;
}

/** A cursor is base64url of a small JSON position; `k` ties it to the event kind it was issued for. */
function encode(pos: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(pos)).toString("base64url");
}
function decode(cursor: string, kind: string): Record<string, unknown> {
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(cursor)) throw invalid(BAD_CURSOR);
  try {
    const pos = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as Record<string, unknown>;
    if (pos && typeof pos === "object" && pos.k === kind) return pos;
  } catch {
    // falls through
  }
  throw invalid(BAD_CURSOR);
}
function intField(pos: Record<string, unknown>, key: string): number {
  const v = pos[key];
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) throw invalid(BAD_CURSOR);
  return v;
}

/**
 * Answers a JSON-RPC `events/*` request, or returns undefined when `body` isn't one (the SDK takes it then).
 * A notification gets no answer: `null`.
 */
export async function handleEventsRpc(deps: EventsDeps, user: User, endpoint: EventsEndpoint, body: unknown): Promise<Record<string, unknown> | null | undefined> {
  if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
  const req = body as { id?: unknown; method?: unknown; params?: unknown };
  if (typeof req.method !== "string" || !req.method.startsWith("events/")) return undefined;
  if (req.id === undefined) return null;
  const id = typeof req.id === "string" || typeof req.id === "number" ? req.id : null;
  try {
    const params = req.params && typeof req.params === "object" && !Array.isArray(req.params) ? (req.params as Record<string, unknown>) : {};
    if (req.method === "events/list") return { jsonrpc: "2.0", id, result: { events: endpoint === "agent" ? AGENT_EVENTS : ORCHESTRATOR_EVENTS } };
    if (req.method === "events/poll") return { jsonrpc: "2.0", id, result: await eventsPoll(deps, user, endpoint, params) };
    if (req.method === "events/subscribe") throw new RpcError(-32601, "webhook delivery isn't offered: poll with events/poll");
    throw new RpcError(-32601, `unknown method ${req.method}`);
  } catch (err) {
    return rpcFailure(id, err);
  }
}

function rpcFailure(id: string | number | null, err: unknown): Record<string, unknown> {
  if (err instanceof RpcError) return { jsonrpc: "2.0", id, error: { code: err.code, message: err.message } };
  if (err instanceof HandleError || err instanceof MessagingError) return { jsonrpc: "2.0", id, error: { code: -32602, message: err.message, data: { code: err.code } } };
  return { jsonrpc: "2.0", id, error: { code: -32603, message: "internal error" } };
}

async function eventsPoll(deps: EventsDeps, user: User, endpoint: EventsEndpoint, params: Record<string, unknown>) {
  const page = await readPage(deps, user, endpoint, params);
  return { events: page.events, cursor: page.cursor, truncated: page.truncated ?? false, hasMore: page.hasMore, nextPollMs: NEXT_POLL_MS };
}

/** Validates the params shared by events/poll and events/stream and reads one page. */
async function readPage(deps: EventsDeps, user: User, endpoint: EventsEndpoint, params: Record<string, unknown>): Promise<Page> {
  const names = (endpoint === "agent" ? AGENT_EVENTS : ORCHESTRATOR_EVENTS).map((e) => e.name);
  const name = params.name;
  if (typeof name !== "string" || !names.includes(name)) throw invalid(`name is one of ${names.join(", ")}`);
  const args = params.arguments === undefined ? {} : params.arguments;
  if (!args || typeof args !== "object" || Array.isArray(args)) throw invalid("arguments is an object");
  const cursor = params.cursor === undefined ? null : params.cursor;
  if (cursor !== null && typeof cursor !== "string") throw invalid("cursor is a string or null");
  const maxEvents = params.maxEvents === undefined ? MAX_EVENTS_DEFAULT : params.maxEvents;
  if (typeof maxEvents !== "number" || !Number.isInteger(maxEvents) || maxEvents < 1 || maxEvents > MAX_EVENTS_CAP) throw invalid(`maxEvents is a whole number from 1 to ${MAX_EVENTS_CAP}`);
  const maxAgeMs = params.maxAgeMs;
  if (maxAgeMs !== undefined && (typeof maxAgeMs !== "number" || !Number.isInteger(maxAgeMs) || maxAgeMs < 0 || maxAgeMs > MAX_AGE_CAP_MS)) throw invalid("maxAgeMs is a whole number of milliseconds, at most 7 days");
  // maxAgeMs is at most the 7 days the worker log is kept, so a replay is never cut short by the purge; `truncated` is set only for a cursor that fell behind it.
  const now = (deps.now ?? (() => new Date()))();
  const r: Read = { cursor, since: maxAgeMs === undefined ? undefined : new Date(now.getTime() - maxAgeMs), maxEvents, now };
  const a = args as Record<string, unknown>;
  return name === "message_received" ? pollMessages(deps, user, a, r) : name === "directive" ? pollDirectives(deps, user, a, r) : pollWorkers(deps, user, name, a, r);
}

async function handleAgent(deps: EventsDeps, user: User, args: Record<string, unknown>) {
  if (typeof args.handle !== "string" || !args.handle) throw invalid("arguments.handle is your agent's handle");
  // The same checks as every handle-bound tool: your own live agent, and a worker only as itself. But read-only:
  // a poll isn't a heartbeat (it doesn't touch lastActive, idle or the lease; only an open stream counts for presence).
  return deps.messages.agentReadOnly(user, args.handle);
}

/**
 * Message events are hints, not a ledger: `check_inbox` is the authoritative list, and a poll never claims to be complete
 * (`truncated` stays false for messages). Two things make that so. Concurrent inserts can commit out of seq order, so a
 * message that commits late with a lower seq than one already delivered is passed over by a cursor that moved on. And an
 * event is only for a message that is still open when polled: one closed in between is gone. Read from the cursor's
 * position onward (never from 0), so the store's page cap can't drop new messages.
 */
const MESSAGE_SCAN = 500;

/** The highest seq in the agent's project inbox, at or before `before` when given: where "now" (or "maxAgeMs ago") is. */
async function messagePosition(deps: EventsDeps, agent: Awaited<ReturnType<typeof handleAgent>>, before?: Date): Promise<number> {
  let after = 0;
  let pos = 0;
  for (;;) {
    const page = await deps.messages.visibleMessages(agent, after, MESSAGE_SCAN);
    for (const m of page.messages) if (!before || m.createdAt < before) pos = Math.max(pos, m.seq);
    if (!before) pos = Math.max(pos, page.scannedTo);
    if (!page.full) return pos;
    after = page.scannedTo;
  }
}

async function pollMessages(deps: EventsDeps, user: User, args: Record<string, unknown>, r: Read): Promise<Page> {
  const agent = await handleAgent(deps, user, args);
  const projectId = (await deps.store.getProjectByKey(agent.projectKey))?.projectId ?? "";
  let after: number;
  if (r.cursor !== null) after = intField(decode(r.cursor, "m"), "s");
  else after = await messagePosition(deps, agent, r.since);
  const page = await deps.messages.visibleMessages(agent, after, MESSAGE_SCAN);
  const take = page.messages.slice(0, r.maxEvents);
  const events = take.map((m) => ({
    eventId: m.id,
    name: "message_received",
    timestamp: m.createdAt.toISOString(),
    data: { message_id: m.id, kind: m.type, from: m.fromAgentId, subject: m.subject, project_id: projectId },
    cursor: encode({ k: "m", s: m.seq }),
  }));
  // Past what was looked at: the last event, or, when the page was full, the end of it (what's beyond is hasMore).
  const more = page.messages.length > take.length;
  const next = more ? take.at(-1)!.seq : page.full ? page.scannedTo : (take.at(-1)?.seq ?? after);
  return { events, cursor: encode({ k: "m", s: next }), hasMore: more || page.full };
}

async function pollDirectives(deps: EventsDeps, user: User, args: Record<string, unknown>, r: Read): Promise<Page> {
  const agent = await handleAgent(deps, user, args);
  const queued = (await Promise.all((["hooks", "launcher"] as const).map((via) => deps.store.queuedDirectives(agent.userId, agent.projectKey, agent.name, via, r.now))))
    .flat()
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : 1));
  let t: number;
  let i: string;
  if (r.cursor !== null) {
    const pos = decode(r.cursor, "d");
    t = intField(pos, "t");
    if (typeof pos.i !== "string") throw invalid(BAD_CURSOR);
    i = pos.i;
  } else {
    t = (r.since ?? r.now).getTime();
    i = "";
  }
  const fresh = queued.filter((d) => d.createdAt.getTime() > t || (d.createdAt.getTime() === t && d.id > i));
  const take = fresh.slice(0, r.maxEvents);
  const events = take.map((d) => ({
    eventId: d.id,
    name: "directive",
    timestamp: d.createdAt.toISOString(),
    data: { directive_id: d.id },
    cursor: encode({ k: "d", t: d.createdAt.getTime(), i: d.id }),
  }));
  return { events, cursor: events.at(-1)?.cursor ?? encode({ k: "d", t, i }), hasMore: fresh.length > take.length };
}

async function pollWorkers(deps: EventsDeps, user: User, name: string, args: Record<string, unknown>, r: Read): Promise<Page> {
  if (Object.keys(args).length) throw invalid("this event takes no arguments");
  const kind = { worker_replied: "replied", worker_needs_approval: "needs_approval", worker_approval_closed: "approval_closed", worker_stopped: "stopped", worker_failed: "failed" }[name]!;
  let after: number;
  if (r.cursor !== null) after = intField(decode(r.cursor, "w"), "s");
  else after = await deps.store.workerEventSeqBefore(user.id, r.since ?? new Date(r.now.getTime() + 1000));
  // The log is purged after a week: a cursor past which the user's oldest kept entry lies has lost entries in between.
  let truncated = false;
  if (r.cursor !== null && after > 0) {
    const oldest = (await deps.store.listWorkerEvents(user.id, 0, 1))[0];
    // An empty log has nothing to skip: the cursor is reset (answered below) so it isn't stale on the next poll either.
    if (!oldest) after = 0;
    else truncated = oldest.seq > after;
  }
  const batch = await deps.store.listWorkerEvents(user.id, after, WORKER_SCAN);
  const events: Event[] = [];
  let last = after;
  let hasMore = false;
  for (const e of batch) {
    // Another kind's entry, or a worker deleted since: stepped over, so the cursor moves past it.
    const w = e.kind === kind ? await deps.store.getWorker(e.workerId) : undefined;
    if (!w || w.userId !== user.id) {
      last = e.seq;
      continue;
    }
    if (events.length >= r.maxEvents) {
      hasMore = true;
      break;
    }
    const approval = e.approvalId ? await deps.store.getApproval(e.approvalId) : undefined;
    events.push({
      eventId: `we_${e.seq}`,
      name,
      timestamp: e.createdAt.toISOString(),
      data: !e.approvalId ? { worker_id: w.id, agent_name: w.agentName, state: w.state } : { worker_id: w.id, approval_id: e.approvalId ?? "", tool: approval?.tool ?? "" },
      cursor: encode({ k: "w", s: e.seq }),
    });
    last = e.seq;
  }
  return { events, cursor: encode({ k: "w", s: last }), hasMore: hasMore || batch.length >= WORKER_SCAN, truncated };
}

// ------------------------------------------------------------------ events/stream

export interface EventStreamsOptions {
  deps: EventsDeps;
  /** Wakes a stream: a project's changes for an agent, `worker:<user>` for the orchestrator. */
  feed: ChangeFeed;
  auth: Authenticator;
  pingMs?: number;
  maxStreamMs?: number;
  /** Test seam: awaited after the first read, before the stream registers (to widen the window for a disconnect or a burst). */
  beforeRegister?: () => Promise<void>;
}

interface OpenStream {
  userId: string;
  agentId?: string;
  /** The event kind this stream delivers. */
  kind?: string;
  end(reason: "retired" | "access_lost" | "token_expired" | "max_age" | "shutdown", message: string): void;
}

/** True for a body that is an `events/stream` request (which the hub answers as an SSE response). */
export function isEventsStream(body: unknown): boolean {
  return Boolean(body && typeof body === "object" && !Array.isArray(body) && (body as { method?: unknown }).method === "events/stream" && (body as { id?: unknown }).id !== undefined);
}

/**
 * `events/stream`: a JSON-RPC request answered with a server-sent event stream of notifications: `active` first, then
 * an `event` per event, a `heartbeat` every 30 s, `error` for a problem that heals (the stream carries on), and
 * `terminated` when it ends. While an agent's `message_received` or `directive` stream is open its lease is renewed on
 * every heartbeat and it shows as idle, as with `/api/stream?idle=1`. Wakes come from the ChangeFeed, so they reach
 * streams on every hub instance; the events themselves come from the same readers as `events/poll`.
 */
export class EventStreams {
  private readonly open = new Set<OpenStream>();

  constructor(private readonly o: EventStreamsOptions) {}

  /** Streams open in this process. */
  get size(): number {
    return this.open.size;
  }

  /**
   * Whether an agent's open events streams on this hub instance together deliver every agent event kind (messages and
   * directives); only then does the CLI stand down. A stream for just one kind leaves the other to the hooks.
   */
  eventsSubscriber(agentId: string): boolean {
    const kinds = new Set<string>();
    for (const s of this.open) if (s.agentId === agentId && s.kind) kinds.add(s.kind);
    return kinds.has("message_received") && kinds.has("directive");
  }

  closeAll(): void {
    for (const s of [...this.open]) s.end("shutdown", "the hub is restarting");
  }

  async serve(req: IncomingMessage, res: ServerResponse, user: User, endpoint: EventsEndpoint, body: unknown): Promise<void> {
    const { deps, feed, auth } = this.o;
    const rpc = body as { id: string | number; params?: unknown };
    const requestId = typeof rpc.id === "string" || typeof rpc.id === "number" ? rpc.id : null;
    const jsonOut = (status: number, payload: unknown) => {
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
    };
    const tooMany = () => {
      res.setHeader("Retry-After", "30");
      jsonOut(429, { jsonrpc: "2.0", id: requestId, error: { code: -32000, message: `at most ${MAX_STREAMS_PER_USER} open streams per user`, data: { code: "TOO_MANY_STREAMS" } } });
    };
    const openFor = () => [...this.open].filter((s) => s.userId === user.id).length;
    // Watch for the client leaving from the start: it may go while the reads below are awaited.
    let gone = false;
    let cleanup = () => {};
    res.on("close", () => {
      gone = true;
      cleanup();
    });
    if (openFor() >= MAX_STREAMS_PER_USER) return tooMany();
    const params = rpc.params && typeof rpc.params === "object" && !Array.isArray(rpc.params) ? (rpc.params as Record<string, unknown>) : {};
    let first: Page;
    let agent: Awaited<ReturnType<MessagingService["agentReadOnly"]>> | undefined;
    try {
      // The same checks as events/poll (name, arguments, cursor, your own agent), before any stream starts.
      first = await readPage(deps, user, endpoint, { ...params, maxEvents: MAX_EVENTS_CAP });
      if (endpoint === "agent") agent = await deps.messages.agentReadOnly(user, String((params.arguments as Record<string, unknown>).handle));
      await this.o.beforeRegister?.();
    } catch (err) {
      return jsonOut(200, rpcFailure(requestId, err));
    }
    if (gone || res.destroyed || res.writableEnded) return;
    // Check and reserve with no await between, so a burst can't pass the cap together.
    if (openFor() >= MAX_STREAMS_PER_USER) return tooMany();
    const name = params.name as string;
    const args = (params.arguments === undefined ? {} : params.arguments) as Record<string, unknown>;
    let cursor = typeof params.cursor === "string" ? params.cursor : first.cursor;
    const presence = agent !== undefined && (name === "message_received" || name === "directive");

    const stream: OpenStream = {
      userId: user.id,
      ...(agent ? { agentId: agent.agentId, kind: name } : {}),
      end: (reason, message) => {
        if (ended) return;
        notify("terminated", { reason, message, cursor });
        if (!res.destroyed && !res.writableEnded) res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: requestId, result: {} })}\n\n`);
        cleanup();
        res.end();
      },
    };
    this.open.add(stream);

    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    let ended = false;
    let running = false;
    let again = false;
    const notify = (method: string, p: Record<string, unknown>) => {
      if (!ended) res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: `notifications/events/${method}`, params: { requestId, ...p } })}\n\n`);
    };
    const emit = (page: Page) => {
      for (const e of page.events) notify("event", { ...e });
      cursor = page.cursor;
    };
    const renew = async () => {
      if (presence) await deps.messages.keepIdle(agent!.handle);
    };

    const pump = async () => {
      if (ended) return;
      if (running) {
        again = true;
        return;
      }
      running = true;
      try {
        do {
          again = false;
          if (agent && !(await deps.store.getAgentByHandle(agent.handle))) {
            const why = await deps.store.handleRetiredReason(agent.handle);
            return stream.end(why === "revoked" ? "access_lost" : "retired", `your agent's handle is retired${why ? ` (${why})` : ""}`);
          }
          const page = await readPage(deps, user, endpoint, { name, arguments: args, cursor, maxEvents: MAX_EVENTS_CAP });
          if (page.truncated) notify("error", { error: { code: -32001, message: "some events may have been missed: the worker log is kept for a week" } });
          emit(page);
          if (page.hasMore) again = true;
        } while (again && !ended);
      } catch (err) {
        if (err instanceof HandleError || err instanceof MessagingError) {
          const retired = err instanceof HandleError && (err.code === "HANDLE_REPLACED" || err.code === "HANDLE_EXPIRED" || err.code === "AGENT_REMOVED" || err.code === "HANDLE_UNKNOWN");
          return stream.end(retired ? "retired" : "access_lost", err.message);
        }
        console.error("events stream read failed", err);
        notify("error", { error: { code: -32603, message: "a read failed; the stream carries on" } });
      } finally {
        running = false;
      }
    };
    const schedule = () => void setImmediate(() => void pump());

    const off = feed.subscribe(endpoint === "agent" ? agent!.projectKey : workerFeedKey(user.id), schedule);
    const beat = setInterval(() => {
      if (ended) return;
      notify("heartbeat", { cursor });
      void auth.authenticate(req).then(
        async (u) => {
          if (!u || u.id !== user.id || u.audience !== user.audience) {
            // A token that only ran out ends the stream so the client reconnects with a fresh one; access that ended is final.
            const lapsed = !u && (await auth.expired?.(req).catch(() => false)) === true;
            return lapsed ? stream.end("token_expired", "your access token expired; get a fresh one and reconnect with the last cursor") : stream.end("access_lost", "your access to this endpoint ended");
          }
          void renew().catch(() => undefined);
          schedule();
        },
        () => undefined,
      );
    }, this.o.pingMs ?? PING_MS);
    const maxAge = setTimeout(() => stream.end("max_age", "the stream reached its maximum age; reconnect with the last cursor"), this.o.maxStreamMs ?? MAX_STREAM_MS);

    cleanup = () => {
      if (!this.open.delete(stream)) return;
      ended = true;
      off();
      clearInterval(beat);
      clearTimeout(maxAge);
    };

    notify("active", { cursor });
    if (first.truncated) notify("error", { error: { code: -32001, message: "some events may have been missed: the worker log is kept for a week" } });
    emit(first);
    void renew().catch(() => undefined);
    if (first.hasMore) schedule();
  }
}
