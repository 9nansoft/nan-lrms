-- NN-LRMS agent: บัญชีอ่านอย่างเดียวสำหรับ MySQL / MariaDB
-- แก้ 3 ค่าก่อนรัน (แทนที่ทั้งไฟล์):
--   AGENT_IP         IP ของเครื่องที่ติดตั้ง agent
--   CHANGE_PASSWORD  รหัสผ่านใหม่ที่ไม่ซ้ำกับระบบอื่น
--   `hos`            ชื่อฐานข้อมูล HOSxP ของ รพ.
-- ถ้ามีฐานข้อมูลสำรอง (replica/slave) ให้ agent เชื่อมตัวสำรองแทนตัวหลัก

CREATE USER 'nnlrms_agent'@'AGENT_IP' IDENTIFIED BY 'CHANGE_PASSWORD';

GRANT SELECT ON `hos`.`anc_baby_lead` TO 'nnlrms_agent'@'AGENT_IP';
GRANT SELECT ON `hos`.`anc_baby_position` TO 'nnlrms_agent'@'AGENT_IP';
GRANT SELECT ON `hos`.`anc_lab` TO 'nnlrms_agent'@'AGENT_IP';
GRANT SELECT ON `hos`.`assessment_component` TO 'nnlrms_agent'@'AGENT_IP';
GRANT SELECT ON `hos`.`assessment_form` TO 'nnlrms_agent'@'AGENT_IP';
GRANT SELECT ON `hos`.`assessment_head` TO 'nnlrms_agent'@'AGENT_IP';
GRANT SELECT ON `hos`.`assessment_items` TO 'nnlrms_agent'@'AGENT_IP';
GRANT SELECT ON `hos`.`ipt` TO 'nnlrms_agent'@'AGENT_IP';
GRANT SELECT ON `hos`.`ipt_labour` TO 'nnlrms_agent'@'AGENT_IP';
GRANT SELECT ON `hos`.`ipt_labour_infant` TO 'nnlrms_agent'@'AGENT_IP';
GRANT SELECT ON `hos`.`ipt_labour_partograph` TO 'nnlrms_agent'@'AGENT_IP';
GRANT SELECT ON `hos`.`ipt_pregnancy` TO 'nnlrms_agent'@'AGENT_IP';
GRANT SELECT ON `hos`.`ipt_pregnancy_vital_sign` TO 'nnlrms_agent'@'AGENT_IP';
GRANT SELECT ON `hos`.`lab_head` TO 'nnlrms_agent'@'AGENT_IP';
GRANT SELECT ON `hos`.`lab_head_abort` TO 'nnlrms_agent'@'AGENT_IP';
GRANT SELECT ON `hos`.`lab_items` TO 'nnlrms_agent'@'AGENT_IP';
GRANT SELECT ON `hos`.`lab_order` TO 'nnlrms_agent'@'AGENT_IP';
GRANT SELECT ON `hos`.`labor` TO 'nnlrms_agent'@'AGENT_IP';
GRANT SELECT ON `hos`.`ovst` TO 'nnlrms_agent'@'AGENT_IP';
GRANT SELECT ON `hos`.`patient` TO 'nnlrms_agent'@'AGENT_IP';
GRANT SELECT ON `hos`.`person` TO 'nnlrms_agent'@'AGENT_IP';
GRANT SELECT ON `hos`.`person_anc` TO 'nnlrms_agent'@'AGENT_IP';
GRANT SELECT ON `hos`.`person_anc_classifying` TO 'nnlrms_agent'@'AGENT_IP';
GRANT SELECT ON `hos`.`person_anc_lab` TO 'nnlrms_agent'@'AGENT_IP';
GRANT SELECT ON `hos`.`person_anc_screen` TO 'nnlrms_agent'@'AGENT_IP';
GRANT SELECT ON `hos`.`person_anc_service` TO 'nnlrms_agent'@'AGENT_IP';
GRANT SELECT ON `hos`.`referin` TO 'nnlrms_agent'@'AGENT_IP';
GRANT SELECT ON `hos`.`referout` TO 'nnlrms_agent'@'AGENT_IP';
GRANT SELECT ON `hos`.`ward` TO 'nnlrms_agent'@'AGENT_IP';

-- แบบประเมินห้องคลอด [LR]: ถ้า รพ. ไม่มีตารางใด ให้ลบบรรทัดของตารางนั้น
GRANT SELECT ON `hos`.`asm_first_pregnant_pt_nan` TO 'nnlrms_agent'@'AGENT_IP';
GRANT SELECT ON `hos`.`asm_lr_record_after_birth_nan` TO 'nnlrms_agent'@'AGENT_IP';
GRANT SELECT ON `hos`.`asm_lr_record_birth_period_nan` TO 'nnlrms_agent'@'AGENT_IP';
