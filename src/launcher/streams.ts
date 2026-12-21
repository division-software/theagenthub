import type { IncomingMessage, ServerResponse } from "node:http";
import type { ChangeFeed } from "../messages/changes.js";
import type { Machine, User } from "../projects/store.js";
import type { Authenticator } from "../server/auth.js";
import { LauncherError, type LauncherService } from "./service.js";

export const LAUNCHER_PING_MS = 30_000;
export const LAUNCHER_MAX_STREAM_MS = 60 * 60 * 1000;

export type LauncherEndReason = "replaced" | "revoked" | "unauthorized" | "reconnect" | "shutdown";

export interface LauncherStreamOptions {
  launchers: LauncherService;
  auth: Authenticator;
  /** Signals `machine:<id>` when a command is queued for the machine, on any hub instance. */
  feed?: ChangeFeed;
  pingMs?: number;
  maxStreamMs?: number;
}

interface Open {
  machineId: string;
  end(reason: LauncherEndReason): void;
}

/**
 * `GET /api/launcher/stream?machine=<id>`: the server-sent event stream a machine's `agenthub launcher` keeps open,
 * so the hub can reach it without the machine listening on any port. It opens with a `hello` event. Later
 * milestones send commands down it. Each ping re-checks the launcher credential and the machine, and renews the
 * machine's last-seen time, which is what makes it show as online. One stream per machine: a newer one replaces
 * the older. It ends with an `end` event whose reason is `replaced`, `revoked`, `unauthorized`, `reconnect` (after
 * an hour, as the credential's access token is renewed) or `shutdown`.
 */
export class LauncherStreams {
  private readonly open = new Map<string, Open>();

  constructor(private readonly o: LauncherStreamOptions) {}

  get size(): number {
    return this.open.size;
  }

  serve(req: IncomingMessage, res: ServerResponse, user: User, machine: Machine): void {
    // The launcher hung up while its request was being checked: "close" has fired already, so nothing would end this
    // stream, and it would take the place of the one the launcher opened since.
    if (res.destroyed || req.socket.destroyed) return;
    this.open.get(machine.id)?.end("replaced");
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write(`retry: 5000\n\n`);

    let ended = false;
    const send = (event: string, data: unknown) => {
      if (!ended) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    // Pending commands go out on connect, on each signal, and again on each ping until the launcher acknowledges
    // them; it ignores ones it already has. At most one read runs at a time.
    let reading = false;
    let again = false;
    const pushCommands = async () => {
      if (ended) return;
      if (reading) {
        again = true;
        return;
      }
      reading = true;
      try {
        do {
          again = false;
          for (const c of await this.o.launchers.pending(machine.id)) send("command", { command_id: c.id, kind: c.kind, ...c.payload });
        } while (again && !ended);
      } catch (err) {
        console.error("launcher commands read failed", err);
      } finally {
        reading = false;
      }
    };
    const off = this.o.feed?.subscribe(`machine:${machine.id}`, () => void pushCommands());
    const ping = setInterval(() => {
      if (ended) return;
      res.write(`: ping\n\n`);
      void this.o.auth.authenticate(req).then(
        async (u) => {
          if (!u || u.id !== user.id || u.familyId !== user.familyId) {
            // Revoking a machine revokes its credential too: when that happened on another instance, the credential is
            // refused before the machine is looked at, and the launcher must still hear it was revoked.
            const gone = await this.o.launchers.machineRevoked(machine.id).catch(() => false);
            return stream.end(gone ? "revoked" : "unauthorized");
          }
          try {
            await this.o.launchers.touch(u, machine.id);
            await pushCommands();
          } catch (err) {
            if (err instanceof LauncherError) stream.end(err.code === "MACHINE_REVOKED" ? "revoked" : "unauthorized");
            else console.error("launcher ping failed", err);
          }
        },
        () => undefined,
      );
    }, this.o.pingMs ?? LAUNCHER_PING_MS);
    const maxAge = setTimeout(() => stream.end("reconnect"), this.o.maxStreamMs ?? LAUNCHER_MAX_STREAM_MS);

    const stream: Open = {
      machineId: machine.id,
      end: (reason) => {
        if (ended) return;
        send("end", { reason });
        cleanup();
        res.end();
      },
    };
    const cleanup = () => {
      ended = true;
      off?.();
      clearInterval(ping);
      clearTimeout(maxAge);
      if (this.open.get(machine.id) === stream) this.open.delete(machine.id);
    };
    this.open.set(machine.id, stream);
    res.on("close", cleanup);
    send("hello", { machine_id: machine.id, name: machine.name, ping_ms: this.o.pingMs ?? LAUNCHER_PING_MS });
    void pushCommands();
  }

  /** Ends a machine's stream on this instance at once, e.g. after it was revoked here. */
  end(machineId: string, reason: LauncherEndReason): void {
    this.open.get(machineId)?.end(reason);
  }

  closeAll(): void {
    for (const s of [...this.open.values()]) s.end("shutdown");
  }
}
