// The assessment rows an agent sends for a hospital the server cannot read.
// What must hold: nothing is lost when the payload is cut to size, a form
// the window did not see whole is never pruned by, and the server does not
// trust the shape of what arrives.
import { describe, it, expect, vi } from 'vitest';
import {
  ASSESSMENT_BUNDLE_FORM_BYTES,
  bundleNeedsPush,
  createBundleAssessmentSource,
  pullAssessmentBundle,
  readAssessmentBundle,
} from '@/lib/assessment-bundle';
import { missingFormTable, type AssessmentSource } from '@/lib/assessment-source';
import { MATERNITY_ASSESSMENT_FORMS } from '@/config/maternity-assessments';

const FORM = MATERNITY_ASSESSMENT_FORMS.find((f) => f.key === 'after_birth')!;
const NOW = new Date('2026-12-15T05:00:00Z');

function source(over: Partial<AssessmentSource> = {}): AssessmentSource {
  return {
    readSince: vi.fn(async () => []),
    readWindow: vi.fn(async () => ({ rows: [], complete: true })),
    readMetadata: vi.fn(async () => ({ forms: [], items: [] })),
    ...over,
  };
}

const row = (pk: number, over: Record<string, unknown> = {}) => ({ [FORM.pkColumn]: pk, ...over });
/** Answer for FORM only; the other two forms are empty. */
const onlyForm =
  <T>(answer: T, empty: T) =>
  async (form: { table: string }) =>
    form.table === FORM.table ? answer : empty;

describe('missingFormTable', () => {
  it('reads the whole table name from either database', () => {
    expect(missingFormTable(`Table 'hos.${FORM.table}' doesn't exist`)).toBe(FORM.table);
    expect(missingFormTable(`Table '${FORM.table}' doesn't exist`)).toBe(FORM.table);
    expect(missingFormTable(`relation "${FORM.table}" does not exist`)).toBe(FORM.table);
    expect(missingFormTable('connection lost')).toBeNull();
    // PostgreSQL tells a missing table from a denied one; a denial is a fault.
    expect(missingFormTable(`permission denied for table ${FORM.table}`)).toBeNull();
  });

  it('reads the denial MySQL gives instead when grants are per table', () => {
    const denied = "SELECT command denied to user 'a'@'10.0.0.5' for table";
    expect(missingFormTable(`${denied} '${FORM.table}'`)).toBe(FORM.table);
    expect(missingFormTable(`${denied} \`hos\`.\`${FORM.table}\``)).toBe(FORM.table);
  });
});

describe('pullAssessmentBundle', () => {
  it('reads above the cursor, drops empty columns and brings the labels', async () => {
    const src = source({
      readSince: vi.fn(onlyForm([row(8, { asm_text1: '120', asm_text2: null, asm_text3: '' })], [])),
    });
    const bundle = await pullAssessmentBundle(src, { [FORM.table]: '7' }, { includeWindow: false });

    expect(src.readSince).toHaveBeenCalledWith(FORM, '7');
    expect(bundle.records[FORM.table]).toEqual({
      cursor: '7',
      rows: [{ [FORM.pkColumn]: 8, asm_text1: '120' }],
    });
    expect(bundle.metadata).toEqual({ forms: [], items: [] });
    expect(bundleNeedsPush(bundle)).toBe(true);
  });

  it('asks for no labels and needs no push when nothing is new', async () => {
    const src = source();
    const bundle = await pullAssessmentBundle(src, {}, { includeWindow: false });
    expect(src.readMetadata).not.toHaveBeenCalled();
    expect(bundleNeedsPush(bundle)).toBe(false);
  });

  it('keeps the oldest rows when a page is too big, and calls a cut window incomplete', async () => {
    const big = 'ก'.repeat(ASSESSMENT_BUNDLE_FORM_BYTES / 3 / 2);
    const rows = [1, 2, 3].map((pk) => row(pk, { asm_memo1: big }));
    const bundle = await pullAssessmentBundle(
      source({
        readSince: onlyForm(rows, []),
        readWindow: onlyForm({ rows, complete: true }, { rows: [], complete: true }),
      }),
      {},
      { includeWindow: true, now: NOW },
    );
    const records = bundle.records[FORM.table];
    expect('rows' in records && records.rows.map((r) => r[FORM.pkColumn])).toEqual([1]);
    expect(bundle.window!.tables[FORM.table]).toMatchObject({ complete: false });
    expect(bundle.window!.since).toBe('2026-12-08');
  });

  it('reports a failed form without losing the others', async () => {
    const bundle = await pullAssessmentBundle(
      source({
        readSince: async (form) => {
          if (form.table === FORM.table) throw new Error('denied');
          return [];
        },
      }),
      {},
      { includeWindow: false },
    );
    expect(bundle.records[FORM.table]).toEqual({ error: 'denied' });
    expect(Object.keys(bundle.records)).toHaveLength(3);
  });
});

describe('readAssessmentBundle', () => {
  const pushed = (over: Record<string, unknown> = {}) => ({
    records: { [FORM.table]: { cursor: '7', rows: [row(8), 'junk', null] } },
    metadata: null,
    window: null,
    ...over,
  });

  it('keeps known forms only and drops malformed rows', () => {
    const bundle = readAssessmentBundle(
      pushed({
        records: {
          [FORM.table]: { cursor: '7', rows: [row(8), 'junk', null] },
          patient: { cursor: '0', rows: [{ hn: '1' }] },
        },
      }),
      NOW,
    )!;
    expect(bundle.records).toEqual({ [FORM.table]: { cursor: '7', rows: [row(8)] } });
  });

  it('rejects what is not a bundle', () => {
    expect(readAssessmentBundle(null)).toBeNull();
    expect(readAssessmentBundle({ hints: {} })).toBeNull();
    expect(
      readAssessmentBundle({ records: { [FORM.table]: { cursor: "0' OR 1", rows: [] } } })!.records,
    ).toEqual({});
  });

  it('ignores a window that reaches further back than the server would', () => {
    const window = (since: string) => ({
      window: { since, tables: { [FORM.table]: { rows: [], complete: true } } },
    });
    expect(readAssessmentBundle(pushed(window('2026-12-08')), NOW)!.window).not.toBeNull();
    expect(readAssessmentBundle(pushed(window('2020-01-01')), NOW)!.window).toBeNull();
  });
});

describe('createBundleAssessmentSource', () => {
  const bundleAt = (cursor: string) =>
    readAssessmentBundle({ records: { [FORM.table]: { cursor, rows: [row(8)] } } })!;

  it('serves the rows read from the same or an earlier position', async () => {
    const src = createBundleAssessmentSource(bundleAt('5'));
    await expect(src.readSince(FORM, '7')).resolves.toEqual([row(8)]);
  });

  it('refuses rows read above the cursor — they would hide a gap', async () => {
    const src = createBundleAssessmentSource(bundleAt('7'));
    await expect(src.readSince(FORM, '5')).rejects.toThrow(/cursor/);
  });

  it('never calls a missing window complete', async () => {
    const src = createBundleAssessmentSource(bundleAt('7'));
    await expect(src.readWindow(FORM, '2026-12-08')).resolves.toEqual({ rows: [], complete: false });
  });
});
