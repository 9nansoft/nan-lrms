-- NN-LRMS agent: บัญชีอ่านอย่างเดียวสำหรับ PostgreSQL
-- รันขณะเชื่อมต่อฐานข้อมูล HOSxP ของ รพ. และแก้ CHANGE_PASSWORD ก่อน
-- จำกัด IP ของเครื่อง agent ใน pg_hba.conf (และเพิ่มผู้ใช้ใน PgBouncer ถ้ามี)
-- ถ้ามีฐานข้อมูลสำรอง (replica/slave) ให้ agent เชื่อมตัวสำรองแทนตัวหลัก
-- (สร้างผู้ใช้ที่ตัวหลัก แล้วจะถูกคัดลอกไปตัวสำรองเอง)

CREATE ROLE nnlrms_agent LOGIN PASSWORD 'CHANGE_PASSWORD' CONNECTION LIMIT 5;
GRANT USAGE ON SCHEMA public TO nnlrms_agent;

GRANT SELECT ON
  anc_baby_lead,
  anc_baby_position,
  anc_lab,
  assessment_component,
  assessment_form,
  assessment_head,
  assessment_items,
  ipt,
  ipt_labour,
  ipt_labour_infant,
  ipt_labour_partograph,
  ipt_pregnancy,
  ipt_pregnancy_vital_sign,
  lab_head,
  lab_head_abort,
  lab_items,
  lab_order,
  labor,
  ovst,
  patient,
  person,
  person_anc,
  person_anc_classifying,
  person_anc_lab,
  person_anc_screen,
  person_anc_service,
  referin,
  referout,
  ward
TO nnlrms_agent;

-- แบบประเมินห้องคลอด [LR]: ถ้า รพ. ไม่มีตารางใด ให้ลบบรรทัดของตารางนั้น
GRANT SELECT ON asm_first_pregnant_pt_nan TO nnlrms_agent;
GRANT SELECT ON asm_lr_record_after_birth_nan TO nnlrms_agent;
GRANT SELECT ON asm_lr_record_birth_period_nan TO nnlrms_agent;
