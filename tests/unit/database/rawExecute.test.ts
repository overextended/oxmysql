import { describe, test, expect, beforeEach, spyOn } from 'bun:test';
import { resetNatives, setConvar } from '../../setup';
import { resetDb, setConnectionFactory, createFakeConnection, type FakeConnection } from '../../helpers/db';
import * as config from 'config';

const { createConnectionPool } = await import('database/pool');
await createConnectionPool();
const { rawExecute } = await import('database/rawExecute');

let conn: FakeConnection;

beforeEach(() => {
  resetNatives();
  setConvar('mysql_debug', 'false');
  config.setDebug();
  resetDb();
  conn = createFakeConnection();
  setConnectionFactory(() => conn);
});

describe('rawExecute', () => {
  test('executes once per parameter set in a batch', async () => {
    conn.queue.push({ affectedRows: 1, insertId: 1 }, { affectedRows: 1, insertId: 2 });
    await rawExecute('res', 'INSERT INTO t (a) VALUES (?)', [[1], [2]]);

    const executes = conn.calls.filter((c) => c.op === 'execute');
    expect(executes).toHaveLength(2);
    expect(executes[0].arg.sql).toBe('INSERT INTO t (a) VALUES (?)');
  });

  test('pads a short value row with null up to the placeholder count', async () => {
    await rawExecute('res', 'INSERT INTO t (a, b) VALUES (?, ?)', [[1]]);
    const exec = conn.calls.find((c) => c.op === 'execute');
    expect(exec!.arg.values).toEqual([1, null]);
  });

  test('prepare (unpack) returns a single scalar for a one-column row', async () => {
    // The scalar/row unwrap happens in the callback branch (how `prepare` runs).
    conn.queue.push([{ id: 7 }]);
    let received: unknown;
    await rawExecute('res', 'SELECT id FROM t WHERE a = ?', [[1]], (r) => (received = r), true, true);
    expect(received).toBe(7);
  });

  test('surfaces an execute error through the callback', async () => {
    conn.failOn.execute = new Error('exec failed');
    const args: any[] = [];
    await rawExecute('res', 'INSERT INTO t VALUES (?)', [[1]], (...a) => args.push(a), true);
    expect(String(args[0][1])).toContain('exec failed');
  });

  test('reports a parse error before reaching the connection', async () => {
    const args: any[] = [];
    await rawExecute('res', 123 as any, [[1]], (...a) => args.push(a), true);
    expect(String(args[0][1])).toContain('Expected query to be a string');
    expect(conn.calls).toHaveLength(0);
  });

  test('spreads a multi-result-set response into separate entries', async () => {
    conn.queue.push([{ a: 1 }, { b: 2 }]);
    const result = await rawExecute('res', 'SELECT a; SELECT b', [[1]]);
    expect(result).toEqual([{ a: 1 }, { b: 2 }]);
  });

  test('prepare (unpack) returns a whole row when it has multiple columns', async () => {
    conn.queue.push([{ id: 7, name: 'x' }]);
    let received: unknown;
    await rawExecute('res', 'SELECT id, name FROM t WHERE a = ?', [[1]], (r) => (received = r), true, true);
    expect(received).toEqual({ id: 7, name: 'x' });
  });

  test('a callback that throws a SCRIPT ERROR string is swallowed', async () => {
    const logSpy = spyOn(console, 'log').mockImplementation(() => {});
    await rawExecute(
      'res',
      'INSERT INTO t VALUES (?)',
      [[1]],
      () => {
        throw 'SCRIPT ERROR: boom';
      },
      true
    );
    expect(logSpy).toHaveBeenCalled();
    logSpy.mockRestore();
  });

  test('flushes profiler batches every 100 statements with contiguous offsets', async () => {
    setConvar('mysql_debug', 'true');
    config.setDebug();
    const logSpy = spyOn(console, 'log').mockImplementation(() => {});
    const originalQuery = conn.query.bind(conn);
    let pending = 0;
    conn.execute = async (sql: string, values?: any) => {
      pending++;
      return originalQuery(sql, values);
    };
    conn.query = async (sql: string, values?: any) => {
      if (sql.includes('INFORMATION_SCHEMA.PROFILING')) {
        const count = Math.min(pending, 100);
        pending = 0;
        return [Array.from({ length: count }, () => ({ duration: '1.0000' })), []];
      }
      if (sql === 'SET profiling_history_size = 0') pending = 0;
      return originalQuery(sql, values);
    };

    const params = Array.from({ length: 150 }, (_, i) => [i]);
    await rawExecute('res', 'INSERT INTO t (a) VALUES (?)', params);

    const logged = logSpy.mock.calls.map((c) => String(c[0]));
    logSpy.mockRestore();
    expect(logged).toHaveLength(150);
    for (let i = 0; i < 150; i++) expect(logged[i]).toContain(`[${i}]`);
  });

  test('passes a failed connection checkout to the callback instead of rejecting', async () => {
    setConnectionFactory(() => {
      throw new Error('connect ECONNREFUSED 127.0.0.1:3306');
    });
    const args: any[] = [];
    await rawExecute('res', 'SELECT 1', [], (...a) => args.push(a), true);
    expect(args[0][0]).toBeNull();
    expect(String(args[0][1])).toContain('ECONNREFUSED');
  });
});
