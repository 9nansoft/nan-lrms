// One pull cycle's connections to the HOSxP database.
//
// The shared pull code fires several queries at once. They queue here for a
// small fixed number of connections, so the load on the hospital's database is
// bounded however many queries a cycle grows to. Nothing stays open between
// cycles.

export type DbRow = Record<string, unknown>;

export interface DbConnection {
  query(sql: string): Promise<DbRow[]>;
  close(): Promise<void>;
  /** Drop the connection at once, even with a query still running on it. */
  discard(): void;
}

export interface DbStats {
  queries: number;
  /** Time spent inside the database, summed over all queries. */
  totalMs: number;
  slowestMs: number;
}

export interface DbSession {
  run(sql: string): Promise<DbRow[]>;
  stats(): DbStats;
  close(): Promise<void>;
}

/**
 * The account should be read-only already; this catches a wrong statement
 * before it is ever sent.
 */
function assertRead(sql: string): void {
  if (!/^\s*SELECT\b/i.test(sql)) {
    throw new Error('agent ส่งได้เฉพาะคำสั่ง SELECT');
  }
}

export async function openDbSession(
  connect: () => Promise<DbConnection>,
  maxConnections: number,
): Promise<DbSession> {
  // Opened up front: a wrong host or password must end the cycle with one
  // clear error, not one per query.
  const idle: DbConnection[] = [await connect()];
  const waiting: (() => void)[] = [];
  const stats: DbStats = { queries: 0, totalMs: 0, slowestMs: 0 };
  let running = 0;

  async function takeSlot(): Promise<void> {
    if (running < maxConnections) {
      running += 1;
      return;
    }
    // The finishing query hands its slot over, so `running` is unchanged.
    await new Promise<void>((resolve) => waiting.push(resolve));
  }

  function releaseSlot(): void {
    const next = waiting.shift();
    if (next) next();
    else running -= 1;
  }

  return {
    async run(sql) {
      assertRead(sql);
      await takeSlot();
      try {
        const connection = idle.pop() ?? (await connect());
        const startedAt = Date.now();
        try {
          const rows = await connection.query(sql);
          idle.push(connection);
          return rows;
        } catch (error) {
          // After a timeout the connection may still be busy with the old
          // query, so a failed one is never reused.
          connection.discard();
          throw error;
        } finally {
          const elapsed = Date.now() - startedAt;
          stats.queries += 1;
          stats.totalMs += elapsed;
          stats.slowestMs = Math.max(stats.slowestMs, elapsed);
        }
      } finally {
        releaseSlot();
      }
    },
    stats: () => ({ ...stats }),
    async close() {
      await Promise.allSettled(idle.splice(0).map((connection) => connection.close()));
    },
  };
}
