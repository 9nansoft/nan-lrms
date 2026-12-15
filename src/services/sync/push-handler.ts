// Sync push handler — the ONE implementation of "a client pulled HOSxP data
// and hands it to the central cache".
//
// Two callers, one body:
//   * /api/sync/browser-push — a signed-in hospital staff member's browser
//     tab pulled HOSxP directly from 127.0.0.1:45011 (NextAuth session).
//   * /api/sync/agent-push  — the headless agent installed on the hospital's
//     own workstation pulled the same data (API key).
//
// The hospital is ALWAYS resolved from the caller's credential, never from
// the body, so a client can only push data for its own hospital.
//
// Each request records a SyncProgressRun (trigger='browser' | 'agent') so
// admins see who drove the sync in the /admin · Sync Status tab and the
// per-hospital Sync Log.
import { NextResponse, type NextRequest } from 'next/server';
import { getDatabase } from '@/db/connection';
import { logger } from '@/lib/logger';
import type { SyncRunTrigger } from '@/services/sync/progress-store';
import { serverBmsSession } from '@/services/sync/maternity-assessment';
import { applyHosxpConnectionFacts } from '@/services/sync/hosxp-connection';
import { decryptSafe } from '@/lib/encryption';
import { validateTunnelUrl } from '@/lib/bms-tunnel-url';
import { createBundleAssessmentSource, readAssessmentBundle } from '@/lib/assessment-bundle';
import { API_KEY_SCOPES } from '@/services/webhook';
import { SseManager } from '@/lib/sse';
import {
  processBrowserNewborns,
  newbornSyncCutoffDate,
  type BrowserNewbornsSection,
} from '@/services/sync/newborn';
import {
  pullMaternityAssessmentsFromHosxp,
  runAssessmentPullExclusively,
  readAssessmentCursors,
} from '@/services/sync/maternity-assessment';
import { autoArriveReferrals } from '@/services/referral';
import { enqueueOverdueReferralAlerts } from '@/services/referral-alerts';
import {
  processBrowserReferouts,
  processBrowserReferins,
  processBrowserVisitEvidences,
  getReferralArrivalProbe,
  type BrowserReferoutRow,
  type BrowserReferinRow,
  type BrowserVisitEvidenceRow,
  type BrowserReferoutsResult,
  type BrowserReferinsResult,
} from '@/services/sync/referrals';
import { enqueueHighRiskAlert } from '@/services/risk-alert';
import { resolveAlertOrigin } from '@/services/alert-context';
import { drainMophAlerts } from '@/services/moph-alert-drain';
import { classifyAncItems } from '@/config/anc-classifying-canon';
import type { AncLabIngestStats } from '@/services/anc-lab-ingest';
import { AncRiskLevel, ConnectionStatus } from '@/types/domain';
import {
  processWebhookPayload,
  processAncWebhook,
  processPartographWebhook,
  reconcileAncActiveCids,
  validatePayload,
  validateAncPayload,
  validatePartographPayload,
  type WebhookPayload,
  type WebhookAncPayload,
  type WebhookPartographPayload,
} from '@/services/webhook';
import {
  startSyncRun,
  appendSyncStep,
  finalizeSyncRun,
  type SyncRunOutcome,
} from '@/services/sync/progress-store';

interface BrowserPushBody {
  /** BMS PasteJSON session id the client pulled under — see readBmsSessionId. */
  bms_session_id?: unknown;
  /** `withBirthDate` is a client-supplied diagnostic count, typed `unknown`
   *  because it crosses the trust boundary — narrowed with a typeof check at
   *  the one place it is read, never fed into persistence or control flow. */
  labor?: Omit<WebhookPayload, 'hospitalCode'> & { withBirthDate?: unknown };
  /** `activeCids`: every CID HOSxP's active-ANC query returned this cycle
   *  (before the name probe), omitted when the pull may be truncated. Typed
   *  `unknown` — validated by reconcileAncActiveCids before use. */
  anc?: Omit<WebhookAncPayload, 'hospitalCode' | 'type'> & { activeCids?: unknown };
  partograph?: Omit<WebhookPartographPayload, 'hospitalCode' | 'type'>;
  /** Raw HOSxP delivery rows (labour infants + ipt_pregnancy summaries)
   *  since the server-issued cutoff — see GET below. */
  newborns?: BrowserNewbornsSection;
  /** Raw HOSxP referral rows: referouts from the origin hospital's gateway,
   *  referins observed at the destination, plus ovst visit evidence for the
   *  server-issued probe CIDs (hospitals that never fill the refer-in form).
   *  Optional and best-effort. */
  referrals?: {
    referouts?: BrowserReferoutRow[];
    referins?: BrowserReferinRow[];
    visitEvidences?: BrowserVisitEvidenceRow[];
  };
  /** Maternity assessment forms ([LR] แรกรับ / ระยะคลอด / หลังคลอด).
   *  HINTS ONLY: the browser reports the newest key of each form so the
   *  server knows something changed. The rows themselves are read by the
   *  server from HOSxP — a browser cannot put a row into the cache.
   *  The AGENT of a hospital the server has no HOSxP session for sends the
   *  rows itself (`bundle`); narrowed by readAssessmentBundle. */
  assessments?: {
    hints?: Record<string, number>;
    bundle?: unknown;
  };
  /** HOSxP connection facts the AGENT may hand the server: its gateway
   *  reports the tunnel URL on every cycle, and the marketplace token can be
   *  configured for it. Without a tunnel the server-side pulls (the
   *  assessment timer, the backstop) skip this hospital entirely — so an
   *  agent lets a hospital that never opens a browser still be pulled.
   *  Typed `unknown` like the rest of this body: it crosses the trust
   *  boundary and is narrowed where it is read. */
  hosxp?: {
    bms_url?: unknown;
    marketplace_token?: unknown;
  };
}

// Validate the optional client-supplied BMS session id: non-empty string,
// length-capped. It is an infrastructure credential-ish handle (logger.ts
// SENSITIVE_KEYS redacts session ids), so it is stored ONLY in the Redis
// sync-run record (24h TTL) — never emitted through logger — where operators
// read it via the Sync Log / redis-cli to run diagnostic SQL against the
// hospital's HOSxP through the BMS Session API.
const BMS_SESSION_ID_MAX_LEN = 100;
function readBmsSessionId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > BMS_SESSION_ID_MAX_LEN) return null;
  return trimmed;
}


/**
 * Who is pushing. The hospital is derived from the CALLER's credential
 * (NextAuth session for a browser, API key for the agent) — never from the
 * request body — so a client can only ever write to its own hospital.
 */
export interface PushActor {
  hospitalId: string;
  hcode: string;
  /** Which client drove the push — decides the Sync Log trigger. */
  trigger: SyncRunTrigger;
  /** 'readonly' clients never receive patient identifiers from the bootstrap. */
  accessMode: 'write' | 'readonly';
  /**
   * Capability scopes the caller holds. A browser session holds none — the
   * agent capabilities (handing the server this hospital's tunnel URL) are
   * API-key only, and a scope is written into the key when it is minted.
   */
  scopes: string[];
}

export async function handlePush(request: NextRequest, actor: PushActor): Promise<Response> {
  const startTs = Date.now();
  let runId: string | null = null;
  const hospitalId = actor.hospitalId;
  const hcode = actor.hcode;
  const trigger = actor.trigger;
  let hadWarning = false;
  try {
    const db = await getDatabase();
    const body = (await request.json().catch(() => null)) as BrowserPushBody | null;
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'invalid_json' }, { status: 400 });
    }

    // The browser's PasteJSON session id — the server's only source of a
    // fresh HOSxP session (the tunnel's own /api/SessionID belongs to the
    // local gateway on the ward's workstation and a public tunnel denies it).
    const bmsSessionId = readBmsSessionId(body.bms_session_id);

    // Keep the SERVER's own HOSxP session alive. The server-side backstop
    // (src/services/sync/agent-backstop.ts) pulls over the tunnel when a
    // hospital's agent goes quiet — and it can only do that while it holds a
    // usable session. Every push carries a live session id, so this is where
    // the server's stored bearer is refreshed. Best-effort: a failed refresh
    // must not fail the push.
    if (bmsSessionId) {
      try {
        // forceRefresh: the stored session may still be unexpired and still
        // refused by the gateway. The client just proved a live session
        // exists — exchange it now so the server-side pulls use a bearer
        // that actually works.
        await serverBmsSession(db, hospitalId, { bmsSessionId, forceRefresh: true });
      } catch (e) {
        logger.warn('push_session_refresh_failed', { hcode, error: e });
      }
    }

    // The agent may hand the server the HOSxP connection facts it knows
    // (its gateway reports the tunnel URL every cycle). Without a tunnel the
    // server-side pulls — the 5-minute assessment timer, the backstop — skip
    // this hospital entirely. The tunnel URL is validated against the trusted
    // host allowlist first: it is where the hospital's credentials go.
    const hosxpBmsUrl = typeof body.hosxp?.bms_url === 'string' ? body.hosxp.bms_url : '';
    const hosxpToken =
      typeof body.hosxp?.marketplace_token === 'string' ? body.hosxp.marketplace_token : '';
    // Two different rules for the two facts:
    //
    //   * the TUNNEL URL — the server decides where it pulls from, so only
    //     an AGENT with the `hosxp:configure` capability may set it (a
    //     browser session has no scopes), and it must be this hospital's
    //     tunnel on the trusted host list.
    //   * the MARKETPLACE TOKEN — the hospital's own credential, which the
    //     hospital's own staff session (or its agent) hands over. The
    //     onboarding route already accepts it from a browser, and without it
    //     the server's own pulls get randomised identifiers.
    const maySetTunnel =
      trigger === 'agent' && actor.scopes.includes(API_KEY_SCOPES.HOSXP_CONFIGURE);
    let tunnelUrl: string | null = null;
    if (hosxpBmsUrl) {
      if (!maySetTunnel) {
        logger.warn('push_hosxp_tunnel_ignored', { hcode, trigger });
      } else {
        const tunnelCheck = validateTunnelUrl(hosxpBmsUrl, {
          requireTrustedHost: true,
          hcode,
        });
        if (!tunnelCheck.ok) {
          logger.warn('push_hosxp_tunnel_rejected', { hcode, reason: tunnelCheck.reason });
        } else {
          // The gateway's own string (not URL.toString(), which appends a
          // trailing slash to a bare origin).
          tunnelUrl = hosxpBmsUrl.trim();
        }
      }
    }
    if (tunnelUrl || hosxpToken) {
      try {
        await applyHosxpConnectionFacts(db, hospitalId, {
          bmsUrl: tunnelUrl,
          marketplaceToken: hosxpToken.length > 0 ? hosxpToken : null,
        });
      } catch (e) {
        logger.warn('push_hosxp_connection_failed', { hcode, error: e });
      }
    }

    runId = await startSyncRun(hospitalId, hcode, trigger, {
      bmsSessionId,
    });

    const sseManager = SseManager.getInstance();
    const result: {
      labor?: {
        processed: number;
        newAdmissions: number;
        discharges: number;
        transfers: number;
        // Maternal screening ingest counters (Task 7). Present only when the
        // ingest flag is on AND a patient carried a maternal_screening object;
        // surfaced so the browser client and the admin Sync Log can see
        // persisted assessments, idempotent replays, and — critically —
        // dropped/invalid screenings that would otherwise vanish on this
        // browser-only prod path (review IMPORTANT 1).
        maternalScreenAssessments?: number;
        maternalScreenDuplicates?: number;
        maternalScreenIngestErrors?: string[];
      };
      // downgradesBlocked/visitConflicts are the WHO T4/T5 anomaly counters
      // off WebhookAncResult — surfaced here so the browser client (and the
      // admin Sync Log via the persist_anc step below) can see when the
      // ingest pipeline silently protected data integrity. See WHO
      // containment T6.
      anc?: {
        processed: number;
        downgradesBlocked: number;
        visitConflicts: number;
        fieldOverflows: number;
        labs: AncLabIngestStats;
      };
      ancReconcile?: { closed: number };
      partograph?: { accepted: number; skipped: number };
      assessments?: { upserted: number; skipped: number; failed: number };
      newborns?: { upserted: number; journeys: number; failedAns: number };
      referrals?: {
        referouts: BrowserReferoutsResult;
        referins: BrowserReferinsResult;
        visitEvidences: BrowserReferinsResult;
      };
    } = {};

    // Labor — main payload, mirrors webhook 'labor' default route.
    // Run the same validator that /api/webhooks/patient-data uses so a
    // malformed CID (12-digit truncation, encrypted-blob leftover from a
    // missing marketplace_token) never reaches cached_patients with a
    // junk cidHash that won't match a real patient.
    //
    // Two labor shapes are handled:
    //   1. Has patients to upsert → validate (CID etc.) then process. The
    //      authoritative active set (activeAns) rides along so the server can
    //      reconcile discharges.
    //   2. No patients but an explicit activeAns set → reconcile-only push.
    //      The ward emptied (Occupied=0) or every row was dropped by the name
    //      probe; nothing to upsert, but we must still close out the cached
    //      ACTIVE patients HOSxP no longer returns (Mantis #9505). validatePayload
    //      rejects an empty patients array, so we call the processor directly —
    //      there are no patient fields to validate.
    const laborBody = body.labor;
    const laborPatients =
      laborBody && Array.isArray(laborBody.patients) ? laborBody.patients : null;
    const laborActiveAns =
      laborBody && Array.isArray(laborBody.activeAns) ? laborBody.activeAns : undefined;

    if (laborPatients && laborPatients.length > 0) {
      const laborValidation = validatePayload({
        hospitalCode: hcode,
        patients: laborPatients,
        mode: laborBody?.mode ?? 'incremental',
        ...(laborActiveAns !== undefined ? { activeAns: laborActiveAns } : {}),
      });
      if (!laborValidation.valid || !laborValidation.payload) {
        hadWarning = true;
        await appendSyncStep(hospitalId, runId, {
          name: 'persist_labor',
          status: 'error',
          message: 'Labor payload failed validation; not persisted.',
          detail: laborValidation.error ?? 'unknown validation error',
        });
      } else {
        const patients = laborValidation.payload.patients;
        await appendSyncStep(hospitalId, runId, {
          name: 'persist_labor',
          status: 'running',
          message: `Persisting ${patients.length} active labor rows.`,
          counts: { rows: patients.length },
        });
        try {
          const r = await processWebhookPayload(
            db,
            hospitalId,
            laborValidation.payload,
            sseManager,
          );
          // Forward the maternal-screening counters (present only when the
          // ingest flag is on AND a screening rode along) so they are not
          // silently dropped on this browser-only prod path (review IMPORTANT 1a).
          // result.labor keeps the full PHI-free error strings; the Sync Log
          // `counts` map is numeric-only, so it carries an error COUNT.
          const hasScreening = r.maternalScreenAssessments !== undefined;
          // Diagnostic (2026-08-08): how many active-labour rows HOSxP returned
          // carrying a birth date. `undefined` means this gateway is still
          // running a pre-fix bundle whose query never selected the column —
          // reported as such, because printing 0 would misread a stale browser
          // tab as a ward that records no births. That distinction is the whole
          // point of the counter (the รพ.น้ำพอง investigation).
          const withBirthDate =
            typeof body.labor?.withBirthDate === 'number' ? body.labor.withBirthDate : null;
          const birthDateNote =
            withBirthDate == null
              ? '; birth-date signal unavailable (gateway on an old bundle — reload the page)'
              : `; ${withBirthDate} of ${r.patientsProcessed} carried a birth date`;
          const screenErrorCount = r.maternalScreenIngestErrors?.length ?? 0;
          result.labor = {
            processed: r.patientsProcessed,
            newAdmissions: r.newAdmissions,
            discharges: r.discharges,
            transfers: r.transfers,
            ...(hasScreening
              ? {
                  maternalScreenAssessments: r.maternalScreenAssessments,
                  maternalScreenDuplicates: r.maternalScreenDuplicates,
                  maternalScreenIngestErrors: r.maternalScreenIngestErrors,
                }
              : {}),
          };
          await appendSyncStep(hospitalId, runId, {
            name: 'persist_labor',
            status: screenErrorCount > 0 ? 'warning' : 'success',
            message: `Upserted ${r.patientsProcessed} labor rows (${r.newAdmissions} new, ${r.discharges} discharges, ${r.transfers} transfers)${
              hasScreening
                ? `; maternal screening: ${r.maternalScreenAssessments} saved, ${r.maternalScreenDuplicates ?? 0} duplicate, ${screenErrorCount} error(s)`
                : ''
            }${birthDateNote}.`,
            counts: {
              processed: r.patientsProcessed,
              newAdmissions: r.newAdmissions,
              discharges: r.discharges,
              transfers: r.transfers,
              ...(withBirthDate == null ? {} : { withBirthDate }),
              ...(hasScreening
                ? {
                    maternalScreenAssessments: r.maternalScreenAssessments ?? 0,
                    maternalScreenDuplicates: r.maternalScreenDuplicates ?? 0,
                    maternalScreenErrors: screenErrorCount,
                  }
                : {}),
            },
          });
          if (screenErrorCount > 0) hadWarning = true;
        } catch (e) {
          hadWarning = true;
          await appendSyncStep(hospitalId, runId, {
            name: 'persist_labor',
            status: 'error',
            message: 'Labor persist failed.',
            detail: e instanceof Error ? e.message : String(e),
          });
        }
      }
    } else if (laborActiveAns !== undefined) {
      await appendSyncStep(hospitalId, runId, {
        name: 'persist_labor',
        status: 'running',
        message: `Reconciling active labor set (${laborActiveAns.length} active, 0 to upsert).`,
        counts: { active: laborActiveAns.length },
      });
      try {
        const r = await processWebhookPayload(
          db,
          hospitalId,
          { hospitalCode: hcode, patients: [], activeAns: laborActiveAns },
          sseManager,
        );
        result.labor = {
          processed: r.patientsProcessed,
          newAdmissions: r.newAdmissions,
          discharges: r.discharges,
          transfers: r.transfers,
        };
        await appendSyncStep(hospitalId, runId, {
          name: 'persist_labor',
          status: 'success',
          message: `Closed out ${r.discharges} patient(s) no longer active in HOSxP.`,
          counts: { discharges: r.discharges },
        });
      } catch (e) {
        hadWarning = true;
        await appendSyncStep(hospitalId, runId, {
          name: 'persist_labor',
          status: 'error',
          message: 'Labor reconcile failed.',
          detail: e instanceof Error ? e.message : String(e),
        });
      }
    }

    // ANC. Same validator as /api/webhooks/patient-data — rejects bundles
    // with malformed CIDs / missing pregNo / etc. before processAncWebhook
    // creates phantom maternal_journeys.
    // An empty patients list is legitimate when only activeCids rides along
    // (the name probe dropped everyone) — nothing to persist, still reconcile.
    let ancPersistFailed = false;
    const ancValidation =
      body.anc && Array.isArray(body.anc.patients) && body.anc.patients.length > 0
        ? validateAncPayload({ type: 'anc_data', hospitalCode: hcode, patients: body.anc.patients })
        : null;
    if (ancValidation && (!ancValidation.valid || !ancValidation.payload)) {
      hadWarning = true;
      ancPersistFailed = true;
      await appendSyncStep(hospitalId, runId, {
        name: 'persist_anc',
        status: 'error',
        message: 'ANC payload failed validation; not persisted.',
        detail: ancValidation.error ?? 'unknown validation error',
      });
    }
    if (ancValidation?.valid && ancValidation.payload) {
      const patients = ancValidation.payload.patients;
      await appendSyncStep(hospitalId, runId, {
        name: 'persist_anc',
        status: 'running',
        message: `Persisting ${patients.length} ANC pregnancies.`,
        counts: { pregnancies: patients.length },
      });
      try {
        const r = await processAncWebhook(
          db,
          hospitalId,
          { ...ancValidation.payload, labsTruncated: body.anc?.labsTruncated === true },
          sseManager,
        );
        result.anc = {
          processed: r.patientsProcessed,
          downgradesBlocked: r.downgradesBlocked,
          visitConflicts: r.visitConflicts,
          fieldOverflows: r.fieldOverflows,
          labs: r.labs,
        };
        await appendSyncStep(hospitalId, runId, {
          name: 'persist_anc',
          status: 'success',
          message: `Upserted ${r.patientsProcessed} ANC pregnancies.`,
          counts: {
            processed: r.patientsProcessed,
            downgradesBlocked: r.downgradesBlocked,
            visitConflicts: r.visitConflicts,
            fieldOverflows: r.fieldOverflows,
            labsUpserted: r.labs.upserted,
            labsUnchanged: r.labs.unchanged,
            labsSkipped: r.labs.skipped,
            labsUnclassified: r.labs.unclassified,
          },
        });
        // WHO containment T6 — non-zero means the ingest pipeline silently
        // protected data integrity (blocked a downgrade on missing evidence,
        // skipped a cross-hospital visit conflict, or dropped an over-width
        // sender field). An operator should know without having to dig
        // through the Sync Log.
        if (r.downgradesBlocked > 0 || r.visitConflicts > 0 || r.fieldOverflows > 0) {
          logger.warn('anc_ingest_anomalies', {
            hospitalId,
            downgradesBlocked: r.downgradesBlocked,
            visitConflicts: r.visitConflicts,
            fieldOverflows: r.fieldOverflows,
          });
        }

        // MOPH Prompt HIGH-risk alert enqueue (codex #2 HIGH producer). For
        // each ANC patient the server classifies as HR3 (top tier), enqueue a
        // pending moph_alert_log row — no LINE I/O here; the drain step below
        // sends. Best-effort: a failure never aborts the sync run.
        try {
          const { hospitalName, province, localDate } = await resolveAlertOrigin(
            db,
            hospitalId,
            hcode,
          );
          let enqueued = 0;
          for (const p of patients) {
            // Trust the server-side canon classifier, not the client-declared
            // riskLevel — a client can claim HR3 without the item evidence.
            const classified = classifyAncItems(p.riskItemIds ?? []);
            if (classified.level !== AncRiskLevel.HR3) continue;
            const n = await enqueueHighRiskAlert(db, {
              hospitalId,
              originHcode: hcode,
              hospitalName,
              province,
              caseRef: `ANC-${p.cid}-G${p.pregNo}`,
              localDate,
              patientName: p.name,
              confirmUrl: null,
            });
            enqueued += n;
          }
          if (enqueued > 0) {
            await appendSyncStep(hospitalId, runId, {
              name: 'moph_alerts_enqueue',
              status: 'success',
              message: `Enqueued ${enqueued} HIGH-risk (HR3) MOPH alert(s) for drain.`,
              counts: { enqueued },
            });
          }
        } catch (e) {
          // Alerting is best-effort — never let it break the sync run.
          logger.warn('moph_alert_enqueue_failed', { hospitalId, error: e });
        }
      } catch (e) {
        hadWarning = true;
        ancPersistFailed = true;
        await appendSyncStep(hospitalId, runId, {
          name: 'persist_anc',
          status: 'warning',
          message: 'ANC persist failed (continuing with labor + partograph).',
          detail: e instanceof Error ? e.message : String(e),
        });
      }
    }

    // ANC reconciliation: close pregnancies HOSxP no longer lists (discharged
    // / delivered). Only against a complete active set — the client omits
    // activeCids when its pull was truncated — and never after a failed
    // persist, which may have left listed women un-refreshed.
    if (body.anc?.activeCids !== undefined && !ancPersistFailed) {
      try {
        const r = await reconcileAncActiveCids(
          db,
          hospitalId,
          body.anc.activeCids,
          ancValidation?.payload?.patients.map((p) => p.cid) ?? [],
        );
        if (r.ok) {
          result.ancReconcile = { closed: r.closed };
          await appendSyncStep(hospitalId, runId, {
            name: 'reconcile_anc',
            status: 'success',
            message: `Closed ${r.closed} pregnancies no longer listed as active ANC in HOSxP (${r.listed} listed).`,
            counts: { closed: r.closed, listed: r.listed },
          });
          if (r.closed > 0) {
            logger.info('anc_absent_reconciled', {
              hospitalId,
              closed: r.closed,
              listed: r.listed,
            });
          }
        } else {
          hadWarning = true;
          await appendSyncStep(hospitalId, runId, {
            name: 'reconcile_anc',
            status: 'error',
            message: 'ANC active list was malformed; no pregnancies were closed.',
            detail: r.error,
          });
        }
      } catch (e) {
        hadWarning = true;
        await appendSyncStep(hospitalId, runId, {
          name: 'reconcile_anc',
          status: 'warning',
          message: 'ANC reconciliation failed; pregnancies stay as they were until the next sync.',
          detail: e instanceof Error ? e.message : String(e),
        });
      }
    }

    // Partograph. Same validator the Pascal-driven route uses.
    const partographValidation =
      body.partograph && Array.isArray(body.partograph.observations)
        ? validatePartographPayload({
            type: 'partograph',
            hospitalCode: hcode,
            observations: body.partograph.observations,
          })
        : null;
    if (partographValidation && (!partographValidation.valid || !partographValidation.payload)) {
      hadWarning = true;
      await appendSyncStep(hospitalId, runId, {
        name: 'persist_partograph',
        status: 'error',
        message: 'Partograph payload failed validation; not persisted.',
        detail: partographValidation.error ?? 'unknown validation error',
      });
    }
    if (partographValidation?.valid && partographValidation.payload) {
      const observations = partographValidation.payload.observations;
      await appendSyncStep(hospitalId, runId, {
        name: 'persist_partograph',
        status: 'running',
        message: `Persisting ${observations.length} partograph observations.`,
        counts: { observations: observations.length },
      });
      try {
        const r = await processPartographWebhook(
          db,
          hospitalId,
          partographValidation.payload,
          sseManager,
        );
        result.partograph = {
          accepted: r.observationsAccepted,
          skipped: r.observationsSkipped.length,
        };
        await appendSyncStep(hospitalId, runId, {
          name: 'persist_partograph',
          status: 'success',
          message: `Upserted ${r.observationsAccepted} observations (${r.observationsSkipped.length} skipped).`,
          counts: {
            accepted: r.observationsAccepted,
            skipped: r.observationsSkipped.length,
          },
        });
      } catch (e) {
        hadWarning = true;
        await appendSyncStep(hospitalId, runId, {
          name: 'persist_partograph',
          status: 'warning',
          message: 'Partograph persist failed.',
          detail: e instanceof Error ? e.message : String(e),
        });
      }
    }

    // Maternity assessment forms ([LR] แรกรับ / ระยะคลอด / หลังคลอด) —
    // the server reads the rows from HOSxP itself. The browser's push is only
    // a trigger: a browser that reports a form it does not have cannot put
    // a row into the cache, and the labels come from the site's own form
    // definition rather than from the push.
    //
    // The pull is bounded by the server's own cursor, so it costs three
    // index lookups when there is nothing new. That is why it runs for
    // every hospital that has a HOSxP link and not only when the browser
    // hinted: a hint that never arrives (a broken browser query) would
    // otherwise leave the forms empty for good.
    const hospitalHasHosxp = (
      await db.query<{ id: string }>(
        'SELECT id FROM hospital_bms_config WHERE hospital_id = ? AND tunnel_url IS NOT NULL',
        [hospitalId],
      )
    ).length > 0;
    if (
      hospitalHasHosxp ||
      (body.assessments && typeof body.assessments === 'object')
    ) {
      await appendSyncStep(hospitalId, runId, {
        name: 'persist_assessments',
        status: 'running',
        message: 'Pulling maternity assessment forms from HOSxP.',
      });
      try {
        // Under the shared per-hospital lock: a scheduler reconcile (or a
        // backstop pull) running for this hospital must not race this one —
        // its prune could delete rows this pull just wrote. A busy lock is
        // not an error: the scheduler retries within five minutes.
        const bundle =
          trigger === 'agent' ? readAssessmentBundle(body.assessments?.bundle) : null;
        const r = await runAssessmentPullExclusively(hospitalId, () =>
          pullMaternityAssessmentsFromHosxp(
            db,
            hospitalId,
            bundle
              ? {
                  source: createBundleAssessmentSource(bundle),
                  reconcile: bundle.window !== null,
                  windowStart: bundle.window?.since,
                }
              : { bmsSessionId },
          ),
        );
        if (r === null) {
          await appendSyncStep(hospitalId, runId, {
            name: 'persist_assessments',
            status: 'info',
            message:
              'Skipped — another assessment pull for this hospital is already running; the scheduler catches up within 5 minutes.',
          });
        } else {
          result.assessments = { upserted: r.upserted, skipped: r.skipped, failed: r.failed };
          // A pull that fetched nothing because it could not run is NOT a
          // successful pull of zero rows — say so, or the Sync Log reads as a
          // healthy hospital while its forms sit empty. The same goes for a
          // pull whose labels could not be read: the rows land with their raw
          // HOSxP column names, and the admin has to see that.
          const problems = [r.error, r.metadataError, r.reconcileError].filter(
            (reason): reason is string => !!reason,
          );
          const failed = r.failed > 0 || r.failedForms.length > 0 || problems.length > 0;
          if (failed) hadWarning = true;
          await appendSyncStep(hospitalId, runId, {
            name: 'persist_assessments',
            status: failed ? 'warning' : 'success',
            message: failed
              ? `Assessment sync incomplete: ${r.upserted} stored, ${r.skipped} skipped, ${r.failed} refused by the database.`
              : `Upserted ${r.upserted} assessment forms (${r.skipped} skipped, ${r.failed} refused by the database).`,
            detail: problems.length > 0 ? problems.join(' · ') : undefined,
            counts: { upserted: r.upserted, skipped: r.skipped, failed: r.failed },
          });
        }
      } catch (e) {
        hadWarning = true;
        await appendSyncStep(hospitalId, runId, {
          name: 'persist_assessments',
          status: 'warning',
          message: 'Assessment sync failed.',
          detail: e instanceof Error ? e.message : String(e),
        });
      }
    }

    // Newborn outcomes — raw labour-infant + ipt_pregnancy rows since the
    // cutoff this route's GET handed out. Both processors are idempotent
    // ((journey_id, infant_number) upsert key), so overlap is safe.
    if (body.newborns && typeof body.newborns === 'object') {
      const infantsCount = Array.isArray(body.newborns.infants) ? body.newborns.infants.length : 0;
      const pregCount = Array.isArray(body.newborns.pregnancies)
        ? body.newborns.pregnancies.length
        : 0;
      await appendSyncStep(hospitalId, runId, {
        name: 'persist_newborns',
        status: 'running',
        message: `Persisting newborn outcomes (${infantsCount} infant rows, ${pregCount} delivery summaries).`,
        counts: { infants: infantsCount, pregnancies: pregCount },
      });
      try {
        const r = await processBrowserNewborns(db, hospitalId, body.newborns);
        const upserted = r.infants.upserted + r.fallback.upserted;
        const journeys = r.infants.journeys + r.fallback.journeys;
        const failedAns = r.infants.failedAns + r.fallback.failedAns;
        result.newborns = { upserted, journeys, failedAns };
        // Same event name the polling path used — dashboards/log greps keep working.
        logger.info('newborn_sync_cycle', {
          hospitalId,
          source: trigger,
          rows: r.infants.rowsRead,
          upserted: r.infants.upserted,
          journeys: r.infants.journeys,
          skippedNoJourney: r.infants.skippedNoJourney,
          createdJourneys: r.infants.createdJourneys + r.fallback.createdJourneys,
          failedAns,
          infantsPassError: r.infantsError ?? null,
          fallbackRows: r.fallback.rowsRead,
          fallbackUpserted: r.fallback.upserted,
          fallbackJourneys: r.fallback.journeys,
          fallbackSkippedHasDetail: r.fallback.skippedHasDetail,
        });
        // Degraded-but-continuing outcomes must be visible in the Sync Log
        // (frozen-cutoff incident: silent failure hid a year of data loss).
        const degraded = failedAns > 0 || r.infantsError !== undefined;
        if (degraded) hadWarning = true;
        await appendSyncStep(hospitalId, runId, {
          name: 'persist_newborns',
          status: degraded ? 'warning' : 'success',
          message: `Upserted ${upserted} newborns across ${journeys} journeys (${r.infants.skippedNoJourney + r.fallback.skippedNoJourney} ANs without a journey${
            failedAns > 0 ? `; ${failedAns} AN(s) failed and were isolated` : ''
          }${r.infantsError ? `; infants pass failed: ${r.infantsError}` : ''}).`,
          counts: { upserted, journeys, failedAns },
        });
      } catch (e) {
        hadWarning = true;
        const msg = e instanceof Error ? e.message : String(e);
        // Mirror persist_anc: the warning must be diagnosable from the Sync
        // Log alone — error text (PHI-free primary message) + payload counts,
        // not a bare 'failed'.
        await appendSyncStep(hospitalId, runId, {
          name: 'persist_newborns',
          status: 'warning',
          message: `Newborn persist failed (continuing): ${msg.slice(0, 120)} — payload had ${infantsCount} infant rows, ${pregCount} delivery summaries.`,
          counts: { infants: infantsCount, pregnancies: pregCount },
          detail: msg,
        });
      }
    }

    // Referral gateway sync — referouts (origin side) + referins (destination
    // side). Best-effort: a referral failure never blocks the main push. Runs
    // BEFORE autoArriveReferrals below so rows ingested this cycle are visible
    // to the same cycle's reconciliation.
    if (body.referrals && typeof body.referrals === 'object') {
      const referouts = Array.isArray(body.referrals.referouts) ? body.referrals.referouts : [];
      const referins = Array.isArray(body.referrals.referins) ? body.referrals.referins : [];
      const visitEvidences = Array.isArray(body.referrals.visitEvidences)
        ? body.referrals.visitEvidences
        : [];
      try {
        const referoutResult = await processBrowserReferouts(db, hospitalId, referouts);
        const referinResult = await processBrowserReferins(db, hospitalId, referins);
        const visitResult = await processBrowserVisitEvidences(db, hospitalId, visitEvidences);
        result.referrals = {
          referouts: referoutResult,
          referins: referinResult,
          visitEvidences: visitResult,
        };
        const arrivedTotal = referinResult.arrived + visitResult.arrived;
        if (referoutResult.created + referoutResult.upserted > 0 || arrivedTotal > 0) {
          await appendSyncStep(hospitalId, runId, {
            name: 'persist_referrals',
            status: 'success',
            message: `Referrals: ${referoutResult.created} new, ${referoutResult.upserted} refreshed, ${arrivedTotal} arrived (${visitResult.arrived} via visit evidence).`,
            counts: {
              referoutsRead: referoutResult.rowsRead,
              created: referoutResult.created,
              upserted: referoutResult.upserted,
              skippedNoJourney: referoutResult.skippedNoJourney,
              referinsRead: referinResult.rowsRead,
              visitEvidencesRead: visitResult.rowsRead,
              arrived: arrivedTotal,
            },
          });
        }
      } catch (e) {
        hadWarning = true;
        const msg = e instanceof Error ? e.message : String(e);
        await appendSyncStep(hospitalId, runId, {
          name: 'persist_referrals',
          status: 'warning',
          message: `Referral persist failed (continuing): ${msg.slice(0, 120)} — payload had ${referouts.length} referout rows, ${referins.length} referin rows, ${visitEvidences.length} visit evidences.`,
          counts: {
            referouts: referouts.length,
            referins: referins.length,
            visitEvidences: visitEvidences.length,
          },
          detail: msg,
        });
      }
    }

    // Overdue-referral alerts. Nothing *happens* when a referral merely gets
    // old, so the event has to be evaluated on the tick.
    //
    // Deliberately OUTSIDE the `body.referrals` block: browser-poll only
    // attaches a referrals section when this hospital's own HOSxP pull returned
    // referral rows (lib/browser-poll.ts), so a hospital that is purely the
    // DESTINATION of an overdue referral would never run the scan — and the
    // destination is exactly the party that has not acted on it. Runs after the
    // processors above so rows ingested this cycle are already visible.
    try {
      const overdueAlerts = await enqueueOverdueReferralAlerts(db, hospitalId);
      if (overdueAlerts > 0) {
        await appendSyncStep(hospitalId, runId, {
          name: 'referral_overdue_alerts',
          status: 'success',
          message: `Queued ${overdueAlerts} overdue-referral alert(s).`,
          counts: { queued: overdueAlerts },
        });
      }
    } catch (e) {
      logger.warn('referral_overdue_alerts_failed', { hospitalId, error: e });
    }

    // Referral auto-arrive reconciliation — previously lived only in the
    // disabled polling cycle, so it never ran in production. Cheap query;
    // never blocks the push.
    try {
      const arrived = await autoArriveReferrals(db);
      if (arrived > 0) {
        logger.info('auto_arrive_referrals', { hospitalId, arrived, source: 'browser' });
        await appendSyncStep(hospitalId, runId, {
          name: 'auto_arrive_referrals',
          status: 'success',
          message: `Auto-arrived ${arrived} referral(s) with journey evidence at the destination.`,
          counts: { arrived },
        });
      }
    } catch (e) {
      logger.warn('auto_arrive_referrals_failed', { hospitalId, error: e });
    }

    // Mark hospital ONLINE — browser/agent successfully reached HOSxP and pushed
    // a bundle, so we know the upstream is reachable from somewhere.
    const syncedAt = new Date().toISOString();
    await db.execute(
      "UPDATE hospitals SET connection_status = 'ONLINE', last_sync_at = ? WHERE id = ?",
      [syncedAt, hospitalId],
    );
    sseManager.broadcast('connection-status', {
      hcode,
      status: ConnectionStatus.ONLINE,
      lastSyncAt: syncedAt,
    });

    // MOPH Prompt alert drain (codex #1 hybrid) — the ONLY LINE I/O site, run
    // as a bounded final step on this live browser-push path. Sends pending
    // alert rows for this hospital within a hard budget. Best-effort: failures
    // are logged and the sync run still succeeds (pending rows retry next push).
    try {
      await appendSyncStep(hospitalId, runId, {
        name: 'moph_alerts_drain',
        status: 'running',
        message: 'Draining pending MOPH alerts (bounded).',
      });
      const summary = await drainMophAlerts(db, hospitalId);
      await appendSyncStep(hospitalId, runId, {
        name: 'moph_alerts_drain',
        status: 'success',
        message: `Drained MOPH alerts: ${summary.sent} sent, ${summary.retryable} deferred, ${summary.failed} failed, ${summary.skipped} skipped.`,
        counts: {
          sent: summary.sent,
          retryable: summary.retryable,
          failed: summary.failed,
          skipped: summary.skipped,
        },
      });
    } catch (e) {
      // Drain failure must never abort the sync run — pending rows retry next push.
      logger.warn('moph_alert_drain_step_failed', { hospitalId, error: e });
      await appendSyncStep(hospitalId, runId, {
        name: 'moph_alerts_drain',
        status: 'warning',
        message: 'MOPH alert drain step errored (pending alerts will retry next sync).',
        detail: e instanceof Error ? e.message : String(e),
      });
    }

    const outcome: SyncRunOutcome = hadWarning ? 'partial' : 'success';
    void finalizeSyncRun(
      hospitalId,
      runId,
      outcome,
      hadWarning ? 'Sync เสร็จแต่บางขั้นตอนเตือน' : 'Sync เสร็จสมบูรณ์',
      null,
    );

    return NextResponse.json({
      success: true,
      hcode,
      durationMs: Date.now() - startTs,
      ...result,
    });
  } catch (error) {
    logger.error('sync_push_failed', { hcode, hospitalId, source: trigger, error });
    if (hospitalId && runId) {
      void finalizeSyncRun(
        hospitalId,
        runId,
        'failed',
        'Push failed',
        error instanceof Error ? error.message : String(error),
      );
    }
    return NextResponse.json({ error: 'internal_error' }, { status: 500 });
  }
}

// GET — sync bootstrap for the browser client: the self-healing newborn
// cutoff (MAX(born_at) − 2d, or a 365-day backfill window when the hospital
// has no cached newborns yet). The client inlines it into the two delivery
// queries it runs against the local gateway.
export async function handlePushBootstrap(actor: PushActor): Promise<Response> {
  try {
    const db = await getDatabase();
    const hcode = actor.hcode;
    const newbornCutoff = await newbornSyncCutoffDate(db, actor.hospitalId);
    // Does the server still need this hospital's marketplace token? The
    // client sends it ONCE, only when it is missing — a credential does not
    // need to travel on every push.
    let hasMarketplaceToken = false;
    try {
      const tokenRows = await db.query<{ marketplace_token: string | null }>(
        'SELECT marketplace_token FROM hospital_bms_config WHERE hospital_id = ?',
        [actor.hospitalId],
      );
      hasMarketplaceToken = decryptSafe(tokenRows[0]?.marketplace_token).length > 0;
    } catch {
      hasMarketplaceToken = false;
    }
    // Maternity assessment forms — the pull position of each form. The client
    // asks HOSxP for everything ABOVE these keys, so a form that holds
    // hundreds of rows on one day still advances. Its own try/catch: a
    // cursor read must never take the newborn cutoff down with it.
    let assessmentCursors: Record<string, string> = {};
    try {
      assessmentCursors = await readAssessmentCursors(db, actor.hospitalId);
    } catch (e) {
      logger.warn('assessment_cursor_read_failed', { hcode, error: String(e) });
    }
    // ovst arrival-probe CIDs are a care-communication disclosure to the
    // legitimate destination only: readwrite session of that same hospital.
    // (GET is also used by readonly viewers for the cutoff — never hand them
    // patient identifiers.)
    let referralArrivalProbe: Awaited<ReturnType<typeof getReferralArrivalProbe>> = [];
    if (actor.accessMode !== 'readonly') {
      try {
        referralArrivalProbe = await getReferralArrivalProbe(db, actor.hospitalId);
      } catch (e) {
        logger.warn('referral_arrival_probe_failed', { hcode, error: String(e) });
      }
    }
    return NextResponse.json({
      newbornCutoff,
      assessmentCursors,
      referralArrivalProbe,
      hosxp: { hasMarketplaceToken },
    });
  } catch (error) {
    logger.error('browser_push_bootstrap_failed', { error });
    return NextResponse.json({ error: 'internal_error' }, { status: 500 });
  }
}
