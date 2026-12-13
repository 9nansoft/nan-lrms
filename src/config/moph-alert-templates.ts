// MOPH Prompt LINE Flex alert templates.
//
// Builds the LINE Flex "bubble" JSON sent via the MOPH Prompt API. Two scopes
// (codex #6c — PDPA payload leakage):
//   - hospital_staff: MAY include a limited patient name/reference.
//   - province_center: MUST NOT include patient name/cid — only severity,
//     origin hospital, case ref, and confirm URL. The center is a broad
//     distribution list; minimum-necessary data only.
//
// LINE Flex requires CONCRETE hex colors (CSS vars like `var(--risk-high)` are
// meaningless to LINE's renderer), so this module defines its own severity
// palette. This is a distinct rendering target from the web CSS-var palettes in
// risk-levels.ts / maternal-screen-display.ts — not duplication.
//
// The server wraps a bare bubble with `title` as altText (per the API spec), so
// these builders return a bare bubble, not a full {type:'flex',altText,...}
// envelope. `alertTitle` produces the Thai alt-text/title string.

export type AlertSeverity = 'high' | 'emergency' | 'notify';
export type AlertRecipientScope =
  | 'hospital_staff'
  | 'hospital_it'
  | 'province_center'
  // Self-subscribed users (notification_preferences row NOT on any admin list).
  // PDPA-safe like province_center: no patient name persisted/rendered —
  // enqueue's isStaff check is strict `=== 'hospital_staff'`.
  | 'self_subscribed';

export interface BuildAlertFlexInput {
  severity: AlertSeverity;
  recipientScope: AlertRecipientScope;
  /** Origin hospital name (resolved by the API from the session). */
  hospitalName: string;
  /** Case/journey reference. PATIENT-IDENTIFYING: ANC builds it as
   *  `ANC-<13-digit CID>-G<n>`, so it is rendered only at 'full' detail. */
  caseRef: string;
  /** How much this recipient may see. 'aggregate' strips every patient
   *  identifier — the case reference and the patient name — leaving severity and
   *  origin hospital. Defaults to 'full' so existing callers are unchanged. */
  detailLevel?: 'full' | 'aggregate';
  /** Patient name — ONLY rendered for hospital_staff scope. Ignored for center. */
  patientName?: string | null;
  /** Optional maternal-triage acuity Thai label (e.g. 'ฉุกเฉิน'); falls back to severity label. */
  acuityLabel?: string | null;
  /** Optional action-button URL in the Flex footer (hospital scope only). */
  confirmUrl?: string | null;
}

// LINE Flex severity palette (concrete hex).
const SEVERITY_COLOR: Record<AlertSeverity, string> = {
  high: '#ef4444',
  emergency: '#ef4444',
  // Consult-chat notices — deliberately not a risk color: nothing is wrong,
  // someone is talking.
  notify: '#2563eb',
};

const SEVERITY_LABEL_TH: Record<AlertSeverity, string> = {
  high: 'เสี่ยงสูง',
  emergency: 'ฉุกเฉิน',
  notify: 'คำปรึกษา',
};

const SCOPE_LABEL_TH: Record<AlertRecipientScope, string> = {
  hospital_staff: 'ผู้รับผิดชอบ รพ.',
  hospital_it: 'ผู้ดูแล IT โรงพยาบาล',
  province_center: 'ศูนย์กลางจังหวัด',
  self_subscribed: 'ผู้ลงทะเบียนด้วยตนเอง',
};

/** Thai title/alt-text for the alert. */
export function alertTitle(input: { severity: AlertSeverity; hospitalName: string }): string {
  const tag = SEVERITY_LABEL_TH[input.severity];
  return `แจ้งเตือนกรณี${tag} — ${input.hospitalName}`;
}

function textBlock(
  text: string,
  opts: { weight?: 'bold' | 'regular'; size?: string; color?: string } = {},
): Record<string, unknown> {
  return {
    type: 'text',
    text,
    weight: opts.weight ?? 'regular',
    size: opts.size ?? 'md',
    color: opts.color,
    wrap: true,
  };
}

function footerButton(confirmUrl: string): Record<string, unknown> {
  return {
    type: 'box',
    layout: 'vertical',
    contents: [
      {
        type: 'button',
        style: 'primary',
        color: '#ef4444',
        action: { type: 'uri', label: 'เปิดดูกรณี', uri: confirmUrl },
      },
    ],
  };
}

/**
 * Build a bare LINE Flex bubble for an alert. Patient name is rendered ONLY
 * when recipientScope === 'hospital_staff'; province_center never sees it.
 */
export function buildAlertFlex(input: BuildAlertFlexInput): Record<string, unknown> {
  const sevLabel = input.acuityLabel?.trim() || SEVERITY_LABEL_TH[input.severity];
  const scopeLabel = SCOPE_LABEL_TH[input.recipientScope];
  const headerTitle = `แจ้งเตือน${sevLabel}`;

  // Default 'full' keeps every existing caller rendering exactly as before.
  const isAggregate = input.detailLevel === 'aggregate';

  const bodyContents: Record<string, unknown>[] = [
    textBlock(headerTitle, { weight: 'bold', size: 'xl', color: SEVERITY_COLOR[input.severity] }),
    textBlock(`โรงพยาบาลต้นทาง: ${input.hospitalName}`, { weight: 'bold' }),
  ];

  // PDPA: the case reference is patient-identifying (ANC builds it as
  // `ANC-<cid>-G<n>`), so an aggregate recipient — someone watching a hospital
  // that is not their own — gets the alert without it. Suppressing it here, in
  // the template layer, is what lets the subscription surface widen safely.
  if (!isAggregate) {
    bodyContents.push(textBlock(`กรณี: ${input.caseRef}`));
  }
  bodyContents.push(textBlock(`แจ้งถึง: ${scopeLabel}`));
  if (isAggregate) {
    bodyContents.push(textBlock('ดูรายละเอียดผู้ป่วยได้ที่โรงพยาบาลต้นทาง', { size: 'sm' }));
  }

  // PDPA: patient name only for hospital-staff scope, and never at aggregate
  // detail even if a caller passes one.
  if (!isAggregate && input.recipientScope === 'hospital_staff' && input.patientName) {
    bodyContents.push(textBlock(`ผู้ป่วย: ${input.patientName}`));
  }

  // The action button deep-links to the case, so it is withheld at aggregate
  // detail too — today confirmUrl is null at both producers, but that is a
  // caller's choice, not a guarantee this builder should rely on.
  const footer: Record<string, unknown> | undefined =
    input.confirmUrl && !isAggregate ? footerButton(input.confirmUrl) : undefined;

  const bubble: Record<string, unknown> = {
    type: 'bubble',
    body: {
      type: 'box',
      layout: 'vertical',
      contents: bodyContents,
    },
  };
  if (footer) bubble.footer = footer;
  return bubble;
}

// ---------------------------------------------------------------------------
// Free Form API v3.1 app-inbox rendering (docs/API MOPH Alert Free Form
// version 3.1.postman_collection.json). The v3.1 free-form endpoint's optional
// message_title / message_html / message_text fields feed the หมอพร้อม app
// inbox, so buildAlertMessage renders the SAME scope-aware content as
// buildAlertFlex in the API's simple HTML style (<div><strong>…</strong></div>
// — the only markup its samples show). The LINE side itself is the raw
// buildAlertFlex bubble wrapped as {type:'flex'} at the send site. Values are
// HTML-escaped: patient names are user-controlled text, not trusted markup.
// ---------------------------------------------------------------------------

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export interface AlertMessage {
  /** HTML body for the template API's message_html field. */
  html: string;
  /** Plain-text body for message_text (same lines, no markup). */
  text: string;
}

/**
 * Build the message_html/message_text pair for one alert recipient. The PDPA
 * rules are IDENTICAL to buildAlertMessage's Flex sibling: aggregate detail
 * strips the case reference (it embeds the patient CID) and the patient name;
 * the patient name renders ONLY for hospital_staff scope; the confirm-URL
 * anchor is withheld at aggregate detail.
 */
export function buildAlertMessage(input: BuildAlertFlexInput): AlertMessage {
  const sevLabel = input.acuityLabel?.trim() || SEVERITY_LABEL_TH[input.severity];
  const scopeLabel = SCOPE_LABEL_TH[input.recipientScope];
  const isAggregate = input.detailLevel === 'aggregate';

  const lines: { text: string; strong?: boolean }[] = [
    { text: `แจ้งเตือน${sevLabel}`, strong: true },
    { text: `โรงพยาบาลต้นทาง: ${input.hospitalName}`, strong: true },
  ];
  if (!isAggregate) lines.push({ text: `กรณี: ${input.caseRef}` });
  lines.push({ text: `แจ้งถึง: ${scopeLabel}` });
  if (isAggregate) {
    lines.push({ text: 'ดูรายละเอียดผู้ป่วยได้ที่โรงพยาบาลต้นทาง' });
  }
  if (!isAggregate && input.recipientScope === 'hospital_staff' && input.patientName) {
    lines.push({ text: `ผู้ป่วย: ${input.patientName}` });
  }

  const htmlLines = lines.map(({ text, strong }) => {
    const inner = escapeHtml(text);
    return `<div>${strong ? `<strong>${inner}</strong>` : inner}</div>`;
  });

  // Same rule as the Flex footer: the action button deep-links to the case, so
  // it is withheld at aggregate detail.
  if (input.confirmUrl && !isAggregate) {
    htmlLines.push(`<div><a href="${escapeHtml(input.confirmUrl)}">เปิดดูกรณี</a></div>`);
  }

  return {
    html: htmlLines.join(''),
    text: lines.map(({ text }) => text).join('\n'),
  };
}

// ---------------------------------------------------------------------------
// Operational sync-offline / sync-recovered / storm-outage templates (IT ops).
// Strictly PHI-free: contains ONLY hospital identity, sync timestamps, and
// infrastructure diagnostics — never any patient identifiers.
// ---------------------------------------------------------------------------

export interface BuildSyncOfflineAlertInput {
  kind: 'offline' | 'recovered';
  hospitalName: string;
  hcode: string;
  /** Formatted Thai timestamp of the hospital's last successful sync. */
  lastSyncLabel: string;
  /** Human-readable offline duration in Thai (e.g. "6 ชม. 15 นาที"). */
  offlineDurationLabel?: string | null;
  /** PHI-free infrastructure diagnostic (e.g. agent heartbeat error or checklist hint). */
  diagnostic?: string | null;
  /** True when this is a periodic reminder rather than the first alert of the outage. */
  isReminder?: boolean;
}

export interface BuildStormOutageAlertInput {
  offlineCount: number;
  totalEligible: number;
  thresholdHours: number;
  /** Up to a few sample hospital labels ("รพ.ปัว (10675)") for quick triage. */
  sampleHospitals: string[];
  checkedAtLabel: string;
}

const OPS_COLOR = {
  offline: '#dc2626',
  recovered: '#16a34a',
  storm: '#d97706',
  muted: '#6b7280',
} as const;

/** Thai title/alt-text for a hospital sync-offline or recovery LINE alert. */
export function syncOfflineTitle(input: Pick<BuildSyncOfflineAlertInput, 'kind' | 'hospitalName' | 'hcode' | 'isReminder'>): string {
  if (input.kind === 'recovered') {
    return `การซิงค์กลับมาปกติแล้ว — ${input.hospitalName} (${input.hcode})`;
  }
  const prefix = input.isReminder ? 'แจ้งเตือนซ้ำ: ขาดการซิงค์ข้อมูล' : 'แจ้งเตือน: ขาดการซิงค์ข้อมูล';
  return `${prefix} — ${input.hospitalName} (${input.hcode})`;
}

/** Build a bare LINE Flex bubble for a hospital IT sync-offline or recovery alert (PHI-free). */
export function buildSyncOfflineFlex(input: BuildSyncOfflineAlertInput): Record<string, unknown> {
  const isRecovered = input.kind === 'recovered';
  const headerText = isRecovered
    ? 'การซิงค์ข้อมูลกลับมาปกติแล้ว'
    : input.isReminder
      ? 'แจ้งเตือนซ้ำ: ขาดการซิงค์ข้อมูล'
      : 'แจ้งเตือน: ขาดการซิงค์ข้อมูล';
  const headerColor = isRecovered ? OPS_COLOR.recovered : OPS_COLOR.offline;

  const bodyContents: Record<string, unknown>[] = [
    textBlock(headerText, { weight: 'bold', size: 'xl', color: headerColor }),
    textBlock(`โรงพยาบาล: ${input.hospitalName} (${input.hcode})`, { weight: 'bold' }),
    textBlock(`ซิงค์ล่าสุด: ${input.lastSyncLabel}`),
  ];

  if (!isRecovered && input.offlineDurationLabel) {
    bodyContents.push(textBlock(`ขาดการซิงค์มาแล้ว: ${input.offlineDurationLabel}`));
  }
  if (!isRecovered && input.diagnostic) {
    bodyContents.push(textBlock(`รายละเอียดล่าสุด: ${input.diagnostic}`, { size: 'sm' }));
  }
  if (!isRecovered) {
    bodyContents.push(
      textBlock(
        'แนวทางตรวจสอบ: 1) เช็ค Windows Service ของ NN-LRMS Agent  2) เช็ค HOSxP BMS Gateway และเครือข่ายอินเทอร์เน็ต',
        { size: 'sm', color: OPS_COLOR.muted },
      ),
    );
  } else {
    bodyContents.push(
      textBlock('ระบบได้รับข้อมูลการซิงค์ล่าสุดจากโรงพยาบาลเรียบร้อยแล้ว', {
        size: 'sm',
        color: OPS_COLOR.muted,
      }),
    );
  }

  return {
    type: 'bubble',
    body: {
      type: 'box',
      layout: 'vertical',
      spacing: 'sm',
      contents: bodyContents,
    },
  };
}

/** Build the หมอพร้อม app-inbox HTML + plain-text body for sync-offline / recovery (PHI-free). */
export function buildSyncOfflineMessage(input: BuildSyncOfflineAlertInput): AlertMessage {
  const isRecovered = input.kind === 'recovered';
  const headerText = isRecovered
    ? 'การซิงค์ข้อมูลกลับมาปกติแล้ว'
    : input.isReminder
      ? 'แจ้งเตือนซ้ำ: ขาดการซิงค์ข้อมูล'
      : 'แจ้งเตือน: ขาดการซิงค์ข้อมูล';

  const lines: { text: string; strong?: boolean }[] = [
    { text: headerText, strong: true },
    { text: `โรงพยาบาล: ${input.hospitalName} (${input.hcode})`, strong: true },
    { text: `ซิงค์ล่าสุด: ${input.lastSyncLabel}` },
  ];
  if (!isRecovered && input.offlineDurationLabel) {
    lines.push({ text: `ขาดการซิงค์มาแล้ว: ${input.offlineDurationLabel}` });
  }
  if (!isRecovered && input.diagnostic) {
    lines.push({ text: `รายละเอียดล่าสุด: ${input.diagnostic}` });
  }
  if (!isRecovered) {
    lines.push({
      text: 'แนวทางตรวจสอบ: 1) เช็ค Windows Service ของ NN-LRMS Agent 2) เช็ค HOSxP BMS Gateway และเครือข่ายอินเทอร์เน็ต',
    });
  } else {
    lines.push({ text: 'ระบบได้รับข้อมูลการซิงค์ล่าสุดจากโรงพยาบาลเรียบร้อยแล้ว' });
  }

  return {
    html: lines
      .map(({ text, strong }) => {
        const inner = escapeHtml(text);
        return `<div>${strong ? `<strong>${inner}</strong>` : inner}</div>`;
      })
      .join(''),
    text: lines.map(({ text }) => text).join('\n'),
  };
}

/** Thai title/alt-text for a province-wide storm-suppression notice (sent to center monitors). */
export function stormOutageTitle(input: Pick<BuildStormOutageAlertInput, 'offlineCount' | 'totalEligible'>): string {
  return `แจ้งเตือนส่วนกลาง: โรงพยาบาลขาดการซิงค์พร้อมกัน ${input.offlineCount}/${input.totalEligible} แห่ง`;
}

/** Bare LINE Flex bubble when a majority of hospitals go offline simultaneously. */
export function buildStormOutageFlex(input: BuildStormOutageAlertInput): Record<string, unknown> {
  const bodyContents: Record<string, unknown>[] = [
    textBlock('แจ้งเตือนส่วนกลาง: ขาดการซิงค์พร้อมกันหลายแห่ง', {
      weight: 'bold',
      size: 'xl',
      color: OPS_COLOR.storm,
    }),
    textBlock(
      `พบ ${input.offlineCount} จาก ${input.totalEligible} โรงพยาบาลขาดการซิงค์เกิน ${input.thresholdHours} ชม.`,
      { weight: 'bold' },
    ),
    textBlock(`ตรวจสอบเมื่อ: ${input.checkedAtLabel}`, { size: 'sm' }),
  ];
  if (input.sampleHospitals.length > 0) {
    bodyContents.push(
      textBlock(`ตัวอย่างโรงพยาบาล: ${input.sampleHospitals.join(', ')}`, { size: 'sm' }),
    );
  }
  bodyContents.push(
    textBlock(
      'ระบบระงับการแจ้งเตือนรายโรงพยาบาลชั่วคราวเพื่อป้องกันข้อความรบกวน กรุณาตรวจสอบเซิร์ฟเวอร์กลางหรือเครือข่าย BMS',
      { size: 'sm', color: OPS_COLOR.muted },
    ),
  );
  return {
    type: 'bubble',
    body: {
      type: 'box',
      layout: 'vertical',
      spacing: 'sm',
      contents: bodyContents,
    },
  };
}

/** HTML + plain-text app-inbox body for province-wide storm-suppression notice. */
export function buildStormOutageMessage(input: BuildStormOutageAlertInput): AlertMessage {
  const lines: { text: string; strong?: boolean }[] = [
    { text: 'แจ้งเตือนส่วนกลาง: ขาดการซิงค์พร้อมกันหลายแห่ง', strong: true },
    {
      text: `พบ ${input.offlineCount} จาก ${input.totalEligible} โรงพยาบาลขาดการซิงค์เกิน ${input.thresholdHours} ชม.`,
      strong: true,
    },
    { text: `ตรวจสอบเมื่อ: ${input.checkedAtLabel}` },
  ];
  if (input.sampleHospitals.length > 0) {
    lines.push({ text: `ตัวอย่างโรงพยาบาล: ${input.sampleHospitals.join(', ')}` });
  }
  lines.push({
    text: 'ระบบระงับการแจ้งเตือนรายโรงพยาบาลชั่วคราวเพื่อป้องกันข้อความรบกวน กรุณาตรวจสอบเซิร์ฟเวอร์กลางหรือเครือข่าย BMS',
  });
  return {
    html: lines
      .map(({ text, strong }) => {
        const inner = escapeHtml(text);
        return `<div>${strong ? `<strong>${inner}</strong>` : inner}</div>`;
      })
      .join(''),
    text: lines.map(({ text }) => text).join('\n'),
  };
}
