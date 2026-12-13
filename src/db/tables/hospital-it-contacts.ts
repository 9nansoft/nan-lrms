// Per-hospital IT support contact list for admin-managed sync-offline LINE alerts.
// Mirrors hospital_consult_doctors: CID is validated 13-digit and used as the
// MOPH Alert Free Form API v3.1 recipient target.
import type { TableDefinition } from '../table-definition';

export const hospitalItContactsTable: TableDefinition = {
  name: 'hospital_it_contacts',
  fields: [
    { name: 'id', type: 'uuid', primaryKey: true },
    {
      name: 'hospital_id',
      type: 'uuid',
      references: { table: 'hospitals', column: 'id' },
    },
    { name: 'cid', type: 'string', maxLength: 13 },
    { name: 'name', type: 'string', maxLength: 255 },
    { name: 'position', type: 'string', maxLength: 255, nullable: true },
    { name: 'phone_number', type: 'string', maxLength: 50, nullable: true },
    { name: 'is_active', type: 'boolean', defaultValue: true },
    { name: 'created_at', type: 'datetime' },
    { name: 'updated_at', type: 'datetime' },
  ],
  indexes: [
    { name: 'idx_hic_hospital_id', columns: ['hospital_id'] },
    { name: 'idx_hic_hospital_cid', columns: ['hospital_id', 'cid'] },
  ],
};
