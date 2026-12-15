// The agent's direct-database session: a small fixed number of connections
// shared by every query of a cycle. The pull fires five queries at once; the
// hospital's database must never see more than the configured number.
import { describe, it, expect, vi } from 'vitest';
import { openDbSession, type DbConnection } from '../../../agent/src/db/session';

function connection(over: Partial<DbConnection> = {}): DbConnection {
  return {
    query: vi.fn(async () => [{ ok: 1 }]),
    close: vi.fn(async () => {}),
    discard: vi.fn(),
    ...over,
  };
}

describe('openDbSession', () => {
  it('never runs more queries at once than maxConnections', async () => {
    let active = 0;
    let peak = 0;
    const connect = vi.fn(async () =>
      connection({
        query: async () => {
          active += 1;
          peak = Math.max(peak, active);
          await new Promise((r) => setTimeout(r, 5));
          active -= 1;
          return [];
        },
      }),
    );
    const session = await openDbSession(connect, 2);
    await Promise.all(Array.from({ length: 8 }, () => session.run('SELECT 1')));

    expect(peak).toBe(2);
    expect(connect).toHaveBeenCalledTimes(2);
    expect(session.stats().queries).toBe(8);
  });

  it('fails immediately when the first connection cannot be opened', async () => {
    const connect = vi.fn(async () => {
      throw new Error('refused');
    });
    await expect(openDbSession(connect, 2)).rejects.toThrow('refused');
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it('drops a connection whose query failed and keeps serving on a new one', async () => {
    const bad = connection({
      query: vi.fn(async () => {
        throw new Error('timeout');
      }),
    });
    const good = connection();
    const connect = vi.fn().mockResolvedValueOnce(bad).mockResolvedValue(good);
    const session = await openDbSession(connect, 1);

    await expect(session.run('SELECT 1')).rejects.toThrow('timeout');
    expect(bad.discard).toHaveBeenCalled();
    await expect(session.run('SELECT 2')).resolves.toEqual([{ ok: 1 }]);
  });

  it('releases its slot when a replacement connection cannot be opened', async () => {
    const bad = connection({
      query: vi.fn(async () => {
        throw new Error('lost');
      }),
    });
    const connect = vi
      .fn()
      .mockResolvedValueOnce(bad)
      .mockRejectedValueOnce(new Error('still down'))
      .mockResolvedValue(connection());
    const session = await openDbSession(connect, 1);
    await expect(session.run('SELECT 1')).rejects.toThrow('lost');
    await expect(session.run('SELECT 1')).rejects.toThrow('still down');
    await expect(session.run('SELECT 1')).resolves.toEqual([{ ok: 1 }]);
  });

  it('refuses anything that is not a single read', async () => {
    const conn = connection();
    const session = await openDbSession(async () => conn, 1);
    await expect(session.run("UPDATE patient SET fname = 'x'")).rejects.toThrow(/SELECT/);
    await expect(session.run('  DELETE FROM patient')).rejects.toThrow(/SELECT/);
    expect(conn.query).not.toHaveBeenCalled();
  });

  it('closes every connection', async () => {
    const conn = connection();
    const session = await openDbSession(async () => conn, 2);
    await session.run('SELECT 1');
    await session.close();
    expect(conn.close).toHaveBeenCalledTimes(1);
  });
});
