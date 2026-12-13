// Unit + PGlite integration tests for the 6h sync-offline watchdog service.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { PgliteAdapter, createPglite } from '@/db/pglite-adapter';
import { SchemaSync } from '@/db/schema-sync';
import { ALL_TABLES } from '@/db/tables/index';
import {
  saveNotificationPreference,
  upsertNotificationPreference,
} from '@/services/notification-preference';
import { recordAgentHeartbeat } from '@/services/sync/agent-heartbeat';
import { createApiKey, API_KEY_SCOPES } from '@/services/webhook';
import {
  runSyncOfflineCheck,
  sendHospitalItTestNotification,
} from '@/services/sync/sync-offline-alerts';

const mockSendFreeForm = vi.fn();
vi.mock('@/services/moph-alert-v31', () => ({
  sendMophFreeFormAlert: (...args: unknown[]) => mockSendFreeForm(...args),
}));

const mockSendBms = vi.fn();
vi.mock('@/services/moph-prompt', () => ({
  sendMophPrompt: (...args: unknown[]) => mockSendBms(...args),
  isValidCid: (cid: string) => /^\d{13}$/.test(cid),
  MophPromptError: class extends Error {
    code: string;
    statusCode: number;
    constructor(c: string, m: string, s = 0) {
      super(m);
      this.code = c;
      this.statusCode = s;
    }
  },
}));

vi.mock('@/lib/bms-session', async () => {
  const actual = await vi.importActual<typeof import('@/lib/bms-session')>('@/lib/bms-session');
  return {
    ...actual,
    resolveSessionIdForHospital: vi.fn().mockRejectedValue(new Error('no session')),
  };
});

// Daytime Bangkok: 2026-12-13 14:00 +07:00 = 07:00Z (outside 22:00-08:00 quiet hours)
const DAYTIME = new Date('2026-12-13T07:00:00.000Z');
// Nighttime Bangkok: 2026-12-14 02:00 +07:00 = 19:00Z (inside quiet hours)
const NIGHTTIME = new Date('2026-12-13T19:00:00.000Z');
// Morning resume Bangkok: 2026-12-14 08:00 +07:00 = 01:00Z (outside quiet hours)
const MORNING_8AM = new Date('2026-12-14T01:00:00.000Z');

const IT_CID_1 = '1100500011111';
const IT_CID_2 = '1100500022222';
const SELF_SUB_CID = '1100500033333';
const LEGACY_DOCTOR_CID = '1100500044444';
const CENTER_CID = '1100500099999';

async function seedHospital(
  db: PgliteAdapter,
  opts: {
    hcode: string;
    name: string;
    lastSyncAt: Date | null;
    isActive?: boolean;
    purged?: boolean;
    provinceCode?: string;
  },
): Promise<string> {
  const id = randomUUID();
  const nowIso = DAYTIME.toISOString();
  await db.query(
    `INSERT INTO hospitals
       (id, hcode, name, level, province_code, is_active, last_sync_at, connection_status, created_at, updated_at)
     VALUES ($1,$2,$3,'M2',$4,$5,$6,'ONLINE',$7,$7)`,
    [
      id,
      opts.hcode,
      opts.name,
      opts.provinceCode ?? '55',
      opts.isActive ?? true,
      opts.lastSyncAt ? opts.lastSyncAt.toISOString() : null,
      nowIso,
    ],
  );
  if (opts.purged) {
    await db.query(
      `INSERT INTO hospital_bms_config
         (id, hospital_id, tunnel_url, data_purged_at, created_at, updated_at)
       VALUES ($1,$2,'https://test.tunnel.hosxp.net',$3,$3,$3)`,
      [randomUUID(), id, nowIso],
    );
  }
  return id;
}

async function addItContact(
  db: PgliteAdapter,
  hospitalId: string,
  cid: string,
  name: string,
  isActive = true,
): Promise<void> {
  const nowIso = DAYTIME.toISOString();
  await db.query(
    `INSERT INTO hospital_it_contacts
       (id, hospital_id, cid, name, position, is_active, created_at, updated_at)
     VALUES ($1,$2,$3,$4,'IT',$5,$6,$6)`,
    [randomUUID(), hospitalId, cid, name, isActive, nowIso],
  );
}

describe('runSyncOfflineCheck', () => {
  let db: PgliteAdapter;

  beforeEach(async () => {
    db = new PgliteAdapter(createPglite());
    await SchemaSync.sync(db, ALL_TABLES, 'postgresql');
    process.env.MOPH_ALERTS_ENABLED = 'true';
    process.env.MOPH_TRANSPORT = 'v3.1';
    process.env.MOPH_ALERT_CLIENT_KEY = 'ck-test';
    process.env.MOPH_ALERT_SECRET_KEY = 'sk-test';
    delete process.env.SYNC_OFFLINE_ALERTS_ENABLED;
    delete process.env.SYNC_OFFLINE_QUIET_HOURS;
    mockSendFreeForm.mockResolvedValue({ messageId: 'moph-msg-1', success: true, reason: null });
  });

  afterEach(async () => {
    await db.close();
    vi.clearAllMocks();
    for (const k of [
      'MOPH_ALERTS_ENABLED',
      'MOPH_TRANSPORT',
      'MOPH_ALERT_CLIENT_KEY',
      'MOPH_ALERT_SECRET_KEY',
      'SYNC_OFFLINE_ALERTS_ENABLED',
      'SYNC_OFFLINE_QUIET_HOURS',
    ]) {
      delete process.env[k];
    }
  });

  it('alerts hospital IT contacts and explicit sync_offline self-subscribers (deduped) without spamming legacy clinical prefs', async () => {
    const staleAt = new Date(DAYTIME.getTime() - 6.5 * 3600_000);
    const freshAt = new Date(DAYTIME.getTime() - 1 * 3600_000);

    const hospId = await seedHospital(db, { hcode: '10675', name: 'รพ.ปัว', lastSyncAt: staleAt });
    // Add two fresh hospitals so storm suppression does not trigger (1/3 < 50%)
    await seedHospital(db, { hcode: '10670', name: 'รพ.น่าน', lastSyncAt: freshAt });
    await seedHospital(db, { hcode: '10671', name: 'รพ.เวียงสา', lastSyncAt: freshAt });
    // Excluded rows: exempt 00042, inactive, purged, never-synced
    await seedHospital(db, { hcode: '00042', name: 'สสจ.น่าน', lastSyncAt: staleAt });
    await seedHospital(db, { hcode: '10699', name: 'รพ.ปิด', lastSyncAt: staleAt, isActive: false });
    await seedHospital(db, { hcode: '10698', name: 'รพ.ล้างข้อมูล', lastSyncAt: staleAt, purged: true });
    await seedHospital(db, { hcode: '10697', name: 'รพ.ยังไม่ซิงค์', lastSyncAt: null });

    await addItContact(db, hospId, IT_CID_1, 'นายไอที หนึ่ง');
    await addItContact(db, hospId, IT_CID_2, 'นายไอที ปิดใช้งาน', false);

    // Explicit self-subscriber for sync_offline (+ duplicate CID of IT_CID_1 to verify dedup)
    await saveNotificationPreference(db, {
      userCid: SELF_SUB_CID,
      hospitalCode: '10675',
      mophLineEnabled: true,
      detailLevel: 'aggregate',
      digestHour: 8,
      events: ['sync_offline'],
    });
    await saveNotificationPreference(db, {
      userCid: IT_CID_1,
      hospitalCode: '10675',
      mophLineEnabled: true,
      detailLevel: 'full',
      digestHour: 8,
      events: ['sync_offline'],
    });
    // Legacy auto-backfilled consult doctor (zero child rows in notification_event_subscriptions)
    await upsertNotificationPreference(db, LEGACY_DOCTOR_CID, '10675', true);

    // Record agent heartbeat with a failure detail so diagnostic is enriched
    await recordAgentHeartbeat(hospId, {
      at: new Date(DAYTIME.getTime() - 10 * 60_000).toISOString(),
      version: '1.2.0',
      mode: 'unknown',
      pushed: false,
      detail: 'local gateway http://127.0.0.1:45011/api/GetBMSSessionID ตอบ 401',
    });

    const summary = await runSyncOfflineCheck(db, DAYTIME);

    expect(summary.eligibleHospitals).toBe(3);
    expect(summary.offlineHospitals).toBe(1);
    expect(summary.offlineAlertsSent).toBe(2);
    expect(summary.offlineAlertsFailed).toBe(0);

    const sentCids = mockSendFreeForm.mock.calls.map((c) => (c[0] as { cid: string }).cid).sort();
    expect(sentCids).toEqual([IT_CID_1, SELF_SUB_CID].sort());
    expect(sentCids).not.toContain(LEGACY_DOCTOR_CID);
    expect(sentCids).not.toContain(IT_CID_2);

    const firstPayload = mockSendFreeForm.mock.calls[0][0] as { messageText: string };
    expect(firstPayload.messageText).toContain('รพ.ปัว (10675)');
    expect(firstPayload.messageText).toContain('6 ชม. 30 นาที');
    expect(firstPayload.messageText).toContain('ตอบ 401');

    // Audit log rows written with terminal status='sent' and zero PHI
    const logs = await db.query<{
      recipient_cid: string;
      recipient_scope: string;
      alert_source: string;
      status: string;
      patient_name_enc: string | null;
    }>(`SELECT recipient_cid, recipient_scope, alert_source, status, patient_name_enc FROM moph_alert_log`);
    expect(logs).toHaveLength(2);
    expect(logs.every((l) => l.alert_source === 'sync_offline' && l.status === 'sent')).toBe(true);
    expect(logs.every((l) => l.patient_name_enc === null)).toBe(true);
  });

  it('deduplicates repeated ticks, sends a reminder after 24h, and sends a recovery alert once sync resumes', async () => {
    const staleAt = new Date(DAYTIME.getTime() - 7 * 3600_000);
    const hospId = await seedHospital(db, { hcode: '10675', name: 'รพ.ปัว', lastSyncAt: staleAt });
    await seedHospital(db, { hcode: '10670', name: 'รพ.น่าน', lastSyncAt: DAYTIME });
    await addItContact(db, hospId, IT_CID_1, 'นายไอที');

    // Tick 1: alerts immediately
    const r1 = await runSyncOfflineCheck(db, DAYTIME);
    expect(r1.offlineAlertsSent).toBe(1);

    // Tick 2 (15 min later): skipped due to cooldown
    const r2 = await runSyncOfflineCheck(db, new Date(DAYTIME.getTime() + 15 * 60_000));
    expect(r2.offlineAlertsSent).toBe(0);
    expect(r2.skippedCooldown).toBe(1);

    // Tick 3 (24h later, still daytime): reminder fires
    const plus24h = new Date(DAYTIME.getTime() + 24 * 3600_000);
    const r3 = await runSyncOfflineCheck(db, plus24h);
    expect(r3.offlineAlertsSent).toBe(1);
    const reminderArg = mockSendFreeForm.mock.calls[1][0] as { messageTitle: string };
    expect(reminderArg.messageTitle).toContain('แจ้งเตือนซ้ำ');

    // Hospital resumes syncing → recovery alert sent once and state reset
    const recoveredAt = new Date(plus24h.getTime() + 30 * 60_000);
    await db.query(`UPDATE hospitals SET last_sync_at = $1 WHERE id = $2`, [
      recoveredAt.toISOString(),
      hospId,
    ]);
    const r4 = await runSyncOfflineCheck(db, new Date(recoveredAt.getTime() + 5 * 60_000));
    expect(r4.recoveriesHandled).toBe(1);
    expect(r4.recoveryAlertsSent).toBe(1);
    const recoveredArg = mockSendFreeForm.mock.calls[2][0] as { messageTitle: string };
    expect(recoveredArg.messageTitle).toContain('กลับมาปกติแล้ว');

    // Subsequent tick while online sends nothing
    const r5 = await runSyncOfflineCheck(db, new Date(recoveredAt.getTime() + 20 * 60_000));
    expect(r5.recoveriesHandled).toBe(0);
    expect(r5.recoveryAlertsSent).toBe(0);
  });

  it('defers offline alerts during Bangkok quiet hours (22:00-07:59) and delivers at 08:00', async () => {
    const staleAt = new Date(NIGHTTIME.getTime() - 7 * 3600_000);
    const hospId = await seedHospital(db, { hcode: '10675', name: 'รพ.ปัว', lastSyncAt: staleAt });
    await seedHospital(db, { hcode: '10670', name: 'รพ.น่าน', lastSyncAt: NIGHTTIME });
    await addItContact(db, hospId, IT_CID_1, 'นายไอที');

    const nightRes = await runSyncOfflineCheck(db, NIGHTTIME);
    expect(nightRes.quietHours).toBe(true);
    expect(nightRes.offlineAlertsSent).toBe(0);
    expect(mockSendFreeForm).not.toHaveBeenCalled();

    // Update healthy hospital so it's still fresh at 08:00
    await db.query(`UPDATE hospitals SET last_sync_at = $1 WHERE hcode = '10670'`, [
      MORNING_8AM.toISOString(),
    ]);

    const morningRes = await runSyncOfflineCheck(db, MORNING_8AM);
    expect(morningRes.quietHours).toBe(false);
    expect(morningRes.offlineAlertsSent).toBe(1);
    expect(mockSendFreeForm).toHaveBeenCalledTimes(1);
  });

  it('clears alerted state quietly during quiet hours when a hospital recovers at night', async () => {
    const staleAt = new Date(DAYTIME.getTime() - 7 * 3600_000);
    const hospId = await seedHospital(db, { hcode: '10675', name: 'รพ.ปัว', lastSyncAt: staleAt });
    await seedHospital(db, { hcode: '10670', name: 'รพ.น่าน', lastSyncAt: DAYTIME });
    await addItContact(db, hospId, IT_CID_1, 'นายไอที');

    await runSyncOfflineCheck(db, DAYTIME);
    expect(mockSendFreeForm).toHaveBeenCalledTimes(1);

    // Recovers at 02:00 Bangkok — state clears without waking IT
    await db.query(`UPDATE hospitals SET last_sync_at = $1 WHERE id = $2`, [
      NIGHTTIME.toISOString(),
      hospId,
    ]);
    const nightRes = await runSyncOfflineCheck(db, NIGHTTIME);
    expect(nightRes.recoveriesHandled).toBe(1);
    expect(nightRes.recoveryAlertsSent).toBe(0);
    expect(mockSendFreeForm).toHaveBeenCalledTimes(1);

    const state = await db.query<{ is_alerted: boolean }>(
      `SELECT is_alerted FROM sync_offline_alert_state WHERE hospital_id = $1`,
      [hospId],
    );
    expect(state[0].is_alerted).toBe(false);
  });

  it('suppresses per-hospital blasts during a storm (>=50% and >=3 offline) and alerts province center monitors once', async () => {
    const staleAt = new Date(DAYTIME.getTime() - 8 * 3600_000);
    const h1 = await seedHospital(db, { hcode: '10675', name: 'รพ.ปัว', lastSyncAt: staleAt });
    const h2 = await seedHospital(db, { hcode: '10676', name: 'รพ.ท่าวังผา', lastSyncAt: staleAt });
    const h3 = await seedHospital(db, { hcode: '10677', name: 'รพ.เชียงกลาง', lastSyncAt: staleAt });
    await seedHospital(db, { hcode: '10670', name: 'รพ.น่าน', lastSyncAt: DAYTIME });

    await addItContact(db, h1, IT_CID_1, 'IT 1');
    await addItContact(db, h2, IT_CID_2, 'IT 2');
    await addItContact(db, h3, SELF_SUB_CID, 'IT 3');

    await db.query(
      `INSERT INTO moph_center_monitors (id, province, cid, name, is_active, created_at, updated_at)
       VALUES ($1,'55',$2,'ศูนย์กลาง สสจ.',true,$3,$3)`,
      [randomUUID(), CENTER_CID, DAYTIME.toISOString()],
    );

    const r1 = await runSyncOfflineCheck(db, DAYTIME);
    expect(r1.stormSuppressed).toBe(true);
    expect(r1.offlineAlertsSent).toBe(0);
    expect(r1.stormAlertsSent).toBe(1);
    expect(mockSendFreeForm).toHaveBeenCalledTimes(1);
    expect((mockSendFreeForm.mock.calls[0][0] as { cid: string }).cid).toBe(CENTER_CID);

    // Next check 15 min later does not re-send storm alert
    const r2 = await runSyncOfflineCheck(db, new Date(DAYTIME.getTime() + 15 * 60_000));
    expect(r2.stormSuppressed).toBe(true);
    expect(r2.stormAlertsSent).toBe(0);
    expect(mockSendFreeForm).toHaveBeenCalledTimes(1);
  });

  it('mentions NN-LRMS Agent in diagnostic when the hospital has an active agent key', async () => {
    const staleAt = new Date(DAYTIME.getTime() - 7 * 3600_000);
    const hospId = await seedHospital(db, { hcode: '10675', name: 'รพ.ปัว', lastSyncAt: staleAt });
    await seedHospital(db, { hcode: '10670', name: 'รพ.น่าน', lastSyncAt: DAYTIME });
    await addItContact(db, hospId, IT_CID_1, 'นายไอที');
    await createApiKey(db, hospId, 'NN-LRMS agent', [
      API_KEY_SCOPES.AGENT_PUSH,
      API_KEY_SCOPES.AGENT_HEARTBEAT,
    ]);

    const res = await runSyncOfflineCheck(db, DAYTIME);
    expect(res.offlineAlertsSent).toBe(1);
    const payload = mockSendFreeForm.mock.calls[0][0] as { messageText: string };
    expect(payload.messageText).toContain('NN-LRMS Agent');
  });

  it('retries retryable 5xx failures on the next tick, but cools down terminal failures', async () => {
    const staleAt = new Date(DAYTIME.getTime() - 7 * 3600_000);
    const hospId = await seedHospital(db, { hcode: '10675', name: 'รพ.ปัว', lastSyncAt: staleAt });
    await seedHospital(db, { hcode: '10670', name: 'รพ.น่าน', lastSyncAt: DAYTIME });
    await addItContact(db, hospId, IT_CID_1, 'นายไอที');

    // First attempt: retryable 502 error
    const err502 = Object.assign(new Error('timeout'), { code: 'RETRYABLE_EXHAUSTED' });
    mockSendFreeForm.mockRejectedValueOnce(err502);
    const r1 = await runSyncOfflineCheck(db, DAYTIME);
    expect(r1.offlineAlertsSent).toBe(0);
    expect(r1.offlineAlertsFailed).toBe(1);

    // 15 min later: retries and hits terminal rejection (e.g. No Cid)
    mockSendFreeForm.mockResolvedValueOnce({ messageId: null, success: false, reason: 'No Cid' });
    const r2 = await runSyncOfflineCheck(db, new Date(DAYTIME.getTime() + 15 * 60_000));
    expect(r2.offlineAlertsFailed).toBe(1);

    // Another 15 min later: terminal failure is now cooled down so MorProm is not hammered
    const r3 = await runSyncOfflineCheck(db, new Date(DAYTIME.getTime() + 30 * 60_000));
    expect(r3.skippedCooldown).toBe(1);
    expect(mockSendFreeForm).toHaveBeenCalledTimes(2);
  });

  it('sendHospitalItTestNotification returns Thai result without writing to moph_alert_log', async () => {
    const hospId = await seedHospital(db, { hcode: '10675', name: 'รพ.ปัว', lastSyncAt: DAYTIME });

    const ok = await sendHospitalItTestNotification(db, {
      hospitalId: hospId,
      hcode: '10675',
      hospitalName: 'รพ.ปัว',
      cid: IT_CID_1,
      name: 'นายไอที',
    });
    expect(ok.ok).toBe(true);
    expect(ok.transport).toBe('v3.1');
    expect(ok.detail).toContain('ส่งสำเร็จ');

    const logs = await db.query<{ id: string }>(`SELECT id FROM moph_alert_log`);
    expect(logs).toHaveLength(0);
  });
});
