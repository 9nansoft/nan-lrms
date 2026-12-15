// Agent configuration — read once at start-up.
//
// The config file holds a hospital-scoped API key, so it is as sensitive as
// a password: keep it on the hospital's own machine, readable only by the
// account that runs the agent.
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { isSamplePassword, unprotectSecret } from './secret';

interface CommonConfig {
  /** NN-LRMS server origin, e.g. https://kk-lrms.bmscloud.in.th */
  serverUrl: string;
  /** Hospital-scoped API key (Authorization: Bearer <apiKey>). */
  apiKey: string;
  /** How often to pull. Default 5 minutes. */
  intervalMinutes: number;
}

export interface GatewaySettings {
  /** The HOSxP BMS gateway on THIS machine. */
  url: string;
  /**
   * The credential the local gateway asks for before it hands out a live BMS
   * session (GET /api/GetBMSSessionID). It belongs to THIS workstation; treat
   * it like a password.
   */
  token: string;
  /**
   * Marketplace token — HOSxP randomises CID/HN for API calls that arrive
   * without it. Optional when the local gateway is used (the hospital's own
   * gateway serves the real rows).
   */
  marketplaceToken: string | null;
}

/** Read HOSxP through its BMS gateway (needs the HOSxP program running). */
export interface GatewayConfig extends CommonConfig {
  source: 'gateway';
  gateway: GatewaySettings;
}

export type DatabaseType = 'mysql' | 'postgresql';

export interface DatabaseConfig {
  /** 'mysql' also covers MariaDB. */
  type: DatabaseType;
  host: string;
  port: number;
  /** A read-only account — see create-user-*.sql in the package. */
  user: string;
  /** Decrypted here; in the file it is "dpapi:…" after --protect-config. */
  password: string;
  database: string;
  /**
   * true: encrypted, and the server's certificate must be trusted.
   * 'skip-verify': encrypted only, for the self-signed certificate MySQL 8
   * creates for itself. An impostor on the network would not be noticed.
   */
  ssl: boolean | 'skip-verify';
  /** Connections open at once while a cycle runs; none stay open between. */
  maxConnections: number;
  queryTimeoutSeconds: number;
}

/** Read the HOSxP database directly; no HOSxP program is involved. */
export interface DirectDatabaseConfig extends CommonConfig {
  source: 'database';
  database: DatabaseConfig;
}

export type AgentConfig = GatewayConfig | DirectDatabaseConfig;

export const DEFAULT_INTERVAL_MINUTES = 5;
export const DEFAULT_LOCAL_GATEWAY = 'http://127.0.0.1:45011';
export const DEFAULT_MAX_CONNECTIONS = 2;
export const MAX_CONNECTIONS_LIMIT = 5;
export const DEFAULT_QUERY_TIMEOUT_SECONDS = 60;
const DEFAULT_PORT: Record<DatabaseType, number> = { mysql: 3306, postgresql: 5432 };

function fail(message: string): never {
  throw new Error(`[agent] ${message}`);
}

/**
 * Where the config lives: AGENT_CONFIG env, else agent.config.json beside
 * the running file, else one directory up (the bundled layout is
 * agent/dist/agent.mjs with agent/agent.config.json).
 *
 * The script directory comes from process.argv[1] rather than
 * import.meta.url — the Windows build is a CommonJS bundle packaged as
 * agent.exe, where import.meta does not exist.
 */
export function configPath(): string {
  const fromEnv = process.env.AGENT_CONFIG;
  // An env override wins only when the file is actually there — a stale
  // path (e.g. an unexpanded %BASE% from the service definition) must not
  // stop the agent from finding the config next to its own file.
  if (fromEnv && fromEnv.length > 0 && existsSync(resolve(fromEnv))) return resolve(fromEnv);
  const here = scriptDir();
  const beside = join(here, 'agent.config.json');
  if (existsSync(beside)) return beside;
  return join(here, '..', 'agent.config.json');
}

function isPackagedBinary(entry: string | undefined): boolean {
  if ('pkg' in process && (process as { pkg?: unknown }).pkg !== undefined) return true;
  if (!entry) return false;
  // Bun compiled binaries report /$bunfs/..., or B:/~BUN/... on Windows;
  // pkg binaries report C:\snapshot\... or /snapshot/...
  return (
    entry.startsWith('/$bunfs/') ||
    /^[a-zA-Z]:[\\/]+~BUN(?:[\\/]|$)/i.test(entry) ||
    /^(?:[a-zA-Z]:)?[\\/]+snapshot(?:[\\/]|$)/.test(entry)
  );
}

/** Directory of the running script (the .mjs, or the packaged .exe). */
export function scriptDir(
  entry: string | undefined = process.argv[1],
  execPath: string = process.execPath,
): string {
  const fromEntry = entry && !isPackagedBinary(entry) ? entry : null;
  const target = fromEntry ?? execPath;
  if (target && target.length > 0) return dirname(resolve(target));
  return process.cwd();
}

function positiveInt(value: unknown, fallback: number): number {
  return typeof value === 'number' && value >= 1 ? Math.floor(value) : fallback;
}

function readDatabaseConfig(raw: unknown, unprotect: (value: string) => string): DatabaseConfig {
  if (!raw || typeof raw !== 'object') {
    fail('source เป็น "database" ต้องมี "database" (type/host/user/password/database)');
  }
  const obj = raw as Record<string, unknown>;
  if (obj.type !== 'mysql' && obj.type !== 'postgresql') {
    fail('"database.type" ต้องเป็น "mysql" (รวม MariaDB) หรือ "postgresql"');
  }
  const type: DatabaseType = obj.type;
  const required = (key: string): string => {
    const value = obj[key];
    if (typeof value !== 'string' || value.trim().length === 0) {
      fail(`ต้องมี "database.${key}" ใน agent.config.json`);
    }
    // A password may legitimately start or end with a space.
    return key === 'password' ? value : value.trim();
  };
  const password = required('password');
  if (isSamplePassword(password)) {
    fail('"database.password" ยังเป็นค่าตัวอย่าง — ใส่รหัสผ่านของบัญชีอ่านอย่างเดียว');
  }
  const ssl = obj.ssl ?? false;
  if (typeof ssl !== 'boolean' && ssl !== 'skip-verify') {
    fail('"database.ssl" ต้องเป็น false, true หรือ "skip-verify"');
  }
  return {
    type,
    host: required('host'),
    port: positiveInt(obj.port, DEFAULT_PORT[type]),
    user: required('user'),
    password: unprotect(password),
    database: required('database'),
    ssl,
    maxConnections: Math.min(
      positiveInt(obj.maxConnections, DEFAULT_MAX_CONNECTIONS),
      MAX_CONNECTIONS_LIMIT,
    ),
    queryTimeoutSeconds: positiveInt(obj.queryTimeoutSeconds, DEFAULT_QUERY_TIMEOUT_SECONDS),
  };
}

function readGatewaySettings(config: Record<string, unknown>): GatewaySettings {
  // Agents up to 1.0.3 kept these three at the top level of the file.
  const raw = (config.gateway ?? {
    url: config.localGateway,
    token: config.gatewayToken,
    marketplaceToken: config.marketplaceToken,
  }) as Record<string, unknown>;
  const text = (key: string): string => {
    const value = raw[key];
    return typeof value === 'string' ? value.trim() : '';
  };
  const token = text('token');
  if (!token) {
    fail(
      'ต้องมี "gateway.token" (โทเคนของ BMS gateway บนเครื่องนี้ — ใช้เรียก /api/GetBMSSessionID)',
    );
  }
  if (token.startsWith('ใส่ gateway token')) {
    fail('"gateway.token" ยังเป็นค่าตัวอย่าง — ใส่โทเคนของ BMS gateway บนเครื่องนี้');
  }
  return {
    url: (text('url') || DEFAULT_LOCAL_GATEWAY).replace(/\/+$/, ''),
    token,
    marketplaceToken: text('marketplaceToken') || null,
  };
}

export function loadConfig(
  path: string = configPath(),
  unprotect: (value: string) => string = unprotectSecret,
): AgentConfig {
  if (!existsSync(path)) {
    fail(
      `ไม่พบไฟล์ตั้งค่า ${path} — คัดลอก agent/config.example.json ไปเป็น agent.config.json แล้วแก้ค่า`,
    );
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    fail(`อ่าน ${path} ไม่ได้: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!raw || typeof raw !== 'object') fail(`${path} ต้องเป็น JSON object`);
  const obj = raw as Record<string, unknown>;

  const serverUrl = typeof obj.serverUrl === 'string' ? obj.serverUrl.trim() : '';
  if (!serverUrl) fail('ต้องมี "serverUrl" (เช่น https://kk-lrms.bmscloud.in.th)');
  const apiKey = typeof obj.apiKey === 'string' ? obj.apiKey.trim() : '';
  if (!apiKey) fail('ต้องมี "apiKey" (คีย์จากผู้ดูแลระบบ)');
  const intervalMinutes =
    typeof obj.intervalMinutes === 'number' && obj.intervalMinutes > 0
      ? Math.floor(obj.intervalMinutes)
      : DEFAULT_INTERVAL_MINUTES;
  const common = { serverUrl: serverUrl.replace(/\/+$/, ''), apiKey, intervalMinutes };

  // Configs written before the direct-database mode carry no "source".
  const source = obj.source ?? 'gateway';
  if (source !== 'gateway' && source !== 'database') {
    fail('"source" ต้องเป็น "gateway" หรือ "database"');
  }
  if (source === 'database') {
    return { ...common, source, database: readDatabaseConfig(obj.database, unprotect) };
  }

  return { ...common, source, gateway: readGatewaySettings(obj) };
}
