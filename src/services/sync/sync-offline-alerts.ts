// Server-side sync-offline watchdog — notifies hospital IT contacts and
// explicit `sync_offline` self-subscribers via MOPH Alert (LINE หมอพร้อม)
// when a hospital's `last_sync_at` goes stale beyond the configured threshold
// (default 6 hours), and notifies once more when sync recovers.
//
// Why this lives on the server (not inside the hospital agent):
//   - If the workstation powers off, the Windows service dies, or the hospital
//     network drops, the agent cannot notify anyone.
//   - Keeping LINE credentials centralized on the server avoids distributing
//     secrets to every hospital machine.
//
// Delivery prefers MOPH Alert Free Form API v3.1 (static client-key/secret-key,
// no per-hospital BMS session required — crucial when the hospital is offline).
// Every delivery attempt writes a terminal audit row (sent/failed/skipped) into
// `moph_alert_log` with `alert_source = 'sync_offline'` and zero PHI.
import { randomUUID } from 'node:crypto';
import type { DatabaseAdapter } from '@/db/adapter';
import { logger } from '@/lib/logger';
import { isNonReportingHcode } from '@/config/hospital-network';
import {
  mophAlertLocalDate,
  mophAlertTransport,
  mophFreeFormConfigured,
  type MophAlertTransport,
} from '@/config/moph-alert-config';
import {
  syncOfflineAlertPolicy,
  syncOfflineAlertsEnabled,
  isWithinQuietHours,
  type SyncOfflineAlertPolicy,
} from '@/config/sync-offline-alert-config';
import {
  buildSyncOfflineFlex,
  buildSyncOfflineMessage,
  syncOfflineTitle,
  buildStormOutageFlex,
  buildStormOutageMessage,
  stormOutageTitle,
  type AlertRecipientScope,
} from '@/config/moph-alert-templates';
import { getAgentHeartbeat, type AgentHeartbeat } from '@/services/sync/agent-heartbeat';
import { explicitSubscribersForEvent } from '@/services/notification-preference';
import { sendMophFreeFormAlert } from '@/services/moph-alert-v31';
import { sendMophPrompt, isValidCid } from '@/services/moph-prompt';
import { resolveSessionIdForHospital } from '@/lib/bms-session';

const ALERT_SOURCE = 'sync_offline';
const STORM_CONFIG_KEY = 'sync_offline_storm_last_alerted_at';
const RETRYABLE_ERROR_CODES = new Set(['RETRYABLE', 'RETRYABLE_EXHAUSTED']);

interface WatchedHospitalRow {
  id: string;
  hcode: string;
  name: string;
  province_code: string | null;
  last_sync_at: string | Date | null;
  data_purged_at: string | Date | null;
  state_id: string | null;
  offline_since: string | Date | null;
  is_alerted: boolean | number | null;
  last_alerted_at: string | Date | null;
  alert_count: number | null;
}

interface OpsRecipient {
  cid: string;
  name: string;
  scope: Extract<AlertRecipientScope, 'hospital_it' | 'self_subscribed' | 'province_center'>;
}

interface DeliveryOutcome {
  status: 'sent' | 'failed' | 'skipped';
  retryable: boolean;
  messageId: string | null;
  apiStatus: string;
  error: string | null;
  transport: MophAlertTransport;
}

export interface SyncOfflineCheckResult {
  skippedDisabled: boolean;
  quietHours: boolean;
  eligibleHospitals: number;
  offlineHospitals: number;
  stormSuppressed: boolean;
  stormAlertsSent: number;
  offlineAlertsSent: number;
  offlineAlertsFailed: number;
  recoveriesHandled: number;
  recoveryAlertsSent: number;
  skippedNoRecipients: number;
  skippedCooldown: number;
}

export interface ItTestSendInput {
  hospitalId: string;
  hcode: string;
  hospitalName: string;
  cid: string;
  name: string;
}

export interface ItTestSendResult {
  ok: boolean;
  transport: MophAlertTransport;
  detail: string;
  messageId: string | null;
}

function toDate(value: string | Date | null | undefined): Date | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isFinite(d.getTime()) ? d : null;
}

/** Format an instant in Thai locale (Asia/Bangkok) for IT messages. */
export function formatBangkokDateTime(date: Date): string {
  return date.toLocaleString('th-TH', {
    timeZone: 'Asia/Bangkok',
    dateStyle: 'medium',
    timeStyle: 'short',
  });
}

/** Human-readable Thai duration, e.g. "6 ชม. 15 นาที" or "1 วัน 3 ชม.". */
export function formatDurationThai(durationMs: number): string {
  const totalMinutes = Math.max(1, Math.floor(durationMs / 60_000));
  const totalHours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (totalHours >= 24) {
    const days = Math.floor(totalHours / 24);
    const remHours = totalHours % 24;
    return remHours > 0 ? `${days} วัน ${remHours} ชม.` : `${days} วัน`;
  }
  if (totalHours === 0) return `${minutes} นาที`;
  return minutes > 0 ? `${totalHours} ชม. ${minutes} นาที` : `${totalHours} ชม.`;
}

function buildDiagnosticSummary(
  heartbeat: AgentHeartbeat | null,
  hasAgentKey: boolean,
): string {
  if (heartbeat?.detail && heartbeat.detail.trim().length > 0) {
    return `Agent ทำงานอยู่แต่ซิงค์ไม่สำเร็จ (${heartbeat.detail.trim().slice(0, 180)})`;
  }
  if (hasAgentKey) {
    const beatAt = toDate(heartbeat?.at);
    if (beatAt) {
      return `ไม่พบสัญญาณจาก NN-LRMS Agent ล่าสุดเมื่อ ${formatBangkokDateTime(beatAt)} (ตรวจสอบ Windows Service หรือเครื่องที่ติดตั้ง)`;
    }
    return 'ไม่พบสัญญาณจาก NN-LRMS Agent (ตรวจสอบ Windows Service หรือเครื่องที่ติดตั้ง)';
  }
  return 'ไม่พบการซิงค์ข้อมูลจากโรงพยาบาล (ตรวจสอบ HOSxP BMS Gateway / Agent หรือเปิดหน้าเว็บ LRMS)';
}

function errorCodeOf(error: unknown): string {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code: unknown }).code)
    : 'UNKNOWN';
}

function thaiTransportReason(error: unknown): string {
  const code = errorCodeOf(error);
  switch (code) {
    case 'AUTH':
      return 'API ปฏิเสธการยืนยันตัวตน (client-key/secret-key หรือ BMS session ไม่ถูกต้อง)';
    case 'VALIDATION':
    case 'INVALID_CID':
      return 'ข้อมูลที่ส่งไม่ผ่านเงื่อนไข (ตรวจเลขบัตรประชาชน 13 หลักและข้อความ)';
    case 'CLIENT_ERROR':
      return `API ปฏิเสธคำขอ (${code})`;
    case 'RETRYABLE_EXHAUSTED':
    case 'RETRYABLE':
      return 'MOPH Alert API ไม่ตอบสนองหลายครั้ง — ลองใหม่ภายหลัง';
    default:
      return error instanceof Error ? error.message : String(error);
  }
}

/**
 * Deliver one operational LINE Flex + app-inbox message to a single CID.
 * Prefers MOPH Alert Free Form API v3.1 whenever keys are configured (works
 * even when the hospital's BMS session is dead), falling back to BMS session
 * only when v3.1 keys are unset and transport === 'bms'. Never throws.
 */
async function deliverOpsMessage(
  db: DatabaseAdapter,
  hospitalId: string,
  cid: string,
  payload: {
    title: string;
    bubble: Record<string, unknown>;
    html: string;
    text: string;
  },
): Promise<DeliveryOutcome> {
  if (!isValidCid(cid)) {
    return {
      status: 'failed',
      retryable: false,
      messageId: null,
      apiStatus: 'invalid_cid',
      error: 'cid must be 13 digits',
      transport: mophFreeFormConfigured() ? 'v3.1' : mophAlertTransport(),
    };
  }

  // Prefer v3.1 Free Form when configured — offline hospitals cannot refresh a BMS session.
  if (mophFreeFormConfigured()) {
    try {
      const res = await sendMophFreeFormAlert({
        cid,
        messages: [{ type: 'flex', altText: payload.title, contents: payload.bubble }],
        messageTitle: payload.title,
        messageHtml: payload.html,
        messageText: payload.text,
      });
      if (res.success) {
        return {
          status: 'sent',
          retryable: false,
          messageId: res.messageId,
          apiStatus: 'success',
          error: null,
          transport: 'v3.1',
        };
      }
      return {
        status: 'failed',
        retryable: false,
        messageId: res.messageId,
        apiStatus: 'failed',
        error: res.reason ?? 'MOPH Alert v3.1 rejected message',
        transport: 'v3.1',
      };
    } catch (error) {
      const code = errorCodeOf(error);
      return {
        status: 'failed',
        retryable: RETRYABLE_ERROR_CODES.has(code),
        messageId: null,
        apiStatus: 'failed',
        error: error instanceof Error ? error.message : String(error),
        transport: 'v3.1',
      };
    }
  }

  if (mophAlertTransport() === 'v3.1') {
    return {
      status: 'failed',
      retryable: false,
      messageId: null,
      apiStatus: 'failed',
      error: 'v3.1 free-form transport not configured: set MOPH_ALERT_CLIENT_KEY and MOPH_ALERT_SECRET_KEY',
      transport: 'v3.1',
    };
  }

  // Fallback for deployments still on bms transport without v3.1 keys.
  try {
    const sessionId = await resolveSessionIdForHospital(db, hospitalId);
    const res = await sendMophPrompt({
      sessionId,
      cid,
      title: payload.title,
      text: payload.text,
      flex: payload.bubble,
    });
    const apiStatus = res.line.status;
    const status =
      apiStatus === 'success' ? 'sent' : apiStatus === 'skipped' ? 'skipped' : 'failed';
    return {
      status,
      retryable: false,
      messageId: res.messageId,
      apiStatus,
      error: status === 'sent' ? null : `bms line status: ${apiStatus}`,
      transport: 'bms',
    };
  } catch (error) {
    const code = errorCodeOf(error);
    return {
      status: 'failed',
      retryable: RETRYABLE_ERROR_CODES.has(code),
      messageId: null,
      apiStatus: 'failed',
      error:
        error instanceof Error
          ? error.message
          : 'BMS session unavailable and MOPH Alert v3.1 keys not configured',
      transport: 'bms',
    };
  }
}

/** Record one terminal audit row in moph_alert_log (zero PHI). */
async function recordOpsAuditRow(
  db: DatabaseAdapter,
  row: {
    caseId: string;
    hospitalId: string;
    originHcode: string;
    hospitalName: string;
    recipient: OpsRecipient;
    severity: 'high' | 'notify';
    ruleId: string;
    title: string;
    localDate: string;
    outcome: DeliveryOutcome;
    nowIso: string;
  },
): Promise<void> {
  try {
    await db.query(
      `INSERT INTO moph_alert_log
         (id, case_id, hospital_id, origin_hcode, hospital_name, recipient_cid,
          recipient_scope, recipient_name, detail_level, alert_source, severity,
          rule_id, title, patient_name_enc, status, message_id, api_status,
          attempts, last_error, local_date, sent_at, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'aggregate',$9,$10,$11,$12,NULL,$13,$14,$15,1,$16,$17,$18,$19,$19)
       ON CONFLICT (case_id, hospital_id, recipient_cid, alert_source, severity, rule_id, local_date)
       DO NOTHING`,
      [
        randomUUID(),
        row.caseId,
        row.hospitalId,
        row.originHcode,
        row.hospitalName,
        row.recipient.cid,
        row.recipient.scope,
        row.recipient.name || null,
        ALERT_SOURCE,
        row.severity,
        row.ruleId,
        row.title.slice(0, 200),
        row.outcome.status,
        row.outcome.messageId,
        row.outcome.apiStatus,
        row.outcome.error,
        row.localDate,
        row.outcome.status === 'sent' ? row.nowIso : null,
        row.nowIso,
      ],
    );
  } catch (error) {
    logger.warn('sync_offline_audit_write_failed', {
      hcode: row.originHcode,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Resolve deduplicated recipients for one hospital's sync-offline / recovery alert:
 *   1. Active admin-managed `hospital_it_contacts` (always included)
 *   2. Users who EXPLICITLY enabled `sync_offline` for this hospital on `/profile`
 */
export async function resolveSyncOfflineRecipients(
  db: DatabaseAdapter,
  hospitalId: string,
  hcode: string,
): Promise<OpsRecipient[]> {
  const [itRows, explicitSubs] = await Promise.all([
    db.query<{ cid: string; name: string }>(
      `SELECT cid, name
         FROM hospital_it_contacts
        WHERE hospital_id = ? AND is_active = true
        ORDER BY name, created_at`,
      [hospitalId],
    ),
    explicitSubscribersForEvent(db, hcode, ALERT_SOURCE),
  ]);

  const seen = new Set<string>();
  const recipients: OpsRecipient[] = [];

  for (const it of itRows) {
    const cid = it.cid.trim();
    if (!isValidCid(cid) || seen.has(cid)) continue;
    seen.add(cid);
    recipients.push({ cid, name: it.name, scope: 'hospital_it' });
  }

  for (const sub of explicitSubs) {
    const cid = sub.cid.trim();
    if (!isValidCid(cid) || seen.has(cid)) continue;
    seen.add(cid);
    recipients.push({ cid, name: '', scope: 'self_subscribed' });
  }

  return recipients;
}

async function upsertAlertState(
  db: DatabaseAdapter,
  params: {
    hospitalId: string;
    offlineSince: string | null;
    isAlerted: boolean;
    lastAlertedAt: string | null;
    lastRecoveredAt: string | null;
    alertCount: number;
    lastErrorSummary: string | null;
    nowIso: string;
  },
): Promise<void> {
  await db.query(
    `INSERT INTO sync_offline_alert_state
       (id, hospital_id, offline_since, is_alerted, last_alerted_at,
        last_recovered_at, alert_count, last_error_summary, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT (hospital_id) DO UPDATE SET
       offline_since = EXCLUDED.offline_since,
       is_alerted = EXCLUDED.is_alerted,
       last_alerted_at = EXCLUDED.last_alerted_at,
       last_recovered_at = COALESCE(EXCLUDED.last_recovered_at, sync_offline_alert_state.last_recovered_at),
       alert_count = EXCLUDED.alert_count,
       last_error_summary = EXCLUDED.last_error_summary,
       updated_at = EXCLUDED.updated_at`,
    [
      randomUUID(),
      params.hospitalId,
      params.offlineSince,
      params.isAlerted,
      params.lastAlertedAt,
      params.lastRecoveredAt,
      params.alertCount,
      params.lastErrorSummary,
      params.nowIso,
    ],
  );
}

async function handleStormSuppression(
  db: DatabaseAdapter,
  offline: WatchedHospitalRow[],
  totalEligible: number,
  policy: SyncOfflineAlertPolicy,
  now: Date,
): Promise<number> {
  const nowIso = now.toISOString();
  const cooldownMs = policy.thresholdHours * 3600_000;
  const prevRows = await db.query<{ value: string | null }>(
    `SELECT value FROM system_config WHERE key = ?`,
    [STORM_CONFIG_KEY],
  );
  const lastStormAt = toDate(prevRows[0]?.value);
  if (lastStormAt && now.getTime() - lastStormAt.getTime() < cooldownMs) {
    return 0;
  }

  const provinces = new Set<string>();
  for (const h of offline) {
    if (h.province_code && h.province_code.trim()) provinces.add(h.province_code.trim());
  }
  const activeProvRows = await db.query<{ value: string | null }>(
    `SELECT value FROM system_config WHERE key = 'active_province_code'`,
  );
  if (activeProvRows[0]?.value?.trim()) {
    provinces.add(activeProvRows[0].value.trim());
  }
  if (provinces.size === 0) return 0;

  const provList = [...provinces];
  const monitors = await db.query<{ cid: string; name: string }>(
    `SELECT cid, name
       FROM moph_center_monitors
      WHERE province IN (${provList.map(() => '?').join(', ')})
        AND is_active = true
      ORDER BY name`,
    provList,
  );

  const seen = new Set<string>();
  const recipients: OpsRecipient[] = [];
  for (const m of monitors) {
    const cid = m.cid.trim();
    if (!isValidCid(cid) || seen.has(cid)) continue;
    seen.add(cid);
    recipients.push({ cid, name: m.name, scope: 'province_center' });
  }
  if (recipients.length === 0) return 0;

  const sampleHospitals = offline.slice(0, 5).map((h) => `${h.name} (${h.hcode})`);
  const input = {
    offlineCount: offline.length,
    totalEligible,
    thresholdHours: policy.thresholdHours,
    sampleHospitals,
    checkedAtLabel: formatBangkokDateTime(now),
  };
  const title = stormOutageTitle(input);
  const bubble = buildStormOutageFlex(input);
  const { html, text } = buildStormOutageMessage(input);
  const localDate = mophAlertLocalDate(now);
  const ruleId = `storm_${Math.floor(now.getTime() / 60_000)}`;
  const anchor = offline[0];

  let sent = 0;
  let retryableFailures = 0;
  for (const recipient of recipients) {
    const outcome = await deliverOpsMessage(db, anchor.id, recipient.cid, {
      title,
      bubble,
      html,
      text,
    });
    if (outcome.status === 'sent') sent++;
    else if (outcome.retryable) retryableFailures++;
    await recordOpsAuditRow(db, {
      caseId: `SYNC-STORM-${localDate}`,
      hospitalId: anchor.id,
      originHcode: anchor.hcode,
      hospitalName: anchor.name,
      recipient,
      severity: 'high',
      ruleId,
      title,
      localDate,
      outcome,
      nowIso,
    });
  }

  if (sent > 0 || retryableFailures === 0) {
    await db.query(
      `INSERT INTO system_config (key, value, updated_at)
       VALUES ($1, $2, $3)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
      [STORM_CONFIG_KEY, nowIso, nowIso],
    );
  }
  return sent;
}

/**
 * Evaluate all active reporting hospitals once:
 *   1. Recover any previously-alerted hospital whose `last_sync_at` is fresh again.
 *   2. Honor quiet hours (Asia/Bangkok) before dispatching notifications.
 *   3. Suppress individual blasts during a central storm (≥50% & ≥3 hospitals offline).
 *   4. Alert each offline hospital's IT contacts & explicit `sync_offline` subscribers
 *      once on outage start and again after the reminder cooldown.
 */
export async function runSyncOfflineCheck(
  db: DatabaseAdapter,
  now: Date = new Date(),
  policyOverride?: Partial<SyncOfflineAlertPolicy>,
): Promise<SyncOfflineCheckResult> {
  const result: SyncOfflineCheckResult = {
    skippedDisabled: false,
    quietHours: false,
    eligibleHospitals: 0,
    offlineHospitals: 0,
    stormSuppressed: false,
    stormAlertsSent: 0,
    offlineAlertsSent: 0,
    offlineAlertsFailed: 0,
    recoveriesHandled: 0,
    recoveryAlertsSent: 0,
    skippedNoRecipients: 0,
    skippedCooldown: 0,
  };

  if (!syncOfflineAlertsEnabled()) {
    result.skippedDisabled = true;
    return result;
  }

  const basePolicy = syncOfflineAlertPolicy();
  const policy: SyncOfflineAlertPolicy = { ...basePolicy, ...policyOverride };
  const thresholdMs = policy.thresholdHours * 3600_000;
  const reminderMs = policy.reminderHours * 3600_000;
  const quietNow = isWithinQuietHours(now, policy.quietHours);
  const nowIso = now.toISOString();
  const localDate = mophAlertLocalDate(now);
  const epochMin = Math.floor(now.getTime() / 60_000);

  const rows = await db.query<WatchedHospitalRow>(
    `SELECT h.id, h.hcode, h.name, h.province_code, h.last_sync_at,
            hbc.data_purged_at,
            s.id AS state_id, s.offline_since, s.is_alerted,
            s.last_alerted_at, s.alert_count
       FROM hospitals h
       LEFT JOIN hospital_bms_config hbc ON hbc.hospital_id = h.id
       LEFT JOIN sync_offline_alert_state s ON s.hospital_id = h.id
      WHERE h.is_active = true
      ORDER BY h.hcode`,
  );

  // Exclude non-reporting units (00000, 00042), purged hospitals, and never-synced hospitals.
  const eligible = rows.filter((h) => {
    if (isNonReportingHcode(h.hcode)) return false;
    if (h.data_purged_at != null) return false;
    return toDate(h.last_sync_at) !== null;
  });
  result.eligibleHospitals = eligible.length;

  const offline: WatchedHospitalRow[] = [];
  const recovered: WatchedHospitalRow[] = [];

  for (const h of eligible) {
    const lastSync = toDate(h.last_sync_at)!;
    const ageMs = now.getTime() - lastSync.getTime();
    if (ageMs >= thresholdMs) {
      offline.push(h);
    } else if (Boolean(h.is_alerted) || h.offline_since != null || h.last_alerted_at != null) {
      recovered.push(h);
    }
  }
  result.offlineHospitals = offline.length;

  // 1. Always clear outage state on recovery immediately; send recovery LINE only
  //    outside quiet hours so we never wake IT staff at 03:00.
  for (const h of recovered) {
    const wasAlerted = Boolean(h.is_alerted);
    await upsertAlertState(db, {
      hospitalId: h.id,
      offlineSince: null,
      isAlerted: false,
      lastAlertedAt: null,
      lastRecoveredAt: nowIso,
      alertCount: 0,
      lastErrorSummary: null,
      nowIso,
    });
    if (!wasAlerted) continue;
    result.recoveriesHandled++;
    if (quietNow) continue;

    const recipients = await resolveSyncOfflineRecipients(db, h.id, h.hcode);
    if (recipients.length === 0) continue;

    const lastSync = toDate(h.last_sync_at)!;
    const tplInput = {
      kind: 'recovered' as const,
      hospitalName: h.name,
      hcode: h.hcode,
      lastSyncLabel: formatBangkokDateTime(lastSync),
    };
    const title = syncOfflineTitle(tplInput);
    const bubble = buildSyncOfflineFlex(tplInput);
    const { html, text } = buildSyncOfflineMessage(tplInput);

    for (const recipient of recipients) {
      const outcome = await deliverOpsMessage(db, h.id, recipient.cid, {
        title,
        bubble,
        html,
        text,
      });
      if (outcome.status === 'sent') result.recoveryAlertsSent++;
      await recordOpsAuditRow(db, {
        caseId: `SYNC-RECOVERED-${h.hcode}`,
        hospitalId: h.id,
        originHcode: h.hcode,
        hospitalName: h.name,
        recipient,
        severity: 'notify',
        ruleId: `recovered_${epochMin}`,
        title,
        localDate,
        outcome,
        nowIso,
      });
    }
  }

  // 2. Quiet hours gate: defer offline/storm alerts until quiet hours end (e.g. 08:00).
  if (quietNow) {
    result.quietHours = true;
    return result;
  }

  if (offline.length === 0) return result;

  // 3. Storm suppression: when a large fraction of hospitals go offline together,
  //    suspect a central/BMS outage and notify province center monitors once.
  if (
    offline.length >= policy.stormMinHospitals &&
    eligible.length > 0 &&
    offline.length / eligible.length >= policy.stormRatio
  ) {
    result.stormSuppressed = true;
    result.stormAlertsSent = await handleStormSuppression(
      db,
      offline,
      eligible.length,
      policy,
      now,
    );
    logger.warn('sync_offline_storm_suppressed', {
      offlineCount: offline.length,
      eligibleCount: eligible.length,
      stormAlertsSent: result.stormAlertsSent,
    });
    return result;
  }

  // One bulk query to know which hospitals have an active agent key installed.
  const agentKeyRows = await db.query<{ hospital_id: string }>(
    `SELECT DISTINCT hospital_id
       FROM webhook_api_keys
      WHERE is_active = true AND scopes LIKE '%agent:%'`,
  );
  const agentHospitalIds = new Set(agentKeyRows.map((r) => r.hospital_id));

  // 4. Per-hospital offline alerts with cooldown + diagnostic enrichment.
  for (const h of offline) {
    const isAlerted = Boolean(h.is_alerted);
    const lastAlertedAt = toDate(h.last_alerted_at);

    if (isAlerted) {
      if (policy.reminderHours <= 0) {
        result.skippedCooldown++;
        continue;
      }
      if (lastAlertedAt && now.getTime() - lastAlertedAt.getTime() < reminderMs) {
        result.skippedCooldown++;
        continue;
      }
    } else if (lastAlertedAt) {
      // Previous attempt hit only terminal failures (e.g., invalid CID or missing v3.1 keys):
      // wait at least the reminder cooldown (or 6h if reminders disabled) before re-trying.
      const terminalCooldownMs = reminderMs > 0 ? reminderMs : thresholdMs;
      if (now.getTime() - lastAlertedAt.getTime() < terminalCooldownMs) {
        result.skippedCooldown++;
        continue;
      }
    }

    const recipients = await resolveSyncOfflineRecipients(db, h.id, h.hcode);
    if (recipients.length === 0) {
      result.skippedNoRecipients++;
      logger.debug('sync_offline_no_recipients', { hcode: h.hcode });
      continue;
    }

    let heartbeat: AgentHeartbeat | null = null;
    try {
      heartbeat = await getAgentHeartbeat(h.id);
    } catch {
      heartbeat = null;
    }

    const lastSync = toDate(h.last_sync_at)!;
    const ageMs = now.getTime() - lastSync.getTime();
    const diagnostic = buildDiagnosticSummary(heartbeat, agentHospitalIds.has(h.id));
    const tplInput = {
      kind: 'offline' as const,
      hospitalName: h.name,
      hcode: h.hcode,
      lastSyncLabel: formatBangkokDateTime(lastSync),
      offlineDurationLabel: formatDurationThai(ageMs),
      diagnostic,
      isReminder: isAlerted,
    };
    const title = syncOfflineTitle(tplInput);
    const bubble = buildSyncOfflineFlex(tplInput);
    const { html, text } = buildSyncOfflineMessage(tplInput);
    const ruleId = isAlerted ? `reminder_${epochMin}` : `offline_${epochMin}`;

    let sentForHospital = 0;
    let failedForHospital = 0;
    let retryableFailures = 0;

    for (const recipient of recipients) {
      const outcome = await deliverOpsMessage(db, h.id, recipient.cid, {
        title,
        bubble,
        html,
        text,
      });
      if (outcome.status === 'sent') {
        sentForHospital++;
      } else {
        failedForHospital++;
        if (outcome.retryable) retryableFailures++;
      }
      await recordOpsAuditRow(db, {
        caseId: `SYNC-OFFLINE-${h.hcode}`,
        hospitalId: h.id,
        originHcode: h.hcode,
        hospitalName: h.name,
        recipient,
        severity: 'high',
        ruleId,
        title,
        localDate,
        outcome,
        nowIso,
      });
    }

    result.offlineAlertsSent += sentForHospital;
    result.offlineAlertsFailed += failedForHospital;

    const offlineSinceIso = toDate(h.offline_since)?.toISOString() ?? lastSync.toISOString();
    const prevCount = Number(h.alert_count ?? 0);

    if (sentForHospital > 0) {
      await upsertAlertState(db, {
        hospitalId: h.id,
        offlineSince: offlineSinceIso,
        isAlerted: true,
        lastAlertedAt: nowIso,
        lastRecoveredAt: null,
        alertCount: prevCount + 1,
        lastErrorSummary: diagnostic,
        nowIso,
      });
    } else if (retryableFailures === 0) {
      // Terminal failures only — stamp cooldown timestamp so we don't hammer MorProm every 15 min.
      await upsertAlertState(db, {
        hospitalId: h.id,
        offlineSince: offlineSinceIso,
        isAlerted,
        lastAlertedAt: nowIso,
        lastRecoveredAt: null,
        alertCount: prevCount,
        lastErrorSummary: diagnostic,
        nowIso,
      });
    }
  }

  return result;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Send one test LINE alert to a hospital IT contact from the Admin UI.
 * Mirrors sendSelfTestNotification: returns an inline Thai outcome and does
 * NOT pollute `moph_alert_log`.
 */
export async function sendHospitalItTestNotification(
  db: DatabaseAdapter,
  input: ItTestSendInput,
): Promise<ItTestSendResult> {
  const now = new Date();
  const when = formatBangkokDateTime(now);
  const title = `ทดสอบแจ้งเตือน IT — ${input.hospitalName} (${input.hcode})`;
  const text =
    `ข้อความทดสอบแจ้งเตือนผู้ดูแล IT\n` +
    `โรงพยาบาล: ${input.hospitalName} (${input.hcode})\n` +
    `ผู้รับ: ${input.name}\n` +
    `เวลา: ${when}\n` +
    `หากได้รับข้อความนี้ แสดงว่าพร้อมรับแจ้งเตือนเมื่อระบบขาดการซิงค์เกิน 6 ชม.`;
  const html =
    `<div><strong>ข้อความทดสอบแจ้งเตือนผู้ดูแล IT</strong></div>` +
    `<div>โรงพยาบาล: ${escapeHtml(input.hospitalName)} (${escapeHtml(input.hcode)})</div>` +
    `<div>ผู้รับ: ${escapeHtml(input.name)}</div>` +
    `<div>เวลา: ${escapeHtml(when)}</div>` +
    `<div>หากได้รับข้อความนี้ แสดงว่าพร้อมรับแจ้งเตือนเมื่อระบบขาดการซิงค์เกิน 6 ชม.</div>`;
  const bubble: Record<string, unknown> = {
    type: 'bubble',
    body: {
      type: 'box',
      layout: 'vertical',
      spacing: 'sm',
      contents: [
        {
          type: 'text',
          text: 'ทดสอบแจ้งเตือนผู้ดูแล IT',
          weight: 'bold',
          size: 'xl',
          color: '#2563eb',
          wrap: true,
        },
        {
          type: 'text',
          text: `โรงพยาบาล: ${input.hospitalName} (${input.hcode})`,
          weight: 'bold',
          wrap: true,
        },
        { type: 'text', text: `ผู้รับ: ${input.name}`, wrap: true },
        { type: 'text', text: `เวลา: ${when}`, size: 'sm', wrap: true },
        {
          type: 'text',
          text: 'หากได้รับข้อความนี้ แสดงว่าพร้อมรับแจ้งเตือนเมื่อระบบขาดการซิงค์เกิน 6 ชม.',
          size: 'sm',
          color: '#6b7280',
          wrap: true,
        },
      ],
    },
  };

  try {
    const outcome = await deliverOpsMessage(db, input.hospitalId, input.cid, {
      title,
      bubble,
      html,
      text,
    });
    if (outcome.status === 'sent') {
      return {
        ok: true,
        transport: outcome.transport,
        detail: 'ส่งสำเร็จ — ตรวจสอบ LINE หมอพร้อมของผู้ดูแล IT (อาจใช้เวลาไม่กี่วินาที)',
        messageId: outcome.messageId,
      };
    }
    if (outcome.status === 'skipped') {
      return {
        ok: false,
        transport: outcome.transport,
        detail: 'API ข้ามการส่ง (skipped) — ผู้รับอาจยังไม่ผูก LINE หมอพร้อม',
        messageId: outcome.messageId,
      };
    }
    return {
      ok: false,
      transport: outcome.transport,
      detail: outcome.error
        ? `ส่งไม่สำเร็จ — ${outcome.error}`
        : 'ส่งไม่สำเร็จ — ตรวจ client-key/secret-key และ CID กับ MOPH',
      messageId: outcome.messageId,
    };
  } catch (error) {
    return {
      ok: false,
      transport: mophFreeFormConfigured() ? 'v3.1' : mophAlertTransport(),
      detail: thaiTransportReason(error),
      messageId: null,
    };
  }
}

let intervalTimer: NodeJS.Timeout | null = null;
let firstTimer: NodeJS.Timeout | null = null;

/** Start the periodic sync-offline watchdog timer. Idempotent. */
export function scheduleSyncOfflineAlerts(db: DatabaseAdapter): void {
  if (intervalTimer || firstTimer) return;
  const policy = syncOfflineAlertPolicy();
  const run = async () => {
    try {
      const summary = await runSyncOfflineCheck(db);
      if (
        summary.offlineAlertsSent > 0 ||
        summary.offlineAlertsFailed > 0 ||
        summary.recoveryAlertsSent > 0 ||
        summary.stormSuppressed
      ) {
        logger.info('sync_offline_watchdog_cycle', { ...summary });
      }
    } catch (error) {
      logger.error('sync_offline_watchdog_failed', { error });
    }
  };
  firstTimer = setTimeout(() => {
    firstTimer = null;
    void run();
    intervalTimer = setInterval(() => void run(), policy.checkIntervalMs);
    intervalTimer.unref?.();
  }, policy.startupGraceMs);
  firstTimer.unref?.();
}

export function stopSyncOfflineAlerts(): void {
  if (firstTimer) {
    clearTimeout(firstTimer);
    firstTimer = null;
  }
  if (intervalTimer) {
    clearInterval(intervalTimer);
    intervalTimer = null;
  }
}
