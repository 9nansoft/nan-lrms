// Every HOSxP table the pull reads — what the read-only account must be
// granted (create-user-*.sql) and what `--check-db` verifies. A test runs the
// pull and compares, so a query that starts using another table fails there
// first.

export interface HosxpTable {
  name: string;
  /** A form only some hospitals use; the pull works without it. */
  optional?: true;
}

const REQUIRED = [
  'anc_baby_lead',
  'anc_baby_position',
  'anc_lab',
  'assessment_component',
  'assessment_form',
  'assessment_head',
  'assessment_items',
  'ipt',
  'ipt_labour',
  'ipt_labour_infant',
  'ipt_labour_partograph',
  'ipt_pregnancy',
  'ipt_pregnancy_vital_sign',
  'lab_head',
  'lab_head_abort',
  'lab_items',
  'lab_order',
  'labor',
  'ovst',
  'patient',
  'person',
  'person_anc',
  'person_anc_classifying',
  'person_anc_lab',
  'person_anc_screen',
  'person_anc_service',
  'referin',
  'referout',
  'ward',
];

const OPTIONAL = [
  'asm_first_pregnant_pt_nan',
  'asm_lr_record_after_birth_nan',
  'asm_lr_record_birth_period_nan',
];

export const HOSXP_TABLES: readonly HosxpTable[] = [
  ...REQUIRED.map((name) => ({ name })),
  ...OPTIONAL.map((name) => ({ name, optional: true as const })),
];
