// Sync-offline watchdog policy & env configuration.
//
// Single source of truth for the hospital IT sync-offline alert thresholds,
// quiet-hours window, reminder cooldown, and storm-suppression guardrails
// (constitution IV: policy in config, not services or UI).
import { mophAlertsEnabled } from '@/config/moph-alert-config';

export interface QuietHoursConfig {
  /** False when SYNC_OFFLINE_QUIET_HOURS=off or startHour === endHour. */
  enabled: boolean;
  /** Asia/Bangkok hour (0..23) when quiet hours start (inclusive). Default 22 (22:00). */
  startHour: number;
  /** Asia/Bangkok hour (0..23) when quiet hours end (exclusive). Default 8 (resumes 08:00). */
  endHour: number;
}

export interface SyncOfflineAlertPolicy {
  /** Hours since last_sync_at before a hospital is considered offline. Default 6. */
  thresholdHours: number;
  /** Hours before re-alerting for a still-offline hospital (0 = alert once per outage). Default 24. */
  reminderHours: number;
  /** Nighttime quiet-hours window (Asia/Bangkok). */
  quietHours: QuietHoursConfig;
  /** Fraction of eligible hospitals offline at once that triggers storm suppression. Default 0.5. */
  stormRatio: number;
  /** Minimum offline hospital count before storm suppression can fire. Default 3. */
  stormMinHospitals: number;
  /** Watchdog check interval (ms). Default 15 minutes. */
  checkIntervalMs: number;
  /** Delay after server startup before the first check (ms). Default 5 minutes. */
  startupGraceMs: number;
}

/** Master switch: requires both MOPH alerts and sync-offline alerts to be enabled. */
export function syncOfflineAlertsEnabled(): boolean {
  if (!mophAlertsEnabled()) return false;
  return process.env.SYNC_OFFLINE_ALERTS_ENABLED?.trim().toLowerCase() !== 'false';
}

export function syncOfflineQuietHours(): QuietHoursConfig {
  const mode = process.env.SYNC_OFFLINE_QUIET_HOURS?.trim().toLowerCase();
  if (mode === 'off' || mode === 'false' || mode === 'disabled') {
    return { enabled: false, startHour: 22, endHour: 8 };
  }
  const startHour = hourEnv('SYNC_OFFLINE_QUIET_START_HOUR', 22);
  const endHour = hourEnv('SYNC_OFFLINE_QUIET_END_HOUR', 8);
  if (startHour === endHour) {
    return { enabled: false, startHour, endHour };
  }
  return { enabled: true, startHour, endHour };
}

export function syncOfflineAlertPolicy(): SyncOfflineAlertPolicy {
  return {
    thresholdHours: positiveNumEnv('SYNC_OFFLINE_THRESHOLD_HOURS', 6),
    reminderHours: nonNegativeNumEnv('SYNC_OFFLINE_REMINDER_HOURS', 24),
    quietHours: syncOfflineQuietHours(),
    stormRatio: ratioEnv('SYNC_OFFLINE_STORM_RATIO', 0.5),
    stormMinHospitals: Math.max(2, Math.floor(positiveNumEnv('SYNC_OFFLINE_STORM_MIN_HOSPITALS', 3))),
    checkIntervalMs: Math.floor(positiveNumEnv('SYNC_OFFLINE_CHECK_INTERVAL_MS', 15 * 60 * 1000)),
    startupGraceMs: Math.floor(nonNegativeNumEnv('SYNC_OFFLINE_STARTUP_GRACE_MS', 5 * 60 * 1000)),
  };
}

/** Current hour (0..23) in Asia/Bangkok. */
export function bangkokHour(now: Date = new Date()): number {
  const formatted = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Bangkok',
    hour: 'numeric',
    hour12: false,
  }).format(now);
  const parsed = Number(formatted);
  // Some ICU builds format midnight as "24" under hour12:false.
  return parsed === 24 ? 0 : parsed;
}

/**
 * True when `now` falls inside the configured Asia/Bangkok quiet window
 * `[startHour, endHour)`. Handles both overnight wrap-around (e.g. 22 → 8)
 * and same-day ranges (e.g. 1 → 6).
 */
export function isWithinQuietHours(
  now: Date = new Date(),
  quiet: QuietHoursConfig = syncOfflineQuietHours(),
): boolean {
  if (!quiet.enabled || quiet.startHour === quiet.endHour) return false;
  const hour = bangkokHour(now);
  if (quiet.startHour > quiet.endHour) {
    return hour >= quiet.startHour || hour < quiet.endHour;
  }
  return hour >= quiet.startHour && hour < quiet.endHour;
}

/** Format a Bangkok hour as "HH:00 น." for Thai copy. */
export function formatQuietWindowThai(quiet: QuietHoursConfig = syncOfflineQuietHours()): string {
  if (!quiet.enabled) return 'แจ้งเตือนตลอด 24 ชม.';
  const start = `${String(quiet.startHour).padStart(2, '0')}:00`;
  const endPrev = `${String((quiet.endHour + 23) % 24).padStart(2, '0')}:59`;
  const resume = `${String(quiet.endHour).padStart(2, '0')}:00`;
  return `ช่วงเวลาเงียบ ${start}–${endPrev} น. (รวบส่งเวลา ${resume} น.)`;
}

function positiveNumEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function nonNegativeNumEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function hourEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 && n <= 23 ? n : fallback;
}

function ratioEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 && n <= 1 ? n : fallback;
}
