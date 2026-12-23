# เช็กลิสต์ go-live: ระบบจอง 2 สาขา → ชีตเดียว → CRM

Merge อย่างเดียว **ไม่เปลี่ยนระบบจองจริง** ระบบเปลี่ยนเมื่อวางโค้ดใน Apps Script แล้ว Deploy เวอร์ชันใหม่
คีย์และ token อยู่ใน Script Properties เท่านั้น ห้ามใส่ใน repo หรือส่งในแชท

## 1. วางโค้ด (ทำช่วงที่ไม่มีคนจอง)

| # | ทำอะไร | ผ่านเมื่อ |
|---|---|---|
| 1 | เก็บสำเนา `WebApp` ที่ใช้อยู่ใน Apps Script ไว้ก่อน และเทียบกับ `backend/WebApp.gs` | ไม่มีฟังก์ชันในตัวเดิมที่หายไปจากตัวใหม่ |
| 2 | วาง `backend/WebApp.gs` และสร้างไฟล์ `BookingEmitter` จาก `backend/BookingEmitter.gs` | บันทึกได้ ไม่มี error |
| 3 | ตั้ง `BOOKING_SHEET_ID` = ID ของชีต **Mana Group Booking System** (ค่าเดียวกับ `RT_SHEET_ID`) | รัน `webCheckSetup()` แล้วขึ้น `one shared Master Database` และทั้ง 2 สาขาขึ้น `OK` |
| 4 | รัน `webMigrateGardenUpcomingPreview()` แล้ว `webMigrateGardenUpcoming()` | การจอง Garden ที่ยังไม่ถึงวันอยู่ในแท็บรวม ถ้า Log ขึ้น `CHECK BY HAND` ให้ตรวจรายการนั้นเอง |
| 5 | Deploy → Manage deployments → Edit → New version | `<API_URL>?api=ping` ตอบ `"ok":true` |
| 6 | รัน `webMigrateGardenUpcoming()` อีกครั้ง และปิด Google Form เดิมของ Garden | เก็บการจองที่เข้าระหว่างข้อ 4–5 ครบ |

ไม่ตั้ง `BOOKING_SHEET_ID` = Garden บันทึกลงชีตเดิมของ Garden แยกจาก Ratchayothin

## 2. ทดสอบจริง (ยังไม่เคยยืนยัน)

- [ ] จอง TEST ฝั่ง Ratchayothin: ได้รหัส `RT-` ลงแท็บรวม และขึ้นจอครัว
- [ ] จอง TEST ฝั่ง Garden: ได้รหัส `MN-` ลงแท็บรวม ช่องสาขาเป็น `Mana Garden`
- [ ] LINE แจ้งเตือนเข้ากลุ่มของสาขาที่ถูกต้องทั้ง 2 สาขา
- [ ] สั่งอาหารล่วงหน้าพร้อมแนบสลิป: ยอดอาหาร รายการ และลิงก์สลิปถูกต้อง
- [ ] ยกเลิกรายการ TEST ทั้งหมด

## 3. เปิดส่งเข้า CRM

1. CRM ต้องมี `/api/v1/reservations`, `/api/v1/events` และ env `INTEGRATION_API_KEY_RATCHAYOTHIN`, `INTEGRATION_API_KEY_GARDEN`
2. ตั้ง Script Properties: `HUB_BASE_URL`, `HUB_INTEGRATION_KEY_RATCHAYOTHIN`, `HUB_INTEGRATION_KEY_GARDEN`
3. รัน `crmSetupCheck()` ต้องขึ้น `HTTP 400 (OK: route is live)` ทั้ง 2 เส้นทาง
4. รัน `crmBackfillPreview()` แล้วตรวจรายการใน Log
5. ตั้ง `HUB_EMITTER_ENABLED` = `true` แล้วรัน `crmBackfillRatchayothin()` และ `crmBackfillGarden()`
6. จอง TEST สาขาละ 1 รายการ ต้องเห็นในหน้า Reservations ของ CRM แล้วยกเลิก

## ย้อนกลับ

| อาการ | ทำอะไร |
|---|---|
| ข้อมูลเข้า CRM ผิด | ตั้ง `HUB_EMITTER_ENABLED` = `false` ลูกค้ายังจองได้ตามปกติ |
| ระบบจองมีปัญหา | Manage deployments → เลือกเวอร์ชันก่อนหน้า |
| ต้องการแยกชีต Garden กลับ | ลบ `BOOKING_SHEET_ID` แล้วคัดลอกการจอง Garden ใหม่ในแท็บรวมกลับไปชีตเดิมเอง |
