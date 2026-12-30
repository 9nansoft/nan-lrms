// Server-side schedule for the maternity assessment (LR) pull.
//
// The [LR] forms used to reach the cache only when a ward tab was open: the
// browser asked HOSxP for the rows and pushed them. A ward with no tab open
// therefore had no forms at all, and the forms only caught up when somebody
// happened to look at the board.
//
// This scheduler pulls the forms on its own, so the cache is filled whether or
// not a browser is watching. It is deliberately SEPARATE from the legacy
// patient polling, which runs in the browser (see the note in
// src/app/api/startup.ts): this timer only ever touches the assessment forms.
//
// Four properties matter here:
//
//  1. A hospital's failure must never take the others down. One hospital's
//     tunnel being down is a normal condition, not an outage.
//  2. A slow pull must never overlap the next tick: the same hospital would
//     then be pulled twice at once, and the two pulls would race on the same
//     cursor.
//  3. A hospital that cannot be reached is asked less and less often. A
//     workstation that was replaced leaves a dead tunnel behind for weeks;
//     asking it every five minutes only fills the log.
//  4. A hospital whose agent reads the HOSxP database itself is left to that
//     agent: it sends the rows along with its push.
import type { DatabaseAdapter } from '@/db/adapter';
import {
  pullMaternityAssessmentsFromHosxp,
  runAssessmentPullExclusively,
  type AssessmentSyncResult,
} from './maternity-assessment';
import { getAgentHeartbeat, isAgentHeartbeatFresh } from './agent-heartbeat';
import {
  ASSESSMENT_RECONCILE_INTERVAL_MS,
  MATERNITY_ASSESSMENT_FORMS,
} from '@/config/maternity-assessments';
import { logger } from '@/lib/logger';

/**
 * How often the assessment forms are pulled.
 *
 * The forms change a few times a day, so a 5-minute cadence is already far
 * more often than the data changes. The pull is cursor-driven — a cycle that
 * finds nothing new costs one cheap query per form — so the repeat costs
 * almost nothing and keeps the cache warm instead of catching up in a burst.
 */
export const ASSESSMENT_SYNC_INTERVAL_MS = 5 * 60 * 1000;

/**
 * When each hospital's reconciliation pass last ran.
 *
 * The reconciliation pass re-reads a window of rows and drops the cached
 * rows HOSxP no longer has. It is far more work than the incremental pull
 * and finds nothing most of the time, so it runs once an hour per hospital
 * instead of on every tick.
 */
const lastReconcileAt = new Map<string, number>();

/**
 * True when the hospital's reconciliation pass is due.
 *
 * A hospital that is new, or whose last pass failed, is due right away: the
 * pass is marked as done only when it actually ran.
 */
function isReconcileDue(hospitalId: string, now: number): boolean {
  const last = lastReconcileAt.get(hospitalId);
  if (last === undefined) return true;
  return now - last >= ASSESSMENT_RECONCILE_INTERVAL_MS;
}

/** The longest an unreachable hospital waits for its next try: an hour. */
const MAX_BACKOFF_TICKS = (60 * 60 * 1000) / ASSESSMENT_SYNC_INTERVAL_MS;

interface Backoff {
  /** The tunnel that failed — another one deserves a try right away. */
  tunnelUrl: string;
  /** Failed pulls in a row. */
  failures: number;
  /** Ticks still to sit out. */
  ticksToSkip: number;
}

/** The hospitals whose last pull could not reach HOSxP. */
const backoffs = new Map<string, Backoff>();

/** True when the hospital sits this tick out. */
function sitsOut({ id, tunnelUrl }: PullableHospital): boolean {
  const backoff = backoffs.get(id);
  if (!backoff) return false;
  if (backoff.tunnelUrl !== tunnelUrl) {
    backoffs.delete(id);
    return false;
  }
  if (backoff.ticksToSkip === 0) return false;
  backoff.ticksToSkip -= 1;
  return true;
}

/** Wait 1, 2, 4, 8 … ticks after a failed pull, an hour at most. */
function backOff({ id, tunnelUrl }: PullableHospital): void {
  const failures = (backoffs.get(id)?.failures ?? 0) + 1;
  const waitTicks = Math.min(2 ** (failures - 1), MAX_BACKOFF_TICKS);
  backoffs.set(id, { tunnelUrl, failures, ticksToSkip: waitTicks - 1 });
  logger.warn('assessment_scheduled_sync_backoff', {
    hospitalId: id,
    failures,
    retryInMinutes: (waitTicks * ASSESSMENT_SYNC_INTERVAL_MS) / 60_000,
  });
}

/**
 * True when the pull got nothing out of HOSxP at all: no session, or every
 * form failed. A single failing form is that form's problem — the others
 * must keep their pace.
 */
function couldNotReach(result: AssessmentSyncResult): boolean {
  if (result.error === null || result.purged) return false;
  return (
    result.failedForms.length === 0 ||
    result.failedForms.length === MATERNITY_ASSESSMENT_FORMS.length
  );
}

/**
 * True when the hospital's agent reads the database itself and its last
 * cycle went through. An agent on the gateway only sends a hint, so its
 * hospital still needs this timer.
 */
async function agentSendsTheRows(hospitalId: string): Promise<boolean> {
  try {
    const heartbeat = await getAgentHeartbeat(hospitalId);
    return (
      heartbeat?.mode === 'database' && !heartbeat.detail && isAgentHeartbeatFresh(heartbeat)
    );
  } catch (error) {
    // Not knowing must not stop the pull.
    logger.warn('assessment_agent_heartbeat_read_failed', {
      hospitalId,
      error: errorMessage(error),
    });
    return false;
  }
}

/** The message of a thrown value, for the logs. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface PullableHospital {
  id: string;
  tunnelUrl: string;
}

/**
 * The hospitals this timer may pull: active, with a tunnel URL to reach
 * HOSxP through, and not purged.
 *
 * A purged hospital (data_purged_at set — its data was deleted on request)
 * is skipped like every other sync path skips it: the hospital must be
 * re-onboarded before its data comes back.
 */
async function selectPullableHospitals(db: DatabaseAdapter): Promise<PullableHospital[]> {
  const rows = await db.query<{ id: string; tunnel_url: string }>(
    `SELECT h.id, c.tunnel_url
       FROM hospitals h
       JOIN hospital_bms_config c ON c.hospital_id = h.id
      WHERE h.is_active = true
        AND c.tunnel_url IS NOT NULL
        AND TRIM(c.tunnel_url) <> ''
        AND c.data_purged_at IS NULL
      ORDER BY h.id`,
  );
  return rows.map((row) => ({ id: row.id, tunnelUrl: row.tunnel_url }));
}

/**
 * Pull one hospital's forms. Never throws — a failure is logged and the
 * other hospitals carry on.
 *
 * The pull runs under the SHARED per-hospital lock (see
 * runAssessmentPullExclusively), so it also steps aside for a browser/agent
 * push or a backstop pull that is mid-flight — not only for the scheduler's
 * own previous tick.
 */
async function pullHospital(db: DatabaseAdapter, hospital: PullableHospital): Promise<void> {
  const hospitalId = hospital.id;
  if (await agentSendsTheRows(hospitalId)) {
    backoffs.delete(hospitalId);
    return;
  }
  if (sitsOut(hospital)) return;

  const reconcile = isReconcileDue(hospitalId, Date.now());
  let result: Awaited<ReturnType<typeof pullMaternityAssessmentsFromHosxp>> | null;
  try {
    result = await runAssessmentPullExclusively(hospitalId, () =>
      pullMaternityAssessmentsFromHosxp(db, hospitalId, { reconcile }),
    );
  } catch (error) {
    logger.error('assessment_scheduled_sync_failed', {
      hospitalId,
      error: errorMessage(error),
    });
    backOff(hospital);
    return;
  }
  if (result === null) {
    // Another pull for this hospital is still running — the scheduler's own
    // previous tick, a push, or the backstop. Starting a second one would
    // race it on the same cursor.
    logger.debug('assessment_scheduled_sync_skipped', { hospitalId });
    return;
  }
  if (couldNotReach(result)) backOff(hospital);
  else backoffs.delete(hospitalId);
  if (reconcile && result.reconcileError === null) {
    // The pass ran and did not fail — the next one is an hour away. A pass
    // that failed is NOT marked as done: the next tick tries again.
    lastReconcileAt.set(hospitalId, Date.now());
  }
  logger.info('assessment_scheduled_sync', {
    hospitalId,
    upserted: result.upserted,
    deleted: result.deleted,
    purged: result.purged,
    failedForms: result.failedForms,
    metadataError: result.metadataError,
    reconcileError: result.reconcileError,
  });
}

/**
 * One pass over the hospitals: every pullable hospital is pulled once,
 * except the ones backing off or served by their own agent.
 *
 * Never throws — a failure is logged and the pass carries on. The hospitals
 * are pulled concurrently so one hospital's slow tunnel does not hold the
 * others back.
 */
export async function runAssessmentSyncOnce(db: DatabaseAdapter): Promise<void> {
  let hospitals: PullableHospital[];
  try {
    hospitals = await selectPullableHospitals(db);
  } catch (error) {
    logger.error('assessment_scheduled_sync_failed', { error: errorMessage(error) });
    return;
  }

  await Promise.allSettled(hospitals.map((hospital) => pullHospital(db, hospital)));
}

// --- In-process scheduling --------------------------------------------------

interface AssessmentScheduleState {
  /** The timer of the first run. */
  initialTimer: ReturnType<typeof setTimeout>;
  /** The timer of the repeats — armed once the first run has fired. */
  interval?: ReturnType<typeof setInterval>;
}

// HMR-safe: pin the timer handles on globalThis (same pattern as the audit
// retention schedule in src/services/audit-retention.ts) so a Next.js dev
// reload doesn't register a second competing timer on top of the one from the
// previous module instance.
const _global = globalThis as unknown as { __assessmentSyncSchedule?: AssessmentScheduleState };

/**
 * Registers the assessment pull: one run one interval from now (NOT awaited by
 * the caller — a pull talks to HOSxP and must not delay the startup path),
 * then a run every ASSESSMENT_SYNC_INTERVAL_MS for the life of the process.
 *
 * Idempotent — a second call while a schedule is already registered (an HMR
 * reload in dev) is a no-op. Both timers are `.unref?.()`d so they never hold
 * a short-lived process (tests, CLI) open.
 */
export function scheduleAssessmentSync(db: DatabaseAdapter): void {
  if (_global.__assessmentSyncSchedule) return;

  const runOnce = (): void => {
    // runAssessmentSyncOnce() already catches internally and never rejects;
    // this .catch is defense in depth against an unhandled-rejection crash
    // if that contract ever changes.
    runAssessmentSyncOnce(db).catch((error) => {
      logger.error('assessment_scheduled_sync_failed', { error: errorMessage(error) });
    });
  };

  const initialTimer = setTimeout(() => {
    const state = _global.__assessmentSyncSchedule;
    // Stopped while the first run was still pending — do not arm the repeats.
    if (!state) return;
    runOnce();
    // The repeats are armed AFTER the first run: arming the interval at the
    // same instant would land the first tick and the first interval on the
    // same moment, and one window would pull every hospital twice.
    const interval = setInterval(runOnce, ASSESSMENT_SYNC_INTERVAL_MS);
    interval.unref?.();
    state.interval = interval;
  }, ASSESSMENT_SYNC_INTERVAL_MS);
  initialTimer.unref?.();

  _global.__assessmentSyncSchedule = { initialTimer };
}

/**
 * Tears down the scheduled timers — mirrors stopAuditLogRetentionSchedule() in
 * src/services/audit-retention.ts. Called from shutdownApp() on graceful
 * shutdown, and from tests that need a clean globalThis slate between runs.
 */
export function stopAssessmentSync(): void {
  const state = _global.__assessmentSyncSchedule;
  if (!state) return;
  clearTimeout(state.initialTimer);
  if (state.interval) clearInterval(state.interval);
  _global.__assessmentSyncSchedule = undefined;
}
