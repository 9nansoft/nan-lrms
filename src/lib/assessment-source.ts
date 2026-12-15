// Where the maternity assessment forms ([LR]) are read from.
//
// The server normally reads them itself over the hospital's BMS session. A
// hospital whose agent talks to the HOSxP database directly has no such
// session, so the agent runs the same reads and sends the result along with
// its push. Both go through the one implementation here: only the function
// that executes the SQL differs.
import {
  ASSESSMENT_ROW_LIMIT,
  buildAssessmentItemsSql,
  buildAssessmentRecordsSqlFor,
  buildAssessmentReconcileSqlFor,
} from '@/config/hosxp-queries';
import {
  ASSESSMENT_RECONCILE_WINDOW_DAYS,
  ASSESSMENT_RECONCILE_WINDOW_MAX_PAGES,
  MATERNITY_ASSESSMENT_FORMS,
  type MaternityAssessmentForm,
} from '@/config/maternity-assessments';
import type { HosxpAssessmentFormRow, HosxpAssessmentItemRow } from '@/types/maternity-assessments';

export type AssessmentRow = Record<string, unknown>;
export type SqlRunner = (sql: string) => Promise<AssessmentRow[]>;

export interface AssessmentWindow {
  rows: AssessmentRow[];
  /** False when the window was not seen whole — nothing may be pruned by it. */
  complete: boolean;
}

export interface AssessmentFormMetadata {
  forms: HosxpAssessmentFormRow[];
  items: HosxpAssessmentItemRow[];
}

export interface AssessmentSource {
  /** The rows above the cursor, oldest first, one page at most. */
  readSince(form: MaternityAssessmentForm, cursor: string): Promise<AssessmentRow[]>;
  /** Every row recorded since a date, whatever its key. */
  readWindow(form: MaternityAssessmentForm, since: string): Promise<AssessmentWindow>;
  /** The form names and column labels of the three forms. */
  readMetadata(): Promise<AssessmentFormMetadata>;
}

/** The forms' keys are digits only, up to 18 of them. */
export const isAssessmentKey = (key: string): boolean => /^\d{1,18}$/.test(key);

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** How each database says that a table is not there; group 1 is its name. */
const MISSING_TABLE_MESSAGES = [
  // PostgreSQL: relation "asm_x" does not exist
  /relation\s+"([^"]+)"\s+does not exist/i,
  // MySQL/MariaDB: Table 'nanhosxp.asm_x' doesn't exist
  /table\s+'(?:[^'.]*\.)?(\w+)'\s+doesn't exist/i,
  // MySQL/MariaDB, account with per-table grants (the agent's): a missing
  // table is reported as a denied one. `--check-db` tells the site's IT which
  // forms that applies to, in case a grant was forgotten.
  /SELECT command denied to user .* for table [`'](?:[^`'.]*[`']?\.[`']?)?(\w+)[`']/i,
];

/**
 * The form table the database says does not exist, if that is the error. A
 * site that does not use a form must not look like a site whose pull failed.
 */
export function missingFormTable(message: string): string | null {
  for (const pattern of MISSING_TABLE_MESSAGES) {
    const match = pattern.exec(message);
    if (match) return match[1];
  }
  return null;
}

/**
 * The start of the reconciliation window, as the plain date BOTH sides
 * compare against.
 *
 * HOSxP stores its clock as a local time without a zone; the sync pins that
 * clock to UTC when it stores `recorded_at` (see `usableTimestamp`), and the
 * prune reads it back with `AT TIME ZONE 'UTC'`. The window read and the
 * cache read therefore compare the SAME naive clock against the SAME
 * literal, whichever timezone the database session runs in — the two sides
 * cannot disagree about which rows are inside the window.
 *
 * DATE ONLY, no clock. The marketplace's SQL classifier reads a ':' as a
 * parameter marker, and a statement it cannot classify is refused outright
 * ("Forbidden — SENSITIVE_BLOCKED: ... parameter marker : not standing
 * alone").
 */
export function reconcileWindowStart(now: Date): string {
  const start = new Date(now.getTime() - ASSESSMENT_RECONCILE_WINDOW_DAYS * 24 * 60 * 60 * 1000);
  return start.toISOString().slice(0, 10);
}

/** Read the forms with SQL, through whatever can execute it. */
export function createSqlAssessmentSource(run: SqlRunner): AssessmentSource {
  return {
    readSince: (form, cursor) =>
      run(buildAssessmentRecordsSqlFor(form.table, form.pkColumn, cursor)),

    async readWindow(form, since) {
      // Read in PAGES keyed by the primary key: a form with more rows in the
      // window than one page holds would otherwise never look complete, and
      // its deletes would never propagate.
      const rows: AssessmentRow[] = [];
      let afterPk = '0';
      for (let page = 0; page < ASSESSMENT_RECONCILE_WINDOW_MAX_PAGES; page += 1) {
        const pageRows = await run(
          buildAssessmentReconcileSqlFor(form.table, form.pkColumn, since, afterPk),
        );
        rows.push(...pageRows);
        // A read that hit the limit does not know what it did NOT see — only
        // a final SHORT page proves the window was seen whole.
        if (pageRows.length < ASSESSMENT_ROW_LIMIT) return { rows, complete: true };
        const lastKey = String(pageRows[pageRows.length - 1]?.[form.pkColumn]);
        if (!isAssessmentKey(lastKey)) break;
        afterPk = lastKey;
      }
      return { rows, complete: false };
    },

    async readMetadata() {
      const tables = MATERNITY_ASSESSMENT_FORMS.map((f) => `'${f.table}'`).join(', ');
      const forms = (await run(
        `SELECT assessment_form_id, assessment_form_table, assessment_form_name
       FROM assessment_form
      WHERE assessment_form_table IN (${tables})
      ORDER BY assessment_form_id DESC`,
      )) as unknown as HosxpAssessmentFormRow[];
      const formIds = forms
        .map((f) => Number(f.assessment_form_id))
        .filter((id) => Number.isInteger(id) && id > 0);
      if (formIds.length === 0) return { forms, items: [] };
      const items = await run(buildAssessmentItemsSql(formIds));
      return { forms, items: items as unknown as HosxpAssessmentItemRow[] };
    },
  };
}
