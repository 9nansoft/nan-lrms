// MySQL/MariaDB and PostgreSQL connections for the direct-database mode.
import mysql from 'mysql2/promise';
import pg from 'pg';
import type { DatabaseConfig } from '../config';
import type { DbConnection, DbRow } from './session';
import { dateText, dateTimeText, integerValue, plainValue, timeText } from './values';

const CONNECT_TIMEOUT_MS = 10_000;

const tlsOptions = (config: DatabaseConfig) => ({
  rejectUnauthorized: config.ssl !== 'skip-verify',
});

async function connectMysql(config: DatabaseConfig): Promise<DbConnection> {
  const timeoutMs = config.queryTimeoutSeconds * 1000;
  const connection = await mysql.createConnection({
    host: config.host,
    port: config.port,
    user: config.user,
    password: config.password,
    database: config.database,
    connectTimeout: CONNECT_TIMEOUT_MS,
    // utf8, not utf8mb4: it covers Thai and also exists on MySQL before 5.5.
    charset: 'UTF8_GENERAL_CI',
    supportBigNumbers: true,
    decimalNumbers: true,
    ...(config.ssl ? { ssl: tlsOptions(config) } : {}),
    typeCast(field, next) {
      switch (field.type as string) {
        case 'DATE':
        case 'NEWDATE':
          return dateText(field.string());
        case 'DATETIME':
        case 'TIMESTAMP':
          return dateTimeText(field.string());
        case 'TIME':
          return timeText(field.string());
        default:
          return plainValue(next());
      }
    },
  });
  // A dropped connection also raises an event; the query that was using it
  // already reports the error.
  connection.on('error', () => {});

  /** Settings that not every server version knows; a refusal is harmless. */
  const trySet = async (sql: string): Promise<boolean> => {
    try {
      await connection.query(sql);
      return true;
    } catch {
      return false;
    }
  };
  await trySet('SET SESSION TRANSACTION READ ONLY');
  // Without a server-side limit an abandoned query would keep running.
  // MySQL counts milliseconds, MariaDB seconds.
  if (!(await trySet(`SET SESSION max_execution_time = ${timeoutMs}`))) {
    await trySet(`SET SESSION max_statement_time = ${config.queryTimeoutSeconds}`);
  }

  return {
    async query(sql) {
      const [rows] = await connection.query({ sql, timeout: timeoutMs });
      return rows as DbRow[];
    },
    close: () => connection.end(),
    discard: () => connection.destroy(),
  };
}

const PG = { INT8: 20, DATE: 1082, TIME: 1083, TIMESTAMP: 1114, TIMESTAMPTZ: 1184, NUMERIC: 1700 };

const PG_PARSERS: Record<number, (value: string) => unknown> = {
  [PG.INT8]: integerValue,
  [PG.DATE]: dateText,
  [PG.TIME]: timeText,
  [PG.TIMESTAMP]: dateTimeText,
  [PG.TIMESTAMPTZ]: dateTimeText,
  [PG.NUMERIC]: Number,
};

async function connectPostgres(config: DatabaseConfig): Promise<DbConnection> {
  const timeoutMs = config.queryTimeoutSeconds * 1000;
  const client = new pg.Client({
    host: config.host,
    port: config.port,
    user: config.user,
    password: config.password,
    database: config.database,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    query_timeout: timeoutMs,
    ssl: config.ssl ? tlsOptions(config) : false,
    application_name: 'nn-lrms-agent',
    types: {
      getTypeParser: ((oid: number, format?: 'text' | 'binary') =>
        PG_PARSERS[oid] ?? pg.types.getTypeParser(oid, format)) as typeof pg.types.getTypeParser,
    },
  });
  client.on('error', () => {});
  await client.connect();

  return {
    async query(sql) {
      // HOSxP sites put PgBouncer in front of PostgreSQL, where a plain SET
      // would stay on a server connection HOSxP itself uses next — and make
      // HOSxP's own writes fail. Everything here ends with the transaction.
      await client.query(`BEGIN READ ONLY; SET LOCAL statement_timeout = ${timeoutMs}`);
      let result: pg.QueryResult<DbRow>;
      try {
        result = await client.query<DbRow>(sql);
      } catch (error) {
        // Only an answer from the server leaves the connection usable.
        if (error instanceof pg.DatabaseError) await client.query('ROLLBACK').catch(() => {});
        throw error;
      }
      await client.query('COMMIT');
      return result.rows.map((row) => {
        const out: DbRow = {};
        for (const [column, value] of Object.entries(row)) out[column] = plainValue(value);
        return out;
      });
    },
    close: () => client.end(),
    discard: () => {
      client.end().catch(() => {});
    },
  };
}

/** What went wrong and what the hospital's IT can do about it. */
function explain(error: unknown, config: DatabaseConfig): string {
  const code = (error as { code?: unknown } | null)?.code;
  const at = `${config.host}:${config.port}`;
  if (error instanceof Error && error.message.includes('caching_sha2_password')) {
    return 'ฐานข้อมูลนี้ (MySQL 8) ไม่รับรหัสผ่านผ่านการเชื่อมต่อที่ไม่เข้ารหัส — ตั้ง "ssl": "skip-verify" (หรือ true ถ้ามีใบรับรองที่เชื่อถือได้) ใน database';
  }
  switch (code) {
    case 'ECONNREFUSED':
      return `ต่อฐานข้อมูล ${at} ไม่ได้ — ตรวจ host/port และดูว่าฐานข้อมูลเปิดอยู่`;
    case 'ETIMEDOUT':
    case 'EHOSTUNREACH':
    case 'ENETUNREACH':
      return `ฐานข้อมูล ${at} ไม่ตอบ — ตรวจเครือข่ายและ firewall ระหว่างเครื่องนี้กับฐานข้อมูล`;
    case 'ENOTFOUND':
      return `ไม่รู้จักชื่อเครื่อง ${config.host} — ตรวจ database.host หรือใช้ IP`;
    case 'ER_ACCESS_DENIED_ERROR':
    case '28P01':
    case '28000':
      return `ฐานข้อมูลปฏิเสธผู้ใช้ ${config.user} — ตรวจ user/password และสิทธิ์เข้าจาก IP ของเครื่องนี้`;
    case 'DEPTH_ZERO_SELF_SIGNED_CERT':
    case 'SELF_SIGNED_CERT_IN_CHAIN':
    case 'HANDSHAKE_SSL_ERROR':
      return 'ใบรับรอง TLS ของฐานข้อมูลไม่น่าเชื่อถือ — ใช้ใบรับรองที่ถูกต้อง หรือตั้ง "ssl": "skip-verify" ในเครือข่ายภายใน';
    case 'HANDSHAKE_NO_SSL_SUPPORT':
      return 'ฐานข้อมูลไม่รองรับ TLS — ตั้ง "ssl": false';
    case 'ER_HOST_NOT_PRIVILEGED':
      return 'ฐานข้อมูลไม่อนุญาตให้ IP ของเครื่องนี้เชื่อมต่อ — ให้ IT เพิ่มสิทธิ์';
    case 'ER_BAD_DB_ERROR':
    case 'ER_DBACCESS_DENIED_ERROR':
    case '3D000':
      return `เข้าฐานข้อมูลชื่อ ${config.database} ไม่ได้ — ตรวจ database.database และสิทธิ์ของผู้ใช้`;
    default:
      return `เชื่อมต่อฐานข้อมูล ${at} ไม่สำเร็จ`;
  }
}

export async function connectDatabase(config: DatabaseConfig): Promise<DbConnection> {
  try {
    return config.type === 'mysql' ? await connectMysql(config) : await connectPostgres(config);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`${explain(error, config)} (${detail})`, { cause: error });
  }
}
