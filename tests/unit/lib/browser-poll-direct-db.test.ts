// The pull with a direct SQL runner (the agent's database mode): the same
// feeds, no BMS session, and the assessment rows travel with the push.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { HOSXP_TABLES } from '../../../agent/src/db/tables';
import { MATERNITY_ASSESSMENT_FORMS } from '@/config/maternity-assessments';

const FORM = MATERNITY_ASSESSMENT_FORMS[0];
const pushes: Record<string, unknown>[] = [];

beforeEach(() => {
  vi.resetModules(); // the poll keeps its cadence in module state
  pushes.length = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (!url.startsWith('https://lrms.example/')) throw new Error(`unexpected call to ${url}`);
      if (init?.method === 'POST' && url.endsWith('/push')) {
        pushes.push(JSON.parse(String(init.body)));
        return Response.json({ success: true });
      }
      return Response.json({
        newbornCutoff: '2026-12-01',
        assessmentCursors: { [FORM.table]: '7' },
        referralArrivalProbe: [{ cid: '1007000100131', since: '2026-12-01' }],
      });
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

async function poll(runSql: (sql: string) => Promise<Record<string, unknown>[]>) {
  const { runBrowserPoll } = await import('@/lib/browser-poll');
  return () =>
    runBrowserPoll({
      runSql,
      pushUrl: 'https://lrms.example/push',
      authenticityUrl: 'https://lrms.example/authenticity',
      pushHeaders: { authorization: 'Bearer k' },
    });
}

const ANC_MASTER = {
  person_anc_id: 1,
  preg_no: 1,
  hn: '1',
  patient_name: 'นางทดสอบ ระบบ',
  fname: 'ทดสอบ',
  lname: 'ระบบ',
  cid: '1007000100131',
  birthday: '1996-01-01',
};

describe('runBrowserPoll with a direct SQL runner', () => {
  it('sends the assessment rows and no session', async () => {
    const run = await poll(async (sql) =>
      new RegExp(`FROM ${FORM.table} t`).test(sql) && sql.includes(`${FORM.pkColumn} > 7`)
        ? [{ [FORM.pkColumn]: 8, an: 'AN1' }]
        : [],
    );
    const result = await run();

    expect(result.error).toBeUndefined();
    expect(result.assessments).toEqual({ rowsRead: 1 });
    expect(pushes).toHaveLength(1);
    expect(pushes[0]).not.toHaveProperty('bms_session_id');
    expect(pushes[0]).not.toHaveProperty('hosxp');
    expect(pushes[0].assessments).toMatchObject({
      bundle: { records: { [FORM.table]: { cursor: '7', rows: [{ an: 'AN1' }] } } },
    });
  });

  it('re-reads the window once an hour, not every cycle', async () => {
    const windowReads: string[] = [];
    const run = await poll(async (sql) => {
      if (sql.includes('assessment_head_datetime >=')) windowReads.push(sql);
      return [];
    });
    await run();
    await run();
    expect(windowReads).toHaveLength(3); // three forms, first cycle only
    expect(pushes).toHaveLength(1); // an idle second cycle pushes nothing
  });

  it('touches only the tables the read-only account is granted', async () => {
    const seen = new Set<string>();
    const run = await poll(async (sql) => {
      for (const m of sql.matchAll(/\b(?:FROM|JOIN)\s+([a-z_0-9]+)/g)) seen.add(m[1]);
      if (/^\s*SELECT (hn|cid), fname/.test(sql)) return [ANC_MASTER];
      if (sql.includes('FROM assessment_form')) return [{ assessment_form_id: 1 }];
      if (sql.includes('FROM person_anc pa') && sql.includes('patient_name')) return [ANC_MASTER];
      if (sql.includes(`FROM ${FORM.table} t`)) return [{ [FORM.pkColumn]: 8 }];
      return [];
    });
    await run();
    expect([...seen].sort()).toEqual(HOSXP_TABLES.map((t) => t.name).sort());
  });
});
