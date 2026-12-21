import type { IncomingMessage, ServerResponse } from "node:http";
import type { ChangeFeed } from "../messages/changes.js";
import type { MessagingService } from "../messages/service.js";
import type { Agent, Store, User } from "../projects/store.js";
import type { Authenticator } from "./auth.js";

/**
 * `GET /api/stream`: a server-sent event stream of one agent's new inbox items, for
 * plugins and sidecars that can listen (hooks can't; they poll `/api/inbox`).
 *
 * Each `inbox` event has the same shape as `/api/inbox`, but holds only items that are
 * new since the last one, and it moves the agent's cursors the same way. The stream ends
 * with an `end` event when the agent leaves, is replaced or loses access, when the token
 * stops working, or after MAX_STREAM_MS, and the client reconnects.
 *
 * With `idle: true` (`?idle=1`) the stream is a wake listener: a harness that went idle
 * keeps it open so a new message can start a turn (`agenthub wait`). The agent is marked
 * idle, and each ping renews its lease, so it shows as idle rather than offline and
 * pooled requests still reach it while it waits.
 */

export const PING_MS = 30_000;
export const MAX_STREAM_MS = 60 * 60 * 1000;
/** Each idle session that can be woken holds one, so this allows several sessions per user. */
export const MAX_STREAMS_PER_USER = 10;

export type EndReason = "left" | "replaced" | "revoked" | "unauthorized" | "reconnect" | "shutdown";

export interface StreamHubOptions {
  feed: ChangeFeed;
  messages: MessagingService;
  store: Store;
  auth: Authenticator;
  pingMs?: number;
  maxStreamMs?: number;
}

interface Open {
  userId: string;
  end(reason: EndReason): void;
}

export class StreamHub {
  private readonly open = new Set<Open>();

  constructor(private readonly o: StreamHubOptions) {}

  /** Streams open in this process. */
  get size(): number {
    return this.open.size;
  }

  serve(
    req: IncomingMessage,
    res: ServerResponse,
    user: User,
    agent: Agent,
    opts: { idle?: boolean; directives?: boolean; /** Whether the agent's harness holds an MCP events stream open; the CLI stands down then. */ eventsSubscriber?: (agentId: string) => boolean } = {},
  ): void {
    // The client hung up while its request was being checked: "close" has fired already, so nothing would end the stream.
    if (res.destroyed || req.socket.destroyed) return;
    if ([...this.open].filter((s) => s.userId === user.id).length >= MAX_STREAMS_PER_USER) {
      res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "30" });
      res.end(JSON.stringify({ error: "TOO_MANY_STREAMS", message: `at most ${MAX_STREAMS_PER_USER} open streams per user` }));
      return;
    }
    const { messages, store, feed, auth } = this.o;
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
      // Stops nginx and similar proxies from buffering the stream.
      "X-Accel-Buffering": "no",
    });
    res.write(`retry: 5000\n\n`);

    let ended = false;
    let running = false;
    let again = false;
    // A wake listener marks the agent idle when it connects and renews it on every ping.
    let renew = Boolean(opts.idle);
    // What the last inbox event said about an events stream; a change is sent even with nothing new in the inbox.
    let reported = false;
    // While an events stream is open the reads below leave the cursors alone, so the same unseen items come back on
    // every wake and ping. What was already sent on this connection is kept here and not sent again; it is forgotten
    // when the stream closes, so the CLI that takes over announces it.
    const announced = new Set<string>();
    const handle = agent.handle;

    const send = (event: string, data: unknown) => {
      if (!ended) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    // Coalesces bursts of signals: at most one read runs, and one more follows if needed.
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
          const current = await store.getAgentByHandle(handle);
          if (!current) {
            const why = await store.handleRetiredReason(handle);
            return stream.end(why === "replaced" ? "replaced" : why === "revoked" ? "revoked" : "left");
          }
          // With an events stream open the harness gets directives from it, so this read leaves them queued.
          const subscriber = opts.eventsSubscriber?.(current.agentId) ?? false;
          const inbox = await messages.inbox(current, { includeSent: false, includeOtherProjects: false, directives: opts.directives === true && !subscriber, advance: !subscriber, stillWanted: () => !ended });
          if (ended) return;
          let fresh = inbox.messages.filter((m) => m.new);
          if (subscriber) {
            fresh = fresh.filter((m) => !announced.has(`m:${m.id}`));
            inbox.events = inbox.events.filter((e) => !announced.has(`e:${e.kind}:${e.agent_id}:${e.at}`));
            for (const m of fresh) announced.add(`m:${m.id}`);
            for (const e of inbox.events) announced.add(`e:${e.kind}:${e.agent_id}:${e.at}`);
          } else announced.clear();
          if (fresh.length || inbox.events.length || inbox.directives?.length || subscriber !== reported) {
            reported = subscriber;
            send("inbox", { agent_id: current.agentId, messages: fresh, events: inbox.events, ...(inbox.directives ? { directives: inbox.directives } : {}), events_subscriber: subscriber });
          }
          // After the inbox read, which moves the cursors, so this write doesn't undo them.
          if (renew) {
            renew = false;
            await messages.keepIdle(handle);
          }
        } while (again && !ended);
      } catch (err) {
        console.error("stream read failed", err);
      } finally {
        running = false;
      }
    };
    const schedule = () => void setImmediate(() => void pump());

    const off = feed.subscribe(agent.projectKey, schedule);
    // A ping keeps proxies from closing an idle stream. It also re-checks the token,
    // and re-reads the inbox in case a signal was missed.
    const ping = setInterval(() => {
      if (ended) return;
      res.write(`: ping\n\n`);
      void auth.authenticate(req).then((u) => {
        if (!u || u.id !== user.id) stream.end("unauthorized");
        else {
          if (opts.idle) renew = true;
          schedule();
        }
      }, () => undefined);
    }, this.o.pingMs ?? PING_MS);
    const maxAge = setTimeout(() => stream.end("reconnect"), this.o.maxStreamMs ?? MAX_STREAM_MS);

    const stream: Open = {
      userId: user.id,
      end: (reason) => {
        if (ended) return;
        send("end", { reason });
        ended = true;
        cleanup();
        res.end();
      },
    };
    const cleanup = () => {
      ended = true;
      off();
      clearInterval(ping);
      clearTimeout(maxAge);
      this.open.delete(stream);
    };
    this.open.add(stream);
    res.on("close", cleanup);
    schedule();
  }

  /** Ends every stream, so a deploy doesn't wait on them. Clients reconnect elsewhere. */
  closeAll(): void {
    for (const s of [...this.open]) s.end("shutdown");
  }
}
