// `nn-lrms-agent.exe --check-db` — can this account read everything the pull
// needs? Prints one line per problem for the hospital's IT.
import type { DatabaseConfig } from '../config';
import { errorMessage, missingFormTable } from '@/lib/assessment-source';
import { connectDatabase } from './drivers';
import { openDbSession } from './session';
import { HOSXP_TABLES } from './tables';

export async function checkDatabase(
  config: DatabaseConfig,
  print: (line: string) => void = (line) => console.log(line),
  connect = () => connectDatabase(config),
): Promise<boolean> {
  let session;
  try {
    session = await openDbSession(connect, 1);
  } catch (error) {
    print(`    FAIL — ${errorMessage(error)}`);
    return false;
  }
  print(`    OK — เชื่อมต่อ ${config.type} ${config.host}:${config.port}/${config.database} ได้`);

  let failed = 0;
  try {
    for (const table of HOSXP_TABLES) {
      try {
        await session.run(`SELECT 1 AS ok FROM ${table.name} LIMIT 1`);
      } catch (error) {
        const message = errorMessage(error);
        if (table.optional && missingFormTable(message) === table.name) {
          print(
            `    --   ไม่พบตาราง ${table.name} — ข้ามได้ถ้า รพ. ไม่ได้ใช้แบบฟอร์มนี้ ถ้าใช้ ให้เพิ่มสิทธิ์ SELECT`,
          );
          continue;
        }
        failed += 1;
        print(`    FAIL — อ่านตาราง ${table.name} ไม่ได้: ${message}`);
      }
    }
  } finally {
    await session.close();
  }
  if (failed === 0) print('    OK — อ่านตารางที่ต้องใช้ได้ครบ');
  else print(`    อ่านไม่ได้ ${failed} ตาราง — ให้ IT เพิ่มสิทธิ์ SELECT ตามไฟล์ create-user-*.sql`);
  return failed === 0;
}
