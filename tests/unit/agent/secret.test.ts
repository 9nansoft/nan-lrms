// The HOSxP password in agent.config.json, encrypted for this machine.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../../../agent/src/config';
import {
  isProtected,
  protectConfigFile,
  protectSecret,
  unprotectSecret,
  type Dpapi,
} from '../../../agent/src/secret';

/** Stands in for Windows: reversible, and visibly not the input. */
const fakeDpapi: Dpapi = (_operation, base64) =>
  Buffer.from(Buffer.from(base64, 'base64').map((byte) => byte ^ 0x5a)).toString('base64');

const PASSWORD = ' รหัส "ลับ" \\ p@ss ';

describe('protected password', () => {
  let dir: string;
  let path: string;

  const write = (password: string, extra: Record<string, unknown> = {}) =>
    writeFileSync(
      path,
      JSON.stringify({
        serverUrl: 'https://example.test',
        apiKey: 'kklrms_test',
        source: 'database',
        note: 'ของ IT',
        database: { type: 'postgresql', host: 'db', user: 'u', password, database: 'hos' },
        ...extra,
      }),
    );
  const stored = () => JSON.parse(readFileSync(path, 'utf8'));

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'nn-lrms-secret-'));
    path = join(dir, 'agent.config.json');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('replaces only the password, and the agent reads it back exactly', () => {
    write(PASSWORD);
    const before = stored();
    expect(protectConfigFile(path, fakeDpapi)).toBe('protected');

    const after = stored();
    expect(isProtected(after.database.password)).toBe(true);
    expect(readFileSync(path, 'utf8')).not.toContain('p@ss');
    expect({ ...after, database: { ...after.database, password: PASSWORD } }).toEqual(before);

    const config = loadConfig(path, (value) => unprotectSecret(value, fakeDpapi));
    expect(config.source === 'database' && config.database.password).toBe(PASSWORD);
  });

  it('leaves an encrypted password alone', () => {
    write(PASSWORD);
    protectConfigFile(path, fakeDpapi);
    const once = readFileSync(path, 'utf8');
    expect(protectConfigFile(path, fakeDpapi)).toBe('already');
    expect(readFileSync(path, 'utf8')).toBe(once);
  });

  it('encrypts a real password kept for later, but not the sample beside a gateway', () => {
    write(PASSWORD, { source: 'gateway', gatewayToken: 'g' });
    expect(protectConfigFile(path, fakeDpapi)).toBe('protected');
    expect(isProtected(stored().database.password)).toBe(true);

    write('ใส่รหัสผ่านของบัญชีอ่านอย่างเดียว', { source: 'gateway', gatewayToken: 'g' });
    const sample = readFileSync(path, 'utf8');
    expect(protectConfigFile(path, fakeDpapi)).toBe('not-needed');
    expect(readFileSync(path, 'utf8')).toBe(sample);

    writeFileSync(path, JSON.stringify({ serverUrl: 's', apiKey: 'k', gatewayToken: 'g' }));
    expect(protectConfigFile(path, fakeDpapi)).toBe('not-needed');
  });

  it('keeps the file when the encrypted value does not decrypt to the password', () => {
    write(PASSWORD);
    const before = readFileSync(path, 'utf8');
    const broken: Dpapi = (operation, base64) =>
      operation === 'Protect' ? fakeDpapi(operation, base64) : Buffer.from('x').toString('base64');
    expect(() => protectConfigFile(path, broken)).toThrow(/ไม่ได้แก้ไฟล์/);
    expect(readFileSync(path, 'utf8')).toBe(before);
  });

  it('says what to do when the file came from another machine', () => {
    const refuse: Dpapi = () => {
      throw new Error('Key not valid for use in specified state.');
    };
    expect(() => unprotectSecret('dpapi:AAAA', refuse)).toThrow(/เครื่องอื่น.*--protect-config/);
  });

  it('passes a plain password through without touching Windows', () => {
    const never: Dpapi = () => {
      throw new Error('called');
    };
    expect(unprotectSecret(PASSWORD, never)).toBe(PASSWORD);
    expect(protectSecret('x', fakeDpapi)).toMatch(/^dpapi:/);
  });

  it('refuses the sample password', () => {
    write('ใส่รหัสผ่านของบัญชีอ่านอย่างเดียว');
    expect(() => loadConfig(path)).toThrow(/ค่าตัวอย่าง/);
  });
});
