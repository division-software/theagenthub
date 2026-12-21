import { EventEmitter } from "node:events";
import pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { PgStore } from "../src/db/pg-store.js";
import { createPool } from "../src/db/pool.js";
import { Sealer } from "../src/db/seal.js";
import { PgChangeFeed } from "../src/messages/changes.js";

const sealer = new Sealer(Buffer.alloc(32, 1).toString("base64"));

/** A pool with one fake client, counting how many are out. */
function fakePool(query: (sql: string, client: EventEmitter) => Promise<{ rows: unknown[] }>) {
  const client = Object.assign(new EventEmitter(), { query: (sql: string) => query(sql, client), release: vi.fn((destroy?: boolean) => {
    out.n--;
    if (destroy) client.emit("end"); // as a real client does when its connection closes
  }) });
  const out = { n: 0 };
  const pool = { connect: async () => (out.n++, client) } as unknown as pg.Pool;
  return { pool, client, out };
}

describe("losing the database connection", () => {
  it("doesn't take the hub down when an idle connection drops", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const pool = createPool("postgres://nobody@127.0.0.1:1/none", 2);
    try {
      expect(() => pool.emit("error", new Error("terminating connection due to administrator command"))).not.toThrow();
      expect(quiet).toHaveBeenCalledOnce();
    } finally {
      quiet.mockRestore();
      await pool.end();
    }
  });

  it("fails the call, not the hub, when a connection drops inside a transaction", async () => {
    let handled: boolean | undefined;
    const { pool, client, out } = fakePool(async (sql, c) => {
      if (sql === "BEGIN") return { rows: [] };
      handled ??= c.listenerCount("error") > 0 && c.emit("error", new Error("connection lost"));
      throw new Error("connection lost");
    });
    await expect(new PgStore(pool, sealer).removeAgent("u", "p", "n")).rejects.toThrow("connection lost");
    expect(handled).toBe(true);
    expect(out.n).toBe(0);
    // The pool reuses clients, so nothing is left on this one.
    expect(client.listenerCount("error")).toBe(0);
  });

  it("gives the connection back each time LISTEN fails", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.useFakeTimers();
    try {
      const { pool, client, out } = fakePool(async () => {
        throw new Error("the database system is shutting down");
      });
      const feed = new PgChangeFeed(pool);
      await feed.start();
      await vi.advanceTimersByTimeAsync(20_000);
      // After 0, 1, 3, 7 and 15 seconds: one retry follows each failure, though the closed connection reports its end too.
      expect(client.release).toHaveBeenCalledTimes(5);
      expect(out.n).toBe(0);
      await feed.close();
    } finally {
      vi.useRealTimers();
      quiet.mockRestore();
    }
  });
});

const url = process.env.AGENTHUB_TEST_DATABASE_URL;
describe.skipIf(!url)("losing the database connection: postgres", () => {
  it("keeps working on new connections after its idle ones were terminated", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const pool = createPool(url!, 3);
    const other = new pg.Client({ connectionString: url });
    await other.connect();
    try {
      const pids = await Promise.all([1, 2, 3].map(async () => (await pool.query("SELECT pg_backend_pid() AS pid, pg_sleep(0.05)")).rows[0].pid as number));
      await other.query("SELECT pg_terminate_backend(pid) FROM unnest($1::int[]) AS pid", [[...new Set(pids)]]);
      for (let i = 0; i < 50 && pool.totalCount; i++) await new Promise((r) => setTimeout(r, 20));
      expect((await pool.query("SELECT 1 AS one")).rows).toEqual([{ one: 1 }]);
    } finally {
      quiet.mockRestore();
      await other.end();
      await pool.end();
    }
  });
});
