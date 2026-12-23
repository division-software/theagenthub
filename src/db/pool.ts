import pg from "pg";

/**
 * The hub's connection pool. An idle connection the database closes (a restart, a failover) is an `error` event on the
 * pool, and an unhandled one ends the process; the pool replaces the connection by itself.
 */
export function createPool(connectionString: string, max = 10): pg.Pool {
  const pool = new pg.Pool({ connectionString, max });
  pool.on("error", (err) => console.error("database connection lost", err.message));
  return pool;
}
