// Driver values → the shape the BMS gateway delivers, so the shared pull code
// and the server cannot tell which way a row came.
//
// Dates stay TEXT. A JS Date would be serialised in UTC and move a birth date
// to the previous day for a hospital at UTC+7.

const ZERO_DATE = /^0{4}-0{2}-0{2}/;

/** A DATE column. MySQL's zero date means "not set". */
export function dateText(value: string | null): string | null {
  if (value === null || ZERO_DATE.test(value)) return null;
  return value;
}

/** A DATETIME/TIMESTAMP column: the local clock, no fraction, no zone. */
export function dateTimeText(value: string | null): string | null {
  const text = dateText(value);
  if (text === null) return null;
  const match = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/.exec(text);
  return match ? `${match[1]}T${match[2]}` : text;
}

export function timeText(value: string | null): string | null {
  return value === null ? null : value.replace(/\.\d+$/, '');
}

/** An integer, or its digits when a JS number cannot hold them exactly. */
export function integerValue(value: string | null): number | string | null {
  if (value === null) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : value;
}

/**
 * Anything else. Old MySQL servers label some text as binary, so bytes that
 * read as text are decoded; real binary (images) is not part of any feed.
 */
export function plainValue(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (!Buffer.isBuffer(value)) return value;
  if (value.includes(0)) return null;
  const text = value.toString('utf8');
  return text.includes('�') ? null : text;
}
