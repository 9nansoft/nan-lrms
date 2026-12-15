// The HOSxP password in agent.config.json, encrypted with Windows DPAPI.
//
// The key belongs to the machine, not to a user: an administrator encrypts
// during installation and the LocalService account decrypts. So a copied
// file is useless elsewhere, but any program on THIS machine that can read
// the file can decrypt it — install-service.cmd closes the file as well.
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const PREFIX = 'dpapi:';

/** Encrypts or decrypts bytes; base64 in, base64 out. */
export type Dpapi = (operation: 'Protect' | 'Unprotect', base64: string) => string;

/** DPAPI through PowerShell: the packaged exe can carry no native module. */
const windowsDpapi: Dpapi = (operation, base64) => {
  if (process.platform !== 'win32') {
    throw new Error('เข้ารหัสรหัสผ่านได้เฉพาะบน Windows — เครื่อง Linux ให้ใช้ chmod 600 กับไฟล์ตั้งค่า');
  }
  const script = [
    "$ErrorActionPreference='Stop'",
    'try {',
    '  Add-Type -AssemblyName System.Security',
    '  $bytes=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())',
    `  $out=[Security.Cryptography.ProtectedData]::${operation}($bytes,$null,'LocalMachine')`,
    '  [Console]::Out.Write([Convert]::ToBase64String($out))',
    '} catch { [Console]::Error.Write($_.Exception.Message); exit 1 }',
  ].join('\n');
  const powershell = join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  );
  // The secret goes through stdin: a command line is visible to every user.
  const result = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], {
    input: base64,
    encoding: 'utf8',
    timeout: 60_000,
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(result.stderr.trim() || `PowerShell จบด้วยรหัส ${result.status}`);
  }
  return result.stdout.trim();
};

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isProtected(value: string): boolean {
  return value.startsWith(PREFIX);
}

/** Still the text the template ships with, not a password. */
export function isSamplePassword(value: string): boolean {
  return value.startsWith('ใส่รหัสผ่าน');
}

export function protectSecret(plain: string, dpapi: Dpapi = windowsDpapi): string {
  return PREFIX + dpapi('Protect', Buffer.from(plain, 'utf8').toString('base64'));
}

/** The password itself; a value that was never encrypted is returned as is. */
export function unprotectSecret(value: string, dpapi: Dpapi = windowsDpapi): string {
  if (!isProtected(value)) return value;
  try {
    return Buffer.from(dpapi('Unprotect', value.slice(PREFIX.length)), 'base64').toString('utf8');
  } catch (error) {
    throw new Error(
      '[agent] ถอดรหัส "database.password" ไม่ได้ — ไฟล์อาจถูกคัดลอกมาจากเครื่องอื่น ' +
        `ใส่รหัสผ่านใหม่เป็นข้อความปกติ แล้วรัน --protect-config บนเครื่องนี้ (${reason(error)})`,
    );
  }
}

/**
 * Encrypt the database password inside the config file, whichever source is
 * in use: the file may hold both. Written in place, not through a rename, so
 * the permissions the installer set stay.
 */
export function protectConfigFile(
  path: string,
  dpapi: Dpapi = windowsDpapi,
): 'protected' | 'already' | 'not-needed' {
  const config = JSON.parse(readFileSync(path, 'utf8')) as {
    database?: { password?: unknown };
  };
  const password = config.database?.password;
  if (!config.database || typeof password !== 'string' || isSamplePassword(password)) {
    return 'not-needed';
  }
  if (isProtected(password)) return 'already';

  const encrypted = protectSecret(password, dpapi);
  // The plain password is about to disappear: prove it can be recovered.
  if (unprotectSecret(encrypted, dpapi) !== password) {
    throw new Error('เข้ารหัสแล้วถอดกลับได้ค่าไม่ตรงเดิม — ไม่ได้แก้ไฟล์');
  }
  config.database.password = encrypted;
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`.replace(/\n/g, '\r\n'));
  return 'protected';
}
