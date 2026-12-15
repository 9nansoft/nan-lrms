// `--check-db`: what the hospital's IT sees before installing the service.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { checkDatabase } from '../../../agent/src/db/check';
import { HOSXP_TABLES } from '../../../agent/src/db/tables';
import type { DatabaseConfig } from '../../../agent/src/config';

const CONFIG: DatabaseConfig = {
  type: 'mysql',
  host: '10.0.0.1',
  port: 3306,
  user: 'nnlrms_agent',
  password: 'top-secret',
  database: 'hos',
  ssl: false,
  maxConnections: 2,
  queryTimeoutSeconds: 60,
};

async function check(failures: Record<string, string>) {
  const lines: string[] = [];
  const ok = await checkDatabase(CONFIG, (line) => lines.push(line), async () => ({
    query: async (sql) => {
      const table = /FROM (\w+)/.exec(sql)![1];
      if (failures[table]) throw new Error(failures[table]);
      return [];
    },
    close: async () => {},
    discard: () => {},
  }));
  return { ok, output: lines.join('\n') };
}

describe('checkDatabase', () => {
  it('passes when every table can be read', async () => {
    expect((await check({})).ok).toBe(true);
  });

  it('names a required table that cannot be read', async () => {
    const { ok, output } = await check({ person_anc: 'denied' });
    expect(ok).toBe(false);
    expect(output).toContain('person_anc');
  });

  it('passes without a form the hospital does not use, but says so', async () => {
    const table = 'asm_first_pregnant_pt_nan';
    const { ok, output } = await check({ [table]: `Table 'hos.${table}' doesn't exist` });
    expect(ok).toBe(true);
    expect(output).toContain(table);
  });

  it('reports a failed connection without printing the password', async () => {
    const lines: string[] = [];
    const ok = await checkDatabase(CONFIG, (l) => lines.push(l), async () => {
      throw new Error('refused');
    });
    expect(ok).toBe(false);
    expect(lines.join('\n')).not.toContain('top-secret');
  });
});

describe('create-user-*.sql', () => {
  it.each(['mysql', 'postgresql'])('%s grants SELECT on every table, and nothing more', (type) => {
    const sql = readFileSync(
      resolve(__dirname, `../../../agent/package/create-user-${type}.sql`),
      'utf8',
    );
    for (const { name } of HOSXP_TABLES) expect(sql).toMatch(new RegExp(`\\b${name}\\b`));
    const grants = [...sql.matchAll(/^GRANT (.+?) ON/gm)].map((m) => m[1]);
    expect(new Set(grants.filter((g) => g !== 'USAGE'))).toEqual(new Set(['SELECT']));
  });
});
