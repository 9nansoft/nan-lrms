// Province-wide sync status table — one row per active hospital. Reads
// /api/admin/sync-overview which aggregates the latest poll-cycle run
// for every hospital from Redis (progress-store.ts).
//
// Each row shows: outcome badge, trigger source, started/duration,
// authenticity status, and the latest error message (if any). Click a
// row to jump into the per-hospital edit dialog's Sync Log tab for the
// full step trail.
'use client';

import useSWR from 'swr';
import { useMemo, useState } from 'react';
import { AlertTriangle, RefreshCw } from 'lucide-react';
import {
  HospitalEditDialog,
  type AdminHospital,
} from '@/components/admin/HospitalEditDialog';
import { Button } from '@/components/ui/button';
import { SectionCard } from '@/components/shared/SectionCard';
import { DataTable } from '@/components/shared/DataTable';
import { LoadingState } from '@/components/shared/LoadingState';
import { EmptyState } from '@/components/shared/EmptyState';
import { ErrorState } from '@/components/shared/ErrorState';
import { StatusPill } from '@/components/admin/admin-ui';
import {
  SYNC_OUTCOME_META,
  SYNC_OVERVIEW_POLL_MS,
  formatSyncDuration,
  syncTriggerLabel,
  type SyncOverviewOutcome,
  type SyncRunOutcome,
} from '@/config/sync-run-status';
import { cn, formatRelativeTime } from '@/lib/utils';
import type { AgentMode } from '@/services/sync/agent-heartbeat';

interface SyncStep {
  name: string;
  status: 'running' | 'success' | 'warning' | 'error' | 'info';
  message: string;
  detail?: string;
  counts?: Record<string, number>;
  at: string;
}

interface SyncRun {
  runId: string;
  hospitalId: string;
  hcode: string;
  trigger: 'scheduled' | 'immediate' | 'onboarding' | 'browser' | 'agent';
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  outcome: SyncRunOutcome;
  finalMessage: string | null;
  errorMessage: string | null;
  steps: SyncStep[];
}

interface OverviewAgentHeartbeat {
  at: string;
  version: string;
  mode: AgentMode;
  pushed: boolean;
  detail?: string;
  fresh?: boolean;
}

interface OverviewEntry {
  hcode: string;
  name: string;
  level: string;
  isActive: boolean;
  connectionStatus: string;
  lastSyncAt: string | null;
  authenticity: {
    status: string | null;
    reason: string | null;
    checkedAt: string | null;
    isFailure: boolean;
  };
  dataPurgedAt: string | null;
  hasBmsConfig: boolean;
  latestRun: SyncRun | null;
  agentHeartbeat?: OverviewAgentHeartbeat | null;
}

interface OverviewResponse {
  hospitals: OverviewEntry[];
  total: number;
  updatedAt: string;
}

type FilterKey = 'all' | 'failing' | 'never' | 'ok';

function effectiveOutcome(entry: OverviewEntry): SyncOverviewOutcome {
  if (!entry.hasBmsConfig && !entry.agentHeartbeat) return 'never';
  if (entry.authenticity.isFailure) return 'failed';
  if (entry.latestRun) return entry.latestRun.outcome;
  if (entry.agentHeartbeat) {
    if (entry.agentHeartbeat.detail) return 'failed';
    if (entry.agentHeartbeat.fresh) return 'success';
  }
  return 'never';
}

export function SyncOverviewTab() {
  const { data, isLoading, error, mutate } = useSWR<OverviewResponse>(
    '/api/admin/sync-overview',
    { refreshInterval: SYNC_OVERVIEW_POLL_MS },
  );
  const [filter, setFilter] = useState<FilterKey>('all');
  const [openHcode, setOpenHcode] = useState<string | null>(null);
  // The drill-down edits the REAL registry record. The overview rows are a
  // lite projection (no province/coords/service type), so passing them to the
  // dialog would make "save General" overwrite real registry data with nulls.
  const {
    data: registry,
    isLoading: registryLoading,
    error: registryError,
    mutate: mutateRegistry,
  } = useSWR<{ hospitals: AdminHospital[] }>('/api/admin/hospitals');

  const counts = useMemo(() => {
    const c = { all: 0, failing: 0, never: 0, ok: 0 };
    for (const h of data?.hospitals ?? []) {
      c.all += 1;
      const o = effectiveOutcome(h);
      if (o === 'failed') c.failing += 1;
      else if (o === 'never') c.never += 1;
      else c.ok += 1;
    }
    return c;
  }, [data]);

  const visible = useMemo(() => {
    const all = data?.hospitals ?? [];
    if (filter === 'all') return all;
    return all.filter((h) => {
      const o = effectiveOutcome(h);
      if (filter === 'failing') return o === 'failed';
      if (filter === 'never') return o === 'never';
      if (filter === 'ok') return o === 'success' || o === 'partial' || o === 'running';
      return true;
    });
  }, [data, filter]);

  const openHospital = registry?.hospitals.find((h) => h.hcode === openHcode) ?? null;
  const registryUnavailable = openHcode !== null && !openHospital && !registryLoading;

  return (
    <section className="space-y-4">
      <SectionCard
        title="สถานะการซิงค์รายโรงพยาบาล"
        description={`ผลการซิงค์รอบล่าสุดของทุกโรงพยาบาล · กดแถวเพื่อเปิดบันทึกการซิงค์`}
        actions={
          <>
            <span className="text-caption text-ink-muted">รีเฟรชอัตโนมัติทุก {SYNC_OVERVIEW_POLL_MS / 1000} วินาที</span>
            <Button variant="outline" size="sm" onClick={() => mutate()} className="h-9 gap-1 text-label text-brand">
              <RefreshCw aria-hidden="true" className="h-3.5 w-3.5" /> รีเฟรช
            </Button>
          </>
        }
      >
        <div role="group" aria-label="กรองตามผลการซิงค์" className="mb-3 flex flex-wrap gap-2">
          {([
            { k: 'all' as const, label: 'ทั้งหมด', n: counts.all },
            { k: 'failing' as const, label: 'มีปัญหา', n: counts.failing },
            { k: 'never' as const, label: 'ยังไม่ซิงค์', n: counts.never },
            { k: 'ok' as const, label: 'ปกติ', n: counts.ok },
          ]).map((f) => (
            <button
              key={f.k}
              type="button"
              aria-pressed={filter === f.k}
              onClick={() => setFilter(f.k)}
              className={cn(
                'inline-flex min-h-9 items-center gap-1.5 rounded-full border px-3 text-label',
                filter === f.k ? 'border-brand bg-brand-soft font-semibold text-brand' : 'border-border bg-surface-card text-ink-muted hover:bg-surface-muted',
              )}
            >
              {f.label} <span className="tabular-nums">{f.n}</span>
            </button>
          ))}
        </div>
        {error && (
          <ErrorState
            variant="banner"
            className="mb-3 rounded-xl border"
            message="โหลดสถานะการซิงค์ไม่สำเร็จ"
            remedy="ระบบจะลองใหม่อัตโนมัติ หรือกด ลองใหม่ หากยังไม่ได้ ตรวจสอบ Redis ของเซิร์ฟเวอร์"
            onRetry={() => void mutate()}
          />
        )}
        <DataTable
          caption="สถานะการซิงค์รายโรงพยาบาล"
          loading={isLoading && !data}
          rows={visible}
          rowKey={(h) => h.hcode}
          onRowClick={(h) => setOpenHcode(h.hcode)}
          rowLabel={(h) => `เปิดบันทึกการซิงค์ของ ${h.name}`}
          empty={<EmptyState illustration="generic" title="ไม่มีโรงพยาบาลในตัวกรองนี้" description="เลือกตัวกรองอื่น หรือกด ทั้งหมด" className="shadow-none" />}
          columns={[
            { key: 'outcome', header: 'ผล', cell: (h) => { const m = SYNC_OUTCOME_META[effectiveOutcome(h)]; return <StatusPill tone={m.tone}>{m.labelTh}</StatusPill>; } },
            {
              key: 'hospital',
              header: 'โรงพยาบาล',
              cell: (h) => (
                <div>
                  <div className="text-body font-medium text-ink">{h.name}</div>
                  <div className="font-mono text-caption text-ink-muted">{h.hcode} · {h.level}</div>
                </div>
              ),
            },
            {
              key: 'trigger',
              header: 'เริ่มโดย',
              cell: (h) => {
                const trigger = h.latestRun?.trigger ?? (h.agentHeartbeat ? 'agent' : null);
                const hb = h.agentHeartbeat;
                return (
                  <div>
                    <span className="text-label text-ink-muted">{syncTriggerLabel(trigger)}</span>
                    {hb && (
                      <div
                        className={cn(
                          'text-caption',
                          hb.detail
                            ? 'text-warn-text'
                            : hb.fresh
                              ? 'text-ok-text'
                              : 'text-ink-muted',
                        )}
                      >
                        {hb.fresh
                          ? `agent v${hb.version} · ${hb.mode}`
                          : `agent เงียบ ${formatRelativeTime(hb.at)}`}
                      </div>
                    )}
                  </div>
                );
              },
            },
            {
              key: 'started',
              header: 'เริ่มเมื่อ',
              cell: (h) => {
                const startedAt = h.latestRun?.startedAt ?? h.agentHeartbeat?.at ?? null;
                return (
                  <span className="text-label text-ink-muted" title={startedAt ? new Date(startedAt).toLocaleString('th-TH') : ''}>
                    {formatRelativeTime(startedAt)}
                  </span>
                );
              },
            },
            { key: 'duration', header: 'ใช้เวลา', numeric: true, cell: (h) => formatSyncDuration(h.latestRun?.durationMs ?? null) },
            {
              key: 'summary',
              header: 'สรุป · ข้อผิดพลาด',
              cell: (h) => {
                const run = h.latestRun;
                const hb = h.agentHeartbeat;
                const outcome = effectiveOutcome(h);
                const heartbeatText = hb
                  ? hb.detail
                    ? `Agent: ${hb.detail}`
                    : `Agent ออนไลน์ (${hb.mode})`
                  : null;
                const text = h.authenticity.isFailure
                  ? `${h.authenticity.status}${h.authenticity.reason ? ` — ${h.authenticity.reason}` : ''}`
                  : run?.errorMessage ?? run?.finalMessage ?? run?.steps[run.steps.length - 1]?.message ?? heartbeatText ?? '—';
                return (
                  <span
                    title={text}
                    className={cn('line-clamp-2 text-label', outcome === 'failed' ? 'text-danger-text' : outcome === 'partial' ? 'text-warn-text' : 'text-ink-muted')}
                  >
                    {outcome === 'failed' && <AlertTriangle aria-hidden="true" className="mr-1 inline h-3.5 w-3.5" />}
                    {text}
                  </span>
                );
              },
            },
          ]}
        />
      </SectionCard>

      {openHcode && registryLoading ? <LoadingState message="กำลังโหลดข้อมูลโรงพยาบาลเพื่อเปิดแก้ไข..." /> : null}
      {registryUnavailable ? (
        <ErrorState
          variant="banner"
          className="rounded-xl border"
          message={
            registryError
              ? 'โหลดข้อมูลโรงพยาบาลเพื่อแก้ไขไม่สำเร็จ'
              : 'ไม่พบโรงพยาบาลนี้ในทะเบียน — โหลดข้อมูลโรงพยาบาลเพื่อแก้ไขไม่สำเร็จ'
          }
          remedy="กด ลองใหม่ หากยังไม่ได้ให้รีเฟรชหน้านี้ ระบบจะไม่เปิดหน้าแก้ไขจนกว่าจะได้ข้อมูลจริง เพื่อไม่ให้เขียนทับทะเบียนโรงพยาบาล"
          onRetry={() => void mutateRegistry()}
        />
      ) : null}

      {/* Reuse the standard hospital edit dialog (same Sync Log tab admins
          already know) — fed the full registry record, never the lite row. */}
      <HospitalEditDialog
        hospital={openHospital}
        onClose={() => setOpenHcode(null)}
        onSaved={async () => {
          await Promise.all([mutate(), mutateRegistry()]);
        }}
        initialSection="sync-log"
      />
    </section>
  );
}
