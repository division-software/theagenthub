import type { IncomingMessage } from "node:http";
import type { ServerContext, ServerExtension } from "@modelcontextprotocol/server";
import { EventsError, type EventsErrorObject } from "@modelcontextprotocol/server/ext/events";
import { z } from "zod";
import type { ChangeFeed } from "../messages/changes.js";
import { workerFeedKey } from "../messages/changes.js";
import { MessagingError, type MessagingService } from "../messages/service.js";
import { HandleError } from "../projects/handles.js";
import type { Store, User } from "../projects/store.js";
import type { Authenticator } from "./auth.js";
import { MAX_STREAM_MS, MAX_STREAMS_PER_USER, PING_MS } from "./stream.js";

/**
 * The MCP events extension (SEP-3415), by poll and push, for clients on protocol 2026-07-28. The SDK carries the
 * requests; the hub answers them itself rather than through the SDK's `EventsExtension`, which reads on a timer (the
 * hub wakes a stream from its change feed), and has no place for renewing presence, checking the token again or
 * ending a stream so that the client comes back.
 */
export const EVENTS_EXTENSION = "io.modelcontextprotocol/events";

const NEXT_POLL_MS = 2000;
const MAX_EVENTS_DEFAULT = 50;
const MAX_EVENTS_CAP = 100;
/** The shortest heartbeat interval a client can ask for. */
const MIN_HEARTBEAT_MS = 5000;
const SUBSCRIPTION_ID = "io.modelcontextprotocol/subscriptionId";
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

const invalid = (message: string) => new EventsError("invalidParams", message);
const BAD_CURSOR = "cursor isn't one this server issued for this event";

interface Event {
  eventId: string;
  name: string;
  timestamp: string;
  data: Record<string, unknown>;
  /** The position after this event; sent on streams only (a poll carries one cursor, for the page). */
  cursor: string;
}
interface Read {
  cursor: string | null;
  /** With a cursor: nothing older than this (maxAgeMs). */
  since: Date | undefined;
  maxEvents: number;
  now: Date;
}
interface Page {
  events: Event[];
  cursor: string;
  /** The position reading started from: the cursor asked for, or later when `truncated`. */
  start: string;
  hasMore: boolean;
  /** Reading started later than the cursor: past entries no longer kept, or older than maxAgeMs. */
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

const POLL_PARAMS = z.looseObject({
  name: z.string(),
  arguments: z.record(z.string(), z.unknown()).optional(),
  cursor: z.string().nullish(),
  maxAgeMs: z.number().int().min(0).optional(),
  maxEvents: z.number().int().min(1).optional(),
});
const STREAM_PARAMS = z.looseObject({ ...POLL_PARAMS.shape, heartbeatMs: z.number().positive().optional() });
type ReadParams = z.infer<typeof POLL_PARAMS>;
export type StreamParams = z.infer<typeof STREAM_PARAMS>;

/** Who an events request is from: the signed-in person, and the HTTP request, whose token a stream checks again. */
export interface EventsCaller {
  user: User;
  req: IncomingMessage;
}

/** The events extension of one endpoint's server, bound to the caller. `streams` serves events/stream; without it only polling is offered. */
export function eventsExtension(deps: EventsDeps, caller: EventsCaller, endpoint: EventsEndpoint, streams?: EventStreams): ServerExtension {
  const types = endpoint === "agent" ? AGENT_EVENTS : ORCHESTRATOR_EVENTS;
  const delivery = streams ? DELIVERY : ["poll"];
  return {
    id: EVENTS_EXTENSION,
    setup(ctx) {
      ctx.setRequestHandler("events/list", { params: z.looseObject({}) }, () => ({ events: types.map((t) => ({ ...t, delivery })) }));
      ctx.setRequestHandler("events/poll", { params: POLL_PARAMS }, (params) =>
        asEventsErrors(async () => {
          const page = await readPage(deps, caller.user, endpoint, params);
          return {
            events: page.events.map(({ cursor: _, ...e }) => e),
            cursor: page.cursor,
            truncated: page.truncated ?? false,
            hasMore: page.hasMore,
            nextPollMs: NEXT_POLL_MS,
          };
        }),
      );
      ctx.setRequestHandler("events/stream", { params: STREAM_PARAMS }, (params, rpc) => {
        requireEvent(endpoint, params.name);
        if (!streams) throw new EventsError("unsupported", "push delivery isn't offered: poll with events/poll", { feature: "deliveryMode", value: "push" });
        return asEventsErrors(() => streams.serve(rpc, caller, endpoint, params));
      });
      for (const method of ["events/subscribe", "events/unsubscribe"]) {
        ctx.setRequestHandler(method, { params: z.looseObject({ name: z.string() }) }, (params) => {
          requireEvent(endpoint, params.name);
          throw new EventsError("unsupported", "webhook delivery isn't offered: use events/stream or events/poll", { feature: "deliveryMode", value: "webhook" });
        });
      }
    },
  };
}

function requireEvent(endpoint: EventsEndpoint, name: string): void {
  const names = (endpoint === "agent" ? AGENT_EVENTS : ORCHESTRATOR_EVENTS).map((e) => e.name);
  if (!names.includes(name)) throw new EventsError("notFound", `no event ${JSON.stringify(name.slice(0, 80))}: this endpoint has ${names.join(", ")}`, { kind: "event" });
}

/** A handle that isn't the caller's live agent is refused as forbidden, with why. */
function forbidden(err: HandleError | MessagingError): EventsError {
  return new EventsError("forbidden", err.message, { reason: endReason(err), code: err.code });
}
function endReason(err: HandleError | MessagingError): "retired" | "access_lost" {
  return err instanceof HandleError && ["HANDLE_REPLACED", "HANDLE_EXPIRED", "AGENT_REMOVED", "HANDLE_UNKNOWN"].includes(err.code) ? "retired" : "access_lost";
}
async function asEventsErrors<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof HandleError || err instanceof MessagingError) throw forbidden(err);
    if (err instanceof EventsError) throw err;
    // Never the text of an unexpected failure (a database error, say) to the client.
    console.error("events request failed", err);
    throw new Error("internal error");
  }
}

/** Checks the params shared by events/poll and events/stream and reads one page. */
async function readPage(deps: EventsDeps, user: User, endpoint: EventsEndpoint, params: ReadParams): Promise<Page> {
  const { name } = params;
  requireEvent(endpoint, name);
  const args = params.arguments ?? {};
  const now = (deps.now ?? (() => new Date()))();
  const cursor = params.cursor ?? null;
  // Without a cursor a subscription starts from now, so maxAgeMs has nothing to limit.
  const since = cursor === null || params.maxAgeMs === undefined ? undefined : new Date(Math.max(0, now.getTime() - params.maxAgeMs));
  const r: Read = { cursor, since, maxEvents: Math.min(params.maxEvents ?? MAX_EVENTS_DEFAULT, MAX_EVENTS_CAP), now };
  return name === "message_received" ? pollMessages(deps, user, args, r) : name === "directive" ? pollDirectives(deps, user, args, r) : pollWorkers(deps, user, name, args, r);
}

async function handleAgent(deps: EventsDeps, user: User, args: Record<string, unknown>) {
  if (typeof args.handle !== "string" || !args.handle || Object.keys(args).length > 1) throw invalid("arguments is { handle }: your agent's handle");
  // The same checks as every handle-bound tool: your own live agent, and a worker only as itself. But read-only:
  // a poll isn't a heartbeat (it doesn't touch lastActive, idle or the lease; only an open stream counts for presence).
  return deps.messages.agentReadOnly(user, args.handle);
}

/**
 * Message events are hints, not a ledger: `check_inbox` is the authoritative list, and a poll never claims to be complete
 * (`truncated` is set for messages only when maxAgeMs skipped some). Two things make that so. Concurrent inserts can commit out of seq order, so a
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
  let after = r.cursor !== null ? intField(decode(r.cursor, "m"), "s") : await messagePosition(deps, agent);
  const floor = r.since ? await messagePosition(deps, agent, r.since) : 0;
  const truncated = floor > after;
  if (truncated) after = floor;
  const start = encode({ k: "m", s: after });
  const page = await deps.messages.visibleMessages(agent, after, MESSAGE_SCAN);
  const take = page.messages.slice(0, r.maxEvents);
  const events = take.map((m) => ({
    // A message handed on or given back takes a new seq: news again, which a client mustn't drop as one it has seen.
    eventId: `${m.id}.${m.seq}`,
    name: "message_received",
    timestamp: m.createdAt.toISOString(),
    data: { message_id: m.id, kind: m.type, from: m.fromAgentId, subject: m.subject, project_id: projectId },
    cursor: encode({ k: "m", s: m.seq }),
  }));
  // Past what was looked at: the last event, or, when the page was full, the end of it (what's beyond is hasMore).
  const more = page.messages.length > take.length;
  const next = more ? take.at(-1)!.seq : page.full ? page.scannedTo : (take.at(-1)?.seq ?? after);
  return { events, cursor: encode({ k: "m", s: next }), start, hasMore: more || page.full, truncated };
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
    t = r.now.getTime();
    i = "";
  }
  const after = () => queued.filter((d) => d.createdAt.getTime() > t || (d.createdAt.getTime() === t && d.id > i));
  let fresh = after();
  let truncated = false;
  if (r.since && r.since.getTime() > t) {
    const all = fresh.length;
    t = r.since.getTime();
    i = "";
    fresh = after();
    truncated = fresh.length < all;
  }
  const take = fresh.slice(0, r.maxEvents);
  const events = take.map((d) => ({
    eventId: d.id,
    name: "directive",
    timestamp: d.createdAt.toISOString(),
    data: { directive_id: d.id },
    cursor: encode({ k: "d", t: d.createdAt.getTime(), i: d.id }),
  }));
  const start = encode({ k: "d", t, i });
  return { events, cursor: events.at(-1)?.cursor ?? start, start, hasMore: fresh.length > take.length, truncated };
}

async function pollWorkers(deps: EventsDeps, user: User, name: string, args: Record<string, unknown>, r: Read): Promise<Page> {
  if (Object.keys(args).length) throw invalid("this event takes no arguments");
  const kind = { worker_replied: "replied", worker_needs_approval: "needs_approval", worker_approval_closed: "approval_closed", worker_stopped: "stopped", worker_failed: "failed" }[name]!;
  let after = r.cursor !== null ? intField(decode(r.cursor, "w"), "s") : await deps.store.workerEventSeqBefore(user.id, new Date(r.now.getTime() + 1000));
  // The log is purged after a week: a cursor past which the user's oldest kept entry lies has lost entries in between.
  let truncated = false;
  if (r.cursor !== null && after > 0) {
    const oldest = (await deps.store.listWorkerEvents(user.id, 0, 1))[0];
    // An empty log has nothing to skip: the cursor is reset (answered below) so it isn't stale on the next poll either.
    if (!oldest) after = 0;
    else truncated = oldest.seq > after;
  }
  const floor = r.since ? await deps.store.workerEventSeqBefore(user.id, r.since) : 0;
  if (floor > after) {
    after = floor;
    truncated = true;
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
  return { events, cursor: encode({ k: "w", s: last }), start: encode({ k: "w", s: after }), hasMore: hasMore || batch.length >= WORKER_SCAN, truncated };
}

// ------------------------------------------------------------------ events/stream

export interface EventStreamsOptions {
  deps: EventsDeps;
  /** Wakes a stream: a project's changes for an agent, `worker:<user>` for the orchestrator. */
  feed: ChangeFeed;
  auth: Authenticator;
  /** The heartbeat interval; a client can ask for a shorter one. */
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
  end(terminated?: EventsError): void;
}

/**
 * `events/stream`: a request answered with a stream of notifications: `active` first, then an `event` per event, a
 * `heartbeat` carrying the cursor, `active` again with `truncated` when events were skipped, and `error` for a problem
 * that heals (the stream carries on). `terminated` ends the subscription for good, so it's sent only when the agent's
 * handle is retired or the person's access ended. A stream that ends for any other reason (its maximum age, a token
 * that ran out, a restart) just gets its final response, and the client reconnects from its cursor.
 *
 * While an agent's `message_received` or `directive` stream is open its lease is renewed on every heartbeat and it
 * shows as idle, as with `/api/stream?idle=1`. Wakes come from the ChangeFeed, so they reach streams on every hub
 * instance; the events themselves come from the same readers as `events/poll`.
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
    for (const s of [...this.open]) s.end();
  }

  /** Resolves with the request's final result when the stream ends; throws before any notification when it's refused. */
  async serve(ctx: ServerContext, { user, req }: EventsCaller, endpoint: EventsEndpoint, params: StreamParams): Promise<{ _meta: Record<string, unknown> }> {
    const { deps, feed, auth } = this.o;
    const { id: requestId, signal } = ctx.mcpReq;
    const _meta = { [SUBSCRIPTION_ID]: requestId };
    const result = { _meta };
    const checkCap = () => {
      if ([...this.open].filter((s) => s.userId === user.id).length < MAX_STREAMS_PER_USER) return;
      throw new EventsError("resourceExhausted", `at most ${MAX_STREAMS_PER_USER} open streams per user`, { limit: "subscriptions", max: MAX_STREAMS_PER_USER });
    };
    checkCap();
    const { name } = params;
    const args = params.arguments ?? {};
    // The same checks as events/poll (name, arguments, cursor, your own agent), before any stream starts.
    const first = await readPage(deps, user, endpoint, { ...params, maxEvents: MAX_EVENTS_CAP });
    const agent = endpoint === "agent" ? await deps.messages.agentReadOnly(user, String(args.handle)) : undefined;
    await this.o.beforeRegister?.();
    // The client may have left while the reads above were awaited.
    if (signal.aborted) return result;
    // Check and reserve with no await between, so a burst can't pass the cap together.
    checkCap();
    const maxHeartbeat = this.o.pingMs ?? PING_MS;
    const heartbeatMs = Math.min(Math.max(params.heartbeatMs ?? maxHeartbeat, MIN_HEARTBEAT_MS), maxHeartbeat);

    let ended = false;
    let finish!: () => void;
    const done = new Promise<void>((r) => (finish = r));
    let sent: Promise<unknown> = Promise.resolve();
    const notify = (method: string, p: Record<string, unknown>) => {
      if (ended) return;
      sent = sent.then(() => ctx.mcpReq.notify({ method: `notifications/events/${method}`, params: { ...p, _meta } })).catch(() => stream.end());
    };
    const stream: OpenStream = {
      userId: user.id,
      ...(agent ? { agentId: agent.agentId, kind: name } : {}),
      end: (terminated) => {
        if (ended) return;
        if (terminated) notify("terminated", { error: errorObject(terminated) });
        ended = true;
        this.open.delete(stream);
        off();
        clearInterval(beat);
        clearTimeout(maxAge);
        signal.removeEventListener("abort", gone);
        // The final response goes after everything already queued.
        void sent.then(finish);
      },
    };
    const gone = () => stream.end();

    // Before the first page is sent, `active` carries the position it starts from.
    let cursor = first.start;
    const active = (truncated: boolean) => notify("active", { cursor, truncated, heartbeatMs });
    const emit = (page: Page) => {
      for (const e of page.events) notify("event", { ...e });
      cursor = page.cursor;
    };
    const renew = async () => {
      if (agent) await deps.messages.keepIdle(agent.handle);
    };

    let running = false;
    let again = false;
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
            return stream.end(new EventsError("forbidden", `your agent's handle is retired${why ? ` (${why})` : ""}`, { reason: why === "revoked" ? "access_lost" : "retired" }));
          }
          const page = await readPage(deps, user, endpoint, { name, arguments: args, cursor, maxEvents: MAX_EVENTS_CAP });
          if (page.truncated) {
            cursor = page.start;
            active(true);
          }
          emit(page);
          if (page.hasMore) again = true;
        } while (again && !ended);
      } catch (err) {
        if (err instanceof HandleError || err instanceof MessagingError) return stream.end(forbidden(err));
        console.error("events stream read failed", err);
        notify("error", { error: { code: -32603, message: "a read failed; the stream carries on" } });
      } finally {
        running = false;
      }
    };
    const schedule = () => void setImmediate(() => void pump());

    this.open.add(stream);
    signal.addEventListener("abort", gone, { once: true });
    const off = feed.subscribe(endpoint === "agent" ? agent!.projectKey : workerFeedKey(user.id), schedule);
    const beat = setInterval(() => {
      if (ended) return;
      notify("heartbeat", { cursor });
      void auth.authenticate(req).then(
        async (u) => {
          if (!u || u.id !== user.id || u.audience !== user.audience) {
            // A token that only ran out ends the stream so the client reconnects with a fresh one; access that ended is final.
            const lapsed = !u && (await auth.expired?.(req).catch(() => false)) === true;
            return stream.end(lapsed ? undefined : new EventsError("forbidden", "your access to this endpoint ended", { reason: "access_lost" }));
          }
          void renew().catch(() => undefined);
          schedule();
        },
        () => undefined,
      );
    }, heartbeatMs);
    const maxAge = setTimeout(() => stream.end(), this.o.maxStreamMs ?? MAX_STREAM_MS);

    active(first.truncated ?? false);
    emit(first);
    void renew().catch(() => undefined);
    if (first.hasMore) schedule();
    await done;
    return result;
  }
}

function errorObject(err: EventsError): EventsErrorObject {
  return { code: err.code, message: err.message, ...(err.data === undefined ? {} : { data: err.data }) } as EventsErrorObject;
}
