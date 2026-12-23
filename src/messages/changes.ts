import { EventEmitter } from "node:events";
import type pg from "pg";

/**
 * "Something new in project X" signals, for pushing inboxes to streaming clients.
 *
 * A signal carries no content: listeners re-read the inbox, so visibility rules stay in
 * one place. With Postgres, a trigger on new messages and events calls pg_notify, so a
 * message sent through any hub instance reaches streams on every instance. In memory,
 * the store publishes directly.
 */
export interface ChangeFeed {
  subscribe(projectKey: string, fn: () => void): () => void;
  close(): Promise<void>;
}

export const CHANNEL = "agenthub_changes";

/** The feed key for "something new in one person's worker log": wakes their orchestrator's event streams. */
export const workerFeedKey = (userId: string) => `worker:${userId}`;

export class LocalChangeFeed implements ChangeFeed {
  private readonly emitter = new EventEmitter();

  constructor() {
    // One listener per open stream; the stream hub caps how many there are.
    this.emitter.setMaxListeners(0);
  }

  publish(projectKey: string): void {
    this.emitter.emit(projectKey);
  }

  subscribe(projectKey: string, fn: () => void): () => void {
    this.emitter.on(projectKey, fn);
    return () => this.emitter.off(projectKey, fn);
  }

  async close(): Promise<void> {
    this.emitter.removeAllListeners();
  }
}

/**
 * LISTENs on a dedicated connection and re-emits each notification locally. When the
 * connection drops it reconnects with backoff and then signals every project, so streams
 * re-check anything they might have missed in between.
 */
export class PgChangeFeed implements ChangeFeed {
  private readonly local = new LocalChangeFeed();
  private client: pg.PoolClient | undefined;
  private closed = false;
  private retryMs = 1000;
  private readonly projects = new Map<string, number>();

  constructor(private readonly pool: pg.Pool) {}

  async start(): Promise<void> {
    if (this.closed) return;
    let client: pg.PoolClient | undefined;
    try {
      client = await this.pool.connect();
      const c = client;
      client.on("notification", (n) => {
        if (n.channel === CHANNEL && n.payload) this.local.publish(n.payload);
      });
      client.on("error", () => this.reconnect(c));
      client.on("end", () => this.reconnect(c));
      await client.query(`LISTEN ${CHANNEL}`);
      const wasDown = this.client === undefined && this.retryMs > 1000;
      this.client = client;
      this.retryMs = 1000;
      if (wasDown) for (const key of this.projects.keys()) this.local.publish(key);
    } catch (err) {
      console.error("change feed: LISTEN failed, retrying", (err as Error).message);
      client?.release(true);
      this.scheduleRetry();
    }
  }

  private reconnect(client: pg.PoolClient) {
    if (this.client !== client) return;
    this.client = undefined;
    client.release(true);
    this.scheduleRetry();
  }

  private scheduleRetry() {
    if (this.closed) return;
    const wait = this.retryMs;
    this.retryMs = Math.min(this.retryMs * 2, 30_000);
    setTimeout(() => void this.start(), wait).unref();
  }

  subscribe(projectKey: string, fn: () => void): () => void {
    this.projects.set(projectKey, (this.projects.get(projectKey) ?? 0) + 1);
    const off = this.local.subscribe(projectKey, fn);
    return () => {
      off();
      const n = (this.projects.get(projectKey) ?? 1) - 1;
      if (n) this.projects.set(projectKey, n);
      else this.projects.delete(projectKey);
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    const c = this.client;
    this.client = undefined;
    if (c) {
      await c.query(`UNLISTEN ${CHANNEL}`).catch(() => undefined);
      c.release();
    }
    await this.local.close();
  }
}
