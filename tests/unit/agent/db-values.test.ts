// Driver values must reach the shared pull code in the shape the BMS gateway
// delivers them: zoneless date text (never a JS Date, which shifts a birth
// date by a day across UTC+7) and 18-digit keys that keep every digit.
import { describe, it, expect } from 'vitest';
import { dateText, dateTimeText, timeText, plainValue, integerValue } from '../../../agent/src/db/values';

describe('database values', () => {
  it('keeps a date as its own text', () => {
    expect(dateText('2026-12-15')).toBe('2026-12-15');
    expect(dateText('2569-12-15')).toBe('2569-12-15');
  });

  it('turns a zero date into null', () => {
    expect(dateText('0000-00-00')).toBeNull();
    expect(dateTimeText('0000-00-00 00:00:00')).toBeNull();
    expect(dateText(null)).toBeNull();
  });

  it('uses the ISO separator for a datetime and keeps the local clock', () => {
    expect(dateTimeText('2026-12-15 21:03:15')).toBe('2026-12-15T21:03:15');
    expect(dateTimeText('2026-12-15 21:03:15.123456')).toBe('2026-12-15T21:03:15');
    expect(dateTimeText('2026-12-15 21:03:15+07')).toBe('2026-12-15T21:03:15');
  });

  it('drops the fraction of a time', () => {
    expect(timeText('08:05:00.000')).toBe('08:05:00');
  });

  it('keeps a key beyond the safe integer range as text', () => {
    expect(integerValue('2418')).toBe(2418);
    expect(integerValue('900719925474099312')).toBe('900719925474099312');
    expect(integerValue(null)).toBeNull();
  });

  it('decodes text that arrives as bytes and drops real binary', () => {
    expect(plainValue(Buffer.from('สมหญิง', 'utf8'))).toBe('สมหญิง');
    expect(plainValue(Buffer.from([0xff, 0xd8, 0xff, 0x00]))).toBeNull();
    expect(plainValue('abc')).toBe('abc');
    expect(plainValue(undefined)).toBeNull();
  });
});
