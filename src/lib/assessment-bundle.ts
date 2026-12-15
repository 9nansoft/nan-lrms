// The maternity assessment rows an agent sends with its push, for a hospital
// the server cannot read itself (see assessment-source.ts).
//
//   pullAssessmentBundle          agent:  HOSxP  → bundle
//   readAssessmentBundle          server: untrusted JSON → bundle
//   createBundleAssessmentSource  server: bundle → the same source interface
//                                 the server's own HOSxP read implements
import { MATERNITY_ASSESSMENT_FORMS } from '@/config/maternity-assessments';
import { ASSESSMENT_ROW_LIMIT } from '@/config/hosxp-queries';
import type { HosxpAssessmentFormRow, HosxpAssessmentItemRow } from '@/types/maternity-assessments';
import {
  errorMessage,
  isAssessmentKey,
  missingFormTable,
  reconcileWindowStart,
  type AssessmentFormMetadata,
  type AssessmentRow,
  type AssessmentSource,
  type AssessmentWindow,
} from '@/lib/assessment-source';

/** One table's answer: what was read, or why it could not be. */
type Answer<T> = T | { error: string };

export interface AssessmentBundle {
  /** Per form table. `cursor` is the key the read started above. */
  records: Record<string, Answer<{ cursor: string; rows: AssessmentRow[] }>>;
  /** Null when no row was read, so no label is needed. */
  metadata: Answer<AssessmentFormMetadata> | null;
  /** The hourly re-read of recent days that catches edits and deletions. */
  window: { since: string; tables: Record<string, Answer<AssessmentWindow>> } | null;
}

/**
 * JSON bytes one form may take, for the new rows and for the window each.
 * Next.js cuts a request body at 10 MB, and labs share the same push.
 */
export const ASSESSMENT_BUNDLE_FORM_BYTES = 600_000;

const encoder = new TextEncoder();

/**
 * The leading rows that fit. Rows are in key order, so the ones cut off are
 * simply read again: the cursor only moves over rows that were delivered.
 */
function fitRows(rows: AssessmentRow[]): AssessmentRow[] {
  const kept: AssessmentRow[] = [];
  let bytes = 0;
  for (const row of rows) {
    // Most of a form's ~190 columns are empty.
    const filled = Object.fromEntries(
      Object.entries(row).filter(([, value]) => value !== null && value !== ''),
    );
    bytes += encoder.encode(JSON.stringify(filled)).length;
    // At least one row, or an oversized one would block its form for good.
    if (bytes > ASSESSMENT_BUNDLE_FORM_BYTES && kept.length > 0) break;
    kept.push(filled);
  }
  return kept;
}

export async function pullAssessmentBundle(
  source: AssessmentSource,
  cursors: Record<string, string>,
  options: { includeWindow: boolean; now?: Date },
): Promise<AssessmentBundle> {
  const bundle: AssessmentBundle = { records: {}, metadata: null, window: null };
  if (options.includeWindow) {
    bundle.window = { since: reconcileWindowStart(options.now ?? new Date()), tables: {} };
  }

  let anyRow = false;
  for (const form of MATERNITY_ASSESSMENT_FORMS) {
    try {
      const cursor = cursors[form.table] ?? '0';
      const rows = fitRows(await source.readSince(form, cursor));
      bundle.records[form.table] = { cursor, rows };
      anyRow ||= rows.length > 0;
    } catch (error) {
      const message = errorMessage(error);
      bundle.records[form.table] = { error: message };
      // A form this site does not use has no window either.
      if (missingFormTable(message) === form.table) continue;
    }
    if (!bundle.window) continue;
    try {
      const { rows, complete } = await source.readWindow(form, bundle.window.since);
      const kept = fitRows(rows);
      bundle.window.tables[form.table] = {
        rows: kept,
        complete: complete && kept.length === rows.length,
      };
      anyRow ||= kept.length > 0;
    } catch (error) {
      bundle.window.tables[form.table] = { error: errorMessage(error) };
    }
  }

  if (anyRow) {
    try {
      bundle.metadata = await source.readMetadata();
    } catch (error) {
      bundle.metadata = { error: errorMessage(error) };
    }
  }
  return bundle;
}

/** True when the bundle must reach the server even if the ward is idle. */
export function bundleNeedsPush(bundle: AssessmentBundle): boolean {
  return (
    bundle.window !== null ||
    Object.values(bundle.records).some((answer) => 'rows' in answer && answer.rows.length > 0)
  );
}

// ─── Server side ────────────────────────────────────────────────────────────

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const readRows = (value: unknown): AssessmentRow[] =>
  Array.isArray(value) ? value.filter(isObject) : [];

const textOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);

const isId = (value: unknown): value is number | string =>
  typeof value === 'number' || typeof value === 'string';

const MAX_ERROR_LENGTH = 300;

function readError(value: Record<string, unknown>): { error: string } | null {
  return typeof value.error === 'string'
    ? { error: value.error.slice(0, MAX_ERROR_LENGTH) }
    : null;
}

function readMetadataAnswer(value: unknown): AssessmentBundle['metadata'] {
  if (!isObject(value)) return null;
  const error = readError(value);
  if (error) return error;
  const forms: HosxpAssessmentFormRow[] = [];
  for (const row of readRows(value.forms)) {
    const table = textOrNull(row.assessment_form_table);
    if (!isId(row.assessment_form_id) || !table) continue;
    forms.push({
      assessment_form_id: row.assessment_form_id,
      assessment_form_table: table,
      assessment_form_name: textOrNull(row.assessment_form_name),
    });
  }
  const items: HosxpAssessmentItemRow[] = [];
  for (const row of readRows(value.items)) {
    const column = textOrNull(row.assessment_items_column);
    if (!isId(row.assessment_form_id) || !column) continue;
    items.push({
      assessment_form_id: row.assessment_form_id,
      assessment_items_column: column,
      assessment_items_note: textOrNull(row.assessment_items_note),
      assessment_component_name: textOrNull(row.assessment_component_name),
      assessment_data_type: textOrNull(row.assessment_data_type),
    });
  }
  return { forms, items };
}

/** Narrow a pushed bundle; anything malformed is left out. */
export function readAssessmentBundle(
  raw: unknown,
  now: Date = new Date(),
): AssessmentBundle | null {
  if (!isObject(raw) || !isObject(raw.records)) return null;
  const bundle: AssessmentBundle = {
    records: {},
    metadata: readMetadataAnswer(raw.metadata),
    window: null,
  };
  for (const form of MATERNITY_ASSESSMENT_FORMS) {
    const answer = raw.records[form.table];
    if (!isObject(answer)) continue;
    const error = readError(answer);
    if (error) {
      bundle.records[form.table] = error;
    } else if (typeof answer.cursor === 'string' && isAssessmentKey(answer.cursor)) {
      bundle.records[form.table] = {
        cursor: answer.cursor,
        rows: readRows(answer.rows).slice(0, ASSESSMENT_ROW_LIMIT),
      };
    }
  }

  // The window decides what is DELETED from the cache, so an agent with a
  // wrong clock must not widen it. One day allows for a push around midnight.
  const oldestAllowed = reconcileWindowStart(new Date(now.getTime() - 24 * 60 * 60 * 1000));
  const window = raw.window;
  if (
    isObject(window) &&
    isObject(window.tables) &&
    typeof window.since === 'string' &&
    /^\d{4}-\d{2}-\d{2}$/.test(window.since) &&
    window.since >= oldestAllowed
  ) {
    bundle.window = { since: window.since, tables: {} };
    for (const form of MATERNITY_ASSESSMENT_FORMS) {
      const answer = window.tables[form.table];
      if (!isObject(answer)) continue;
      bundle.window.tables[form.table] = readError(answer) ?? {
        rows: readRows(answer.rows),
        complete: answer.complete === true && Array.isArray(answer.rows),
      };
    }
  }
  return bundle;
}

/** Serve the server's pull from what the agent already read. */
export function createBundleAssessmentSource(bundle: AssessmentBundle): AssessmentSource {
  return {
    async readSince(form, cursor) {
      const answer = bundle.records[form.table];
      if (!answer) return [];
      if ('error' in answer) throw new Error(answer.error);
      // The server's position moved back since the agent asked for it (the
      // hospital was re-onboarded). Accepting these rows would skip the ones
      // in between; the next cycle starts from the right place.
      if (BigInt(answer.cursor) > BigInt(cursor)) {
        throw new Error('agent read above the current cursor; it re-reads next cycle');
      }
      return answer.rows;
    },
    async readWindow(form) {
      const answer = bundle.window?.tables[form.table];
      if (!answer) return { rows: [], complete: false };
      if ('error' in answer) throw new Error(answer.error);
      return answer;
    },
    async readMetadata() {
      if (!bundle.metadata) return { forms: [], items: [] };
      if ('error' in bundle.metadata) throw new Error(bundle.metadata.error);
      return bundle.metadata;
    },
  };
}
