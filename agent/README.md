# NN-LRMS agent — ซิงค์ข้อมูล HOSxP โดยไม่ต้องเปิดเบราว์เซอร์

> คู่มือนี้สำหรับ**โรงพยาบาล** (ติดตั้ง + ใช้งาน) — คนที่จะ**สร้าง**ไฟล์ agent ดู [`BUILD.md`](BUILD.md)

ทำไมต้องมี

ระบบดึงข้อมูลห้องคลอด/ฝากครรภ์จาก HOSxP เข้าแคชกลาง (เพื่อให้แดชบอร์ดภาพรวมจังหวัดเห็นตัวเลข)
มี 2 ทาง:

1. **เบราว์เซอร์** — เจ้าหน้าที่เปิดหน้า NN-LRMS ค้างไว้ แล้วเบราว์เซอร์ดึงข้อมูลจาก HOSxP
   เองทุก 60 วินาที (ผ่าน BMS gateway ในเครื่อง `127.0.0.1:45011`) แล้วส่งเข้าเซิร์ฟเวอร์
2. **agent** (ตัวนี้) — โปรแกรมเล็ก ๆ ที่รันอยู่บนเครื่องห้องคลอดตลอด 24 ชั่วโมง
   ทำงานเหมือนข้อ 1 แต่ไม่ต้องมีคนเปิดเบราว์เซอร์

ถ้าไม่มีทั้งสองทาง → แดชบอร์ดจะไม่มีตัวเลขใหม่ (หน้าห้องคลอดที่เปิดจาก HOSxP ยังเห็นข้อมูลสดเสมอ
เพราะอ่าน HOSxP โดยตรง)

agent ทำงานทุก 5 นาที (ตั้งค่าได้) → ข้อมูลสูงสุดที่ค้างไม่เกิน 5–15 นาที

## สิ่งที่ agent ทำต่อรอบ

1. `GET http://127.0.0.1:45011/api/GetBMSSessionID` (ส่ง `Authorization: Bearer <gateway token>`)
   — เอา `bms_session_id` สด + `bms_url` + เวลาหมดอายุ จาก BMS gateway ในเครื่อง
   (ชิ้นที่เซิร์ฟเวอร์กลางทำเองไม่ได้ เพราะ endpoint นี้มีแค่บน local gateway)
   **ดึงใหม่ทุกรอบ** — gateway ต่ออายุ session เองแล้วหมดอายุตามเวลา
2. แลก session id เป็น bearer token ผ่าน `https://hosxp.net/phapi/PasteJSON`
3. ดึงชุดข้อมูลเดียวกับที่เบราว์เซอร์ดึง: ผู้คลอดในห้องคลอด, partograph, ANC, ANC lab,
   ข้อมูลทารกใหม่, ข้อมูลการส่งต่อ — ถ้า local gateway ตอบได้จะดึงจากมันตรง ๆ
   (ไม่โดน rate limit ของ tunnel, ได้ข้อมูลจริง ไม่ถูกสุ่ม CID/HN)
4. ส่งข้อมูลเข้า `POST <serverUrl>/api/sync/agent-push` ด้วย API key ของโรงพยาบาลนั้น
   (ฝั่งเซิร์ฟเวอร์เขียนข้อมูลลงแคชด้วยโค้ดชุดเดียวกับที่เบราว์เซอร์ใช้)
5. ส่ง heartbeat บอกเซิร์ฟเวอร์ว่า "agent ยังทำงานอยู่" — ถ้าเงียบไปเกิน 20 นาที
   เซิร์ฟเวอร์จะดึงข้อมูลชุดนี้แทนผ่าน BMS tunnel (ระบบสำรอง)

## ติดตั้ง

### 1. ขอคีย์ (ผู้ดูแลระบบ NN-LRMS)

```bash
curl -X POST "https://kk-lrms.bmscloud.in.th/api/admin/hospitals/<hcode>/agent-key" \
  -H "Cookie: <session cookie ของผู้ดูแล>"
```

คีย์จะแสดงครั้งเดียว มีรูปแบบ `kklrms_...` — เก็บไว้แล้วปิดทิ้งห้ามส่งต่อ

โฟลเดอร์แพ็กเกจ (รายการไฟล์ในข้อ 2) ผู้ดูแลส่วนกลางสร้างด้วย `npm run agent:package`
(คู่มือฝั่งผู้ดูแลส่วนกลาง: [`BUILD.md`](BUILD.md))

### 2. ติดตั้งบนเครื่องห้องคลอด

ได้**โฟลเดอร์แพ็กเกจ**จากผู้ดูแลส่วนกลาง แล้ววางไว้ เช่น `C:\NN-LRMS-agent\`

```
nn-lrms-agent.exe            ตัว agent (ไฟล์เดี่ยว ไม่ต้องติดตั้งอะไรเพิ่ม)
NN-LRMS-agent-service.exe    WinSW (ตัวห่อให้เป็น service)
NN-LRMS-agent-service.xml    นิยาม service
agent.example.json           แม่แบบไฟล์ตั้งค่า (มีครบทั้งสองแบบ เลือกที่ source)
create-user-*.sql            สร้างบัญชีอ่านอย่างเดียวสำหรับแบบฐานข้อมูลตรง
check.cmd                    ตรวจว่าเครื่องพร้อม
install-service.cmd           ติดตั้ง service
uninstall-service.cmd        ถอน service
INSTALL-GUIDE.html           คู่มือฉบับเต็ม
VERSION.txt / SHA256SUMS.txt เวอร์ชัน + checksum
```

สร้างไฟล์ตั้งค่า (แก้ 3 ค่า):

```
copy agent.example.json agent.config.json
   serverUrl         = https://kk-lrms.bmscloud.in.th
   apiKey            = คีย์จากข้อ 1
   intervalMinutes   = 5
   source            = gateway
   gateway.token             = <gateway token ของเครื่องนี้>   (ต้องมี — ใช้เรียก GetBMSSessionID)
   gateway.url               = http://127.0.0.1:45011
   gateway.marketplaceToken  = <marketplace token ของ รพ.>  (แนะนำให้ใส่ — ดูหัวข้อถัดไป)
```

ไฟล์ของ agent 1.0.3 ลงไป (`localGateway`, `gatewayToken`, `marketplaceToken` อยู่ชั้นนอกสุด) ยังใช้กับรุ่นนี้ได้
แต่ไฟล์แบบใหม่ใช้กับ agent รุ่นเก่า**ไม่ได้** ต้องใช้คู่กับ 1.1.0 ขึ้นไป

#### เชื่อมฐานข้อมูลตรง (ไม่ต้องมีโปรแกรม HOSxP)

เปลี่ยน `source` ใน `agent.config.json` เป็น `"database"` แล้ว agent จะอ่านฐานข้อมูล
HOSxP เอง ไม่ใช้ gateway, PasteJSON หรือ marketplace token ติดตั้งบนเครื่องใดก็ได้ที่ต่อถึงฐานข้อมูล
และออกอินเทอร์เน็ตไปเซิร์ฟเวอร์ NN-LRMS ได้

1. สร้างบัญชีอ่านอย่างเดียวด้วย `create-user-mysql.sql` หรือ `create-user-postgresql.sql`
2. กรอก `database` ใน `agent.config.json` (ความหมายของแต่ละค่าอยู่ใน `INSTALL-GUIDE.html`)
3. ตรวจด้วย `check.cmd` หรือ `nn-lrms-agent.exe --check-db`
4. `install-service.cmd` เข้ารหัส `database.password` ให้ (หรือสั่งเองด้วย `nn-lrms-agent.exe --protect-config`)
   ค่าในไฟล์จะเป็น `dpapi:...` เปลี่ยนรหัสผ่านโดยใส่ค่าใหม่เป็นข้อความปกติทับ แล้วสั่ง `--protect-config` และ restart service

- ถ้ามีฐานข้อมูลสำรอง (replica) ให้เชื่อมตัวสำรอง
- log `cycle_done` มี `dbQueries`, `dbMs` (เวลารวมในฐานข้อมูล) และ `dbSlowestMs` ไว้ดูโหลด
- แบบประเมิน [LR]: agent ส่งเนื้อฟอร์มไปพร้อมข้อมูลอื่น และอ่านย้อนหลัง 7 วันซ้ำทุกชั่วโมงเพื่อเก็บการแก้ไข/ลบ
- **ไม่มีระบบสำรอง:** ถ้า agent หยุด เซิร์ฟเวอร์ดึงแทนผ่าน tunnel ไม่ได้ เว้นแต่มีคนเปิด NN-LRMS จาก HOSxP อยู่
- ต้องอัปเดตเซิร์ฟเวอร์ NN-LRMS ก่อนใช้แบบนี้ ไม่อย่างนั้นแบบประเมินจะไม่เข้า
- กลับไปใช้ gateway: เปลี่ยน `source` เป็น `"gateway"` ใส่ `gateway.token` แล้ว restart service
- agent อ่านเฉพาะส่วนของ `source` ที่เลือก ส่วนที่ไม่ใช้ปล่อยเป็นค่าตัวอย่างไว้ได้ และไม่มีการสลับแบบอัตโนมัติ

**marketplace token** คืออะไร: โทเคนที่ HOSxP ใช้ปลดล็อกการอ่านข้อมูลจริงผ่าน BMS tunnel
(ไม่มี token → เลขบัตร/HN ถูกสุ่ม → ข้อมูลที่เซิร์ฟเวอร์ดึงมาผูกกับคนไข้ไม่ได้)
หาได้จาก: เปิด NN-LRMS จากเมนูใน HOSxP ในเบราว์เซอร์ → DevTools → Application → Local Storage
→ คีย์ `marketplace_token` → คัดลอกมาใส่ (ผูกกับโรงพยาบาลนั้น ให้ถือเป็นความลับ)

agent จะส่ง tunnel URL + marketplace token ขึ้นเซิร์ฟเวอร์ในรอบแรกที่มี
→ เซิร์ฟเวอร์ตั้ง tunnel เองได้ → ตัวดึง assessment ฝั่งเซิร์ฟเวอร์ (ทุก 5 นาที) ทำงานได้
โดยไม่ต้องมีใครเปิดเบราว์เซอร์

ทดสอบก่อน — รัน `nn-lrms-agent.exe` ตรง ๆ ต้องเห็น `cycle_done` ใน console
(หรือรัน `check.cmd` ซึ่งเช็คทั้งไฟล์ตั้งค่า, gateway, และเซิร์ฟเวอร์)

### 3. รันเป็น service (Windows + WinSW)

`nn-lrms-agent.exe` เป็นไฟล์เดียวจบ (มี runtime ฝังอยู่ข้างใน) — เครื่อง รพ. **ไม่ต้องติดตั้งอะไรเพิ่ม**

ติดตั้ง (คลิกขวา `install-service.cmd` → Run as administrator):

```powershell
# ทดสอบก่อนว่า agent เดินได้ (ดูว่าขึ้น "cycle_done")
.\nn-lrms-agent.exe

# ติดตั้งเป็น service (เริ่มอัตโนมัติตอนเปิดเครื่อง)
.\NN-LRMS-agent-service.exe install
.\NN-LRMS-agent-service.exe start

# ดูสถานะ / log
.\NN-LRMS-agent-service.exe status
Get-Content .\logs\NN-LRMS-agent-service.out.log -Tail 50
```

หยุด/ถอนการติดตั้ง:

```powershell
.\NN-LRMS-agent-service.exe stop
.\NN-LRMS-agent-service.exe uninstall
```

- service จะ restart เอง 2 ครั้งถ้าตัว agent ล้ม (30 วิ และ 60 วิ) แล้วหยุด ให้ IT รพ. ดู log
- log อยู่ที่ `logs\NN-LRMS-agent-service.out.log` (หมุนวง ดูได้ 8 ไฟล์)
- บัญชีที่ service ใช้คือ `NT AUTHORITY\LocalService` → ต้องให้สิทธิ์**อ่าน** `agent.config.json` และเข้าถึง `127.0.0.1:45011` ได้
  (ถ้าเครื่องเปิด HOSxP ด้วยสิทธิ์ผู้ใช้เฉพาะ ให้แก้ `<serviceaccount>` ใน XML เป็นบัญชีที่ใช้จริง
  และให้สิทธิ์อ่านไฟล์ตั้งค่าแก่บัญชีนั้นหลังติดตั้งทุกครั้ง: `icacls agent.config.json /grant "ชื่อบัญชี:R"` แล้ว restart service)


**Linux (systemd)** — ดู `install/nn-lrms-agent.service` (ใช้ `agent.mjs` + Node 20)

## ตรวจว่าทำงานอยู่

- ดู console / log (`logs\NN-LRMS-agent-service.out.log`): ต้องมีบรรทัด `cycle_done` ทุก 5 นาที (หากไม่มีข้อมูลเปลี่ยนแปลง จะขึ้น `"pushed":false,"skipReason":"no_changes"` แต่ยังส่ง heartbeat แจ้งเซิร์ฟเวอร์ให้ รพ. ออนไลน์ต่อเนื่อง)
- ใน NN-LRMS: `/admin` → สถานะการซิงค์ → คอลัมน์ "เริ่มโดย" ต้องขึ้น `agent ที่ รพ.` และแสดงสถานะ `agent v... · local`
- ถ้าขึ้น `–` แปลว่า agent ยังไม่เคยส่งข้อมูลหรือ heartbeat ถึงเซิร์ฟเวอร์ (รัน `check.cmd` หรือ `diagnose.cmd` แล้วตรวจ `diagnose-report.txt`)

## เกิดข้อผิดพลาด

| อาการใน log | ทำอะไร |
|---|---|
| `local gateway ... ตอบ ... — HOSxP/BMS gateway ต้องเปิดอยู่` | HOSxP/BMS gateway บนเครื่องไม่ทำงาน หรือพอร์ตไม่ใช่ 45011 |
| `ไม่ได้ bms_session_id` | gateway ตอบแต่ไม่มี session — ดู `gateway_state` ใน log (ถ้าไม่ใช่ `running` ให้แก้ gateway) |
| `ต้องมี "gateway.token"` | ยังไม่ได้ใส่ gateway token ใน `agent.config.json` |
| `PasteJSON` error | เครื่องนี้ต่ออินเทอร์เน็ตออกไม่ได้ หรือ session id หมดอายุ |
| `browser-push HTTP 401` | API key ผิด/ถูกยกเลิก → ขอคีย์ใหม่ |
| `permanently_blocked` | โรงพยาบาลถูกปิดใช้งาน หรือถูกลบข้อมูลแล้ว (purge) → ให้แอดมินตรวจ |

## ความปลอดภัย

- ไฟล์ `agent.config.json` มี API key และ gateway token หรือรหัสผ่านฐานข้อมูล = ให้ถือเป็นรหัสผ่านของเครื่องนั้น
  - Windows: `install-service.cmd` ปิดสิทธิ์ให้ อ่านได้เฉพาะ Administrators, SYSTEM และ LocalService
    จะแก้ไฟล์ต้องเปิด Notepad แบบ Run as administrator **ก่อนติดตั้ง ไฟล์ยังเปิดอ่านได้ตามสิทธิ์ของโฟลเดอร์**
  - Linux: ตั้งเอง — เจ้าของเป็นบัญชีที่รัน agent และ `chmod 600` (ไม่มีการเข้ารหัสรหัสผ่าน)
  - การเข้ารหัสใช้ DPAPI แบบผูกกับเครื่อง: ไฟล์ที่ถูกคัดลอกไปเครื่องอื่นถอดไม่ได้ แต่โปรแกรมบนเครื่องเดียวกัน
    ที่อ่านไฟล์ได้จะถอดได้ จึงต้องปิดสิทธิ์ไฟล์ควบคู่ ครอบคลุมเฉพาะ `database.password` ไม่รวม API key และ token
- agent พิมพ์เฉพาะจำนวนและสถานะ ออก log **ไม่พิมพ์ชื่อผู้ป่วย/CID**
- ปิดคีย์ได้จากหน้า admin (ยกเลิก `webhook_api_keys` ของโรงพยาบาลนั้น)
