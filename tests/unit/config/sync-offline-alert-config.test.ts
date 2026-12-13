import { describe, it, expect, afterEach } from 'vitest';
import {
  bangkokHour,
  formatQuietWindowThai,
  isWithinQuietHours,
  syncOfflineAlertPolicy,
  syncOfflineAlertsEnabled,
  syncOfflineQuietHours,
} from '@/config/sync-offline-alert-config';

const ENV_KEYS = [
  'MOPH_ALERTS_ENABLED',
  'SYNC_OFFLINE_ALERTS_ENABLED',
  'SYNC_OFFLINE_THRESHOLD_HOURS',
  'SYNC_OFFLINE_REMINDER_HOURS',
  'SYNC_OFFLINE_QUIET_HOURS',
  'SYNC_OFFLINE_QUIET_START_HOUR',
  'SYNC_OFFLINE_QUIET_END_HOUR',
  'SYNC_OFFLINE_STORM_RATIO',
  'SYNC_OFFLINE_STORM_MIN_HOSPITALS',
  'SYNC_OFFLINE_CHECK_INTERVAL_MS',
  'SYNC_OFFLINE_STARTUP_GRACE_MS',
] as const;

describe('sync-offline alert config', () => {
  afterEach(() => {
    for (const key of ENV_KEYS) delete process.env[key];
  });

  it('defaults to 6h threshold, 24h reminder, and 22:00-08:00 Bangkok quiet hours', () => {
    expect(syncOfflineAlertsEnabled()).toBe(true);
    const policy = syncOfflineAlertPolicy();
    expect(policy.thresholdHours).toBe(6);
    expect(policy.reminderHours).toBe(24);
    expect(policy.quietHours).toEqual({ enabled: true, startHour: 22, endHour: 8 });
    expect(policy.stormRatio).toBe(0.5);
    expect(policy.stormMinHospitals).toBe(3);
  });

  it('disables when either MOPH_ALERTS_ENABLED or SYNC_OFFLINE_ALERTS_ENABLED is false', () => {
    process.env.SYNC_OFFLINE_ALERTS_ENABLED = 'false';
    expect(syncOfflineAlertsEnabled()).toBe(false);
    delete process.env.SYNC_OFFLINE_ALERTS_ENABLED;
    process.env.MOPH_ALERTS_ENABLED = 'false';
    expect(syncOfflineAlertsEnabled()).toBe(false);
  });

  it('checks overnight Bangkok quiet hours accurately around 22:00 and 08:00 boundaries', () => {
    // 2026-12-13 21:59 +07:00 = 14:59Z → NOT quiet
    const bkk2159 = new Date('2026-12-13T14:59:00.000Z');
    // 2026-12-13 22:00 +07:00 = 15:00Z → quiet
    const bkk2200 = new Date('2026-12-13T15:00:00.000Z');
    // 2026-12-14 00:05 +07:00 = 17:05Z → quiet (midnight edge)
    const bkk0005 = new Date('2026-12-13T17:05:00.000Z');
    // 2026-12-14 07:59 +07:00 = 00:59Z → quiet
    const bkk0759 = new Date('2026-12-14T00:59:00.000Z');
    // 2026-12-14 08:00 +07:00 = 01:00Z → NOT quiet
    const bkk0800 = new Date('2026-12-14T01:00:00.000Z');

    expect(bangkokHour(bkk0005)).toBe(0);
    expect(isWithinQuietHours(bkk2159)).toBe(false);
    expect(isWithinQuietHours(bkk2200)).toBe(true);
    expect(isWithinQuietHours(bkk0005)).toBe(true);
    expect(isWithinQuietHours(bkk0759)).toBe(true);
    expect(isWithinQuietHours(bkk0800)).toBe(false);
  });

  it('supports disabling quiet hours via SYNC_OFFLINE_QUIET_HOURS=off or equal start/end', () => {
    process.env.SYNC_OFFLINE_QUIET_HOURS = 'off';
    expect(syncOfflineQuietHours().enabled).toBe(false);
    expect(isWithinQuietHours(new Date('2026-12-13T19:00:00.000Z'))).toBe(false);
    expect(formatQuietWindowThai()).toContain('24 ชม.');

    delete process.env.SYNC_OFFLINE_QUIET_HOURS;
    process.env.SYNC_OFFLINE_QUIET_START_HOUR = '22';
    process.env.SYNC_OFFLINE_QUIET_END_HOUR = '22';
    expect(syncOfflineQuietHours().enabled).toBe(false);
  });

  it('parses custom numeric env overrides and falls back on malformed values', () => {
    process.env.SYNC_OFFLINE_THRESHOLD_HOURS = '4';
    process.env.SYNC_OFFLINE_REMINDER_HOURS = '0';
    process.env.SYNC_OFFLINE_QUIET_START_HOUR = '23';
    process.env.SYNC_OFFLINE_QUIET_END_HOUR = '7';
    process.env.SYNC_OFFLINE_STORM_RATIO = '0.6';
    const policy = syncOfflineAlertPolicy();
    expect(policy.thresholdHours).toBe(4);
    expect(policy.reminderHours).toBe(0);
    expect(policy.quietHours).toEqual({ enabled: true, startHour: 23, endHour: 7 });
    expect(policy.stormRatio).toBe(0.6);

    process.env.SYNC_OFFLINE_THRESHOLD_HOURS = '-2';
    process.env.SYNC_OFFLINE_QUIET_START_HOUR = '99';
    expect(syncOfflineAlertPolicy().thresholdHours).toBe(6);
    expect(syncOfflineAlertPolicy().quietHours.startHour).toBe(22);
  });
});
