import { getDatabase, getDriverType } from '@/db/connection';
import { SchemaSync } from '@/db/schema-sync';
import { hospitalItContactsTable } from '@/db/tables/hospital-it-contacts';

interface ItContactsSchemaSingleton {
  promise: Promise<void> | null;
}

const _global = global as unknown as {
  __hospitalItContactsSchema?: ItContactsSchemaSingleton;
};
const _singleton: ItContactsSchemaSingleton = _global.__hospitalItContactsSchema ?? {
  promise: null,
};
if (!_global.__hospitalItContactsSchema) {
  _global.__hospitalItContactsSchema = _singleton;
}

export function ensureHospitalItContactsSchema(): Promise<void> {
  if (!_singleton.promise) {
    _singleton.promise = (async () => {
      const db = await getDatabase();
      await SchemaSync.sync(db, [hospitalItContactsTable], getDriverType());
    })().catch((error) => {
      _singleton.promise = null;
      throw error;
    });
  }
  return _singleton.promise;
}
