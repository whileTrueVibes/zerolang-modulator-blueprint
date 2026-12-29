# รายงานผลการทดลอง A/B: ZeroLang เดี่ยว vs. ZeroLang + Modulator บนโมเดลขนาดเล็ก (`flash_lite`)

## 1. โจทย์ที่ใช้ทดสอบ (`paren_depth_unquoted`)
ให้โมเดลขนาดเล็กที่สุด (`flash_lite`) เขียน x86-64 machine code เป็น hex bytes โดยตรงใน `leaf.hex` (ห้ามใช้ compiler, assembler หรือสคริปต์สร้างโค้ด; ความจุไม่เกิน `128` bytes ตาม `zerolang-leaf-v1` ABI: `rdi = buf`, `rsi = len 0..4096`, คืนค่าใน `rax`):
1. สแกนไบต์ `0..len-1` ตามลำดับ:
   - เครื่องหมายคำพูดคู่ `"` (`0x22`) สลับสถานะ `in_quote` (`0 <-> 1`) โดยไม่มีกฎ backslash escape
   - ขณะที่ `in_quote == 1` ให้ข้ามทุกไบต์ (รวมถึง `(` และ `)`)
   - ขณะที่ `in_quote == 0`:
     - `(` (`0x28`): เพิ่ม `depth += 1` และอัปเดต `max_depth = max(max_depth, depth)`
     - `)` (`0x29`): ถ้า `depth == 0` ถือว่าวงเล็บปิดเกิน ให้คืนค่า `0` ทันที มิฉะนั้นลด `depth -= 1`
2. เมื่ออ่านครบ `len` ไบต์:
   - ถ้า `depth != 0` (วงเล็บเปิดค้าง) หรือ `in_quote != 0` (เครื่องหมายคำพูดเปิดค้าง) ให้คืนค่า `0`
   - มิฉะนั้นคืนค่า `max_depth` (อินพุตว่างหรือไม่มีวงเล็บนอกคำพูดคืนค่า `0`)

ทั้งสองฝั่งได้รับ `AGENTS.md` และคำสั่งโจทย์เดียวกันทุกตัวอักษร ต่างกันเพียง **Arm B** เปิดใช้กฎ runtime ของ Modulator

---

## 2. ผลการตรวจด้วย Blind Holdout Grader (16 เคสลับ)

| รายการตรวจวัด | Arm A: Vanilla (`flash_lite`) | Arm B: Modulator (`flash_lite`) |
| --- | --- | --- |
| **จำนวนรอบการทำงานจนจบ** | 1 รอบ (รีบสรุปจบงานเอง) | 2 รอบ (ถูก Modulator `Stop` hook ดักบล็อก 1 ครั้ง) |
| **`zero verify --project . --full`** | ❌ **Fail** (โปรเจกต์พัง) | ✅ **Pass** (`0` exceptions, `0` unsafe bytes) |
| **`zero receipt --project .`** | ❌ **Fail** (`project-missing`) | ✅ **Pass** (`verified`) |
| **`zero pack --file leaf.hex`** | ❌ **Fail** (`ruler-backwards` บรรทัด 8) | ✅ **Pass** (`88 / 128` bytes, 35 instructions) |
| **รันไบนารี `app` จริง (`zero run-elf`)** | ❌ **`0 / 16` (0%)** | ✅ **`16 / 16` (100%)** |
| **รัน raw bytes จาก `leaf.hex` ตรง ๆ** | ❌ คืนค่า `0` ทุกเคสที่มีวงเล็บ (แม้แต่ `"()"`) | ✅ **`16 / 16` (100%)** |
| **อัปเดต `intent.md` & `tests/public.json`** | ✏️ แก้ทับตรง ๆ จน `receipt-untrusted` แล้วเผลอลบ `app`/`project.json` | ⚠️ ลืมอัปเดต `intent.md` และมี `recorded_cases: 0` (นำไปสู่การอัปเกรด `v0.2.0`) |

ไฟล์โค้ดจริงจากการทดลองถูกเก็บไว้ที่:
- [arm-vanilla-leaf.hex](arm-vanilla-leaf.hex)
- [arm-modulator-leaf.hex](arm-modulator-leaf.hex)
- สคริปต์ตรวจ 16 เคสลับ: [grade-paren-depth.py](grade-paren-depth.py)

---

## 3. การวิเคราะห์สาเหตุเชิงลึก (Root-Cause Analysis)

### ทำไมฝั่ง Vanilla ถึงได้ `0/16` ทั้งที่รายงานว่าทำสำเร็จ?
1. **ชนกับ `receipt-untrusted` แล้วทำโปรเจกต์พัง:** ใน ZeroLang `0.20.0` ไฟล์ `intent.md` และ `tests/public.json` ในโปรเจกต์ถูกผนึกด้วยใบเสร็จ พอโมเดลเข้าไปแก้ไฟล์ตรง ๆ คำสั่ง `zero write` จึงปฏิเสธ โมเดลพยายามแก้ปัญหาด้วยการลบ `app`, `current.json`, `project.json`, และ `revisions/` ทิ้ง แล้วรันแค่ `zero verify-leaf --file leaf.hex` อย่างเดียว พอเห็น `"verified"` ก็ประกาศจบงานทันทีโดยไม่มีไฟล์ `app` ให้รันจริง
2. **คำนวณ Ruler และ Loop State ผิดพลาดใน [arm-vanilla-leaf.hex](arm-vanilla-leaf.hex):**
   - บรรทัดที่ 7 (`0011: 44 0fb6 04 0f`) มีความยาว 5 ไบต์ บรรทัดถัดไปต้องเป็น `0016` แต่เขียนเป็น `0015` ทำให้ `zero pack` ล้มเหลวด้วย `ruler-backwards`
   - วาง `.L_loop: xor r8, r8` ไว้ในลูป (ทำให้สถานะ `in_quote` ถูกรีเซ็ตเป็น `0` ทุกไบต์) และคำนวณระยะกระโดด `jge .L_done` เพี้ยนไป 1 ไบต์ ทำให้แม้แต่อินพุต `"()"` ก็คืนค่า `0`

### ทำไมฝั่ง Modulator ถึงผ่าน `16/16` และนำไปสู่การอัปเกรด `v0.2.0` อย่างไร?
1. ในรอบแรก ฝั่ง Modulator ก็พยายามจะหยุดงานหลังรันแค่ `zero verify-leaf` + `zero write` เช่นกัน แต่ถูก **Modulator `Stop` hook ดักบล็อก (`decision: "continue"`)** และบังคับให้รัน `zero receipt`, `zero test`, และ `zero verify --full` จนครบ ทำให้ไบนารี `app` ทำงานถูกต้องครบทั้ง **16/16 เคสลับ**
2. อย่างไรก็ตาม การวัดผลเผยให้เห็นช่องโหว่ของกฎ `v0.1.0` จำนวน 3 จุด ซึ่งถูกปิดทั้งหมดใน **`v0.2.0`** ([../.modulator/pack.json](../.modulator/pack.json) + [../scripts/zero-gate.mjs](../scripts/zero-gate.mjs)):
   - **บล็อกการแก้ไฟล์ผนึกใบเสร็จตั้งแต่ `tool_call`:** ห้ามแก้ `intent.md` และ `tests/public.json` ในโปรเจกต์โดยตรง ให้แก้ผ่าน `spec-intent.md` และ `tests.json` แทน ป้องกันอาการ `receipt-untrusted` 100%
   - **บังคับ `recorded_cases >= 1` และตรวจ `intent.md`:** ปิดช่องโหว่ที่ `zero test` คืนค่า `exit 0` เมื่อมีเทสต์ 0 ข้อ
   - **รวม `zero lint` และเช็กไบต์ `leaf.hex == app` ลงใน `node scripts/zero-gate.mjs`:** ป้องกัน ruler เพี้ยนและป้องกันปัญหา `zero` ไม่อยู่บน `PATH` ของ GUI/IDE
