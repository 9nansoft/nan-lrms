// Durable per-hospital outage episode state for the sync-offline watchdog.
// One row per hospital tracks whether an offline alert has already been sent
// for the current outage, when the last reminder went out, and when recovery
// was observed — surviving process and Redis restarts without bloating hospitals.
import type { TableDefinition } from '../table-definition';

export const syncOfflineAlertStateTable: TableDefinition = {
  name: 'sync_offline_alert_state',
  fields: [
    { name: 'id', type: 'uuid', primaryKey: true },
    {
      name: 'hospital_id',
      type: 'uuid',
      unique: true,
      references: { table: 'hospitals', column: 'id' },
    },
    // The hospital's last_sync_at when the current outage episode began.
    { name: 'offline_since', type: 'datetime', nullable: true },
    // True once at least one offline alert succeeded for the current outage.
    { name: 'is_alerted', type: 'boolean', defaultValue: false },
    // Timestamp of the last offline alert / reminder / terminal-failure cooldown.
    { name: 'last_alerted_at', type: 'datetime', nullable: true },
    // Timestamp of the most recent recovery transition.
    { name: 'last_recovered_at', type: 'datetime', nullable: true },
    // Number of offline alerts sent during the current outage episode (0 when online).
    { name: 'alert_count', type: 'integer', defaultValue: 0 },
    // Last diagnostic summary included in the alert (PHI-free).
    { name: 'last_error_summary', type: 'text', nullable: true },
    { name: 'updated_at', type: 'datetime' },
  ],
  indexes: [
    { name: 'idx_soas_hospital_id', columns: ['hospital_id'], unique: true },
  ],
};
