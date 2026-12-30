# คู่มือติดตั้งและใช้งานจริง: ZeroLang + Modulator (`v0.2.0`)

คู่มือฉบับพร้อมใช้งานจริงสำหรับการนำ **ZeroLang (`zero`)** มาทำงานร่วมกับ **PathGuided Modulator (`@pathguided/modulator`)** เพื่อให้ Coding Agent (รวมถึงโมเดลขนาดเล็ก/เร็ว เช่น Gemini Helium หรือ Flash) เขียนไบต์โค้ดระดับ Machine Code (x86-64 / AArch64 / WebAssembly) ได้อย่างปลอดภัย ตรวจสอบย้อนกลับได้ และไม่หลุดขั้นตอน

โปรเจกต์ต้นแบบฉบับสมบูรณ์ที่อัปเกรดและทดสอบแล้วอยู่ในเครื่องที่:
- โฟลเดอร์ต้นแบบ: [zerolang-modulator-blueprint](.)
- กฎ Runtime `v0.2.0`: [pack.json](.modulator/pack.json)
- สคริปต์ตรวจ 6 เงื่อนไข: [zero-gate.mjs](scripts/zero-gate.mjs)
- สคริปต์สร้างโปรเจกต์ใหม่อัตโนมัติ: [init-zerolang-modulator.sh](scripts/init-zerolang-modulator.sh)

---

## 1. สถาปัตยกรรมการทำงานร่วมกัน (`v0.2.0`)

```mermaid
flowchart TD
    Human["1. มนุษย์ / โมเดลใหญ่ (Neon, Carbon)<br/>กำหนดโจทย์ใน spec-intent.md + tests.json"] --> Agent["2. โมเดลลงมือทำ (Helium / Flash)<br/>เขียนไบต์โค้ดใน leaf.hex + ใช้ zero mcp"]
    Agent --> PreHook{"Modulator: tool_call Gate"}
    PreHook -- "แอบแก้ intent.md, app, project.json<br/>หรือรัน --unsafe-skip-verify" --> BlockCall["Refuse ทันที<br/>ป้องกันโปรเจกต์พัง (receipt-untrusted)"]
    BlockCall --> Agent
    PreHook -- "แก้ไขไฟล์ที่อนุญาต / รัน zero write" --> FinishHook{"Modulator: finish Gate<br/>(node scripts/zero-gate.mjs)"}
    FinishHook -- "ไม่ผ่านข้อใดข้อหนึ่งใน 6 ข้อ" --> HoldFinish["Hold Finish (บังคับทำต่อจนครบ)"]
    HoldFinish --> Agent
    FinishHook -- "ผ่านครบทั้ง 6 เงื่อนไขบน HEAD" --> Witness["4. ก่อน Merge: zero fuzz + modulator witness<br/>หาช่องโหว่นอกขอบเขต Formal Proof"]
```

### สิ่งที่อัปเกรดใน `v0.2.0` (จากผลการทดสอบจริง)
1. **ป้องกันโปรเจกต์พังจาก `receipt-untrusted` ตั้งแต่ก่อนเขียนไฟล์:** บล็อกการแก้ไขไฟล์ที่ผนึกด้วยใบเสร็จ (`intent.md`, `tests/public.json`, `app`, `current.json`, `project.json`, `revisions/**`) และไฟล์สคริปต์ตรวจ (`scripts/zero-gate.mjs`, `scripts/lib/strict-json.mjs`) โดยตรงผ่านเครื่องมือ Edit/Write บังคับให้แก้ไขผ่านไฟล์พัก (`spec-intent.md`, `tests.json`, `leaf.hex`) แล้ว publish ด้วย `zero write` เท่านั้น (กฎนี้ไม่ครอบคลุมคำสั่ง shell เช่น `sed -i` หรือการแก้ `package.json`)
2. **ปิดช่องโหว่ `0 test cases` และ `intent.md` ค้างค่าเริ่มต้น:** สคริปต์ [zero-gate.mjs](scripts/zero-gate.mjs) บังคับว่า `intent.md` ต้องไม่มีข้อความตัวอย่างตั้งต้น และ `zero test` ต้องรันเทสต์จริงอย่างน้อย 1 ข้อ (`recorded_cases >= 1`)
3. **ตรวจความตรงกันของ `leaf.hex` กับไบนารี `app` + `zero lint`:** ดักปัญหา offset/ruler เพี้ยน (`ruler-backwards`) และกันกรณีแก้ `leaf.hex` ทิ้งไว้แต่ลืม publish ลง `app`
4. **ไม่หลุด Gate แม้ GUI/IDE ไม่มี `~/.zerolang/bin` บน `PATH`:** เพราะ Gate ผูกกับคำสั่ง `node scripts/zero-gate.mjs` (ซึ่ง `node` มีบน `PATH` เสมอ) และตัวสคริปต์จะค้นหา `zero` จาก `~/.zerolang/bin/zero` ให้อัตโนมัติ

---

## 2. การติดตั้งเครื่องมือหลัก (ทำครั้งเดียวต่อเครื่อง)

> [!IMPORTANT]
> ต้องใช้ **Node.js `>= 22.19.0`** และ `git` บนเครื่อง (ตรวจด้วย `node -v`)

### 2.1 ติดตั้ง ZeroLang (`zero`)
```bash
curl -fsSL https://zerolang.ai/install.sh | sh

# เพิ่ม PATH ถาวรลงใน ~/.bashrc หรือ ~/.zshrc
echo 'export PATH="$HOME/.zerolang/bin:$PATH"' >> ~/.bashrc
export PATH="$HOME/.zerolang/bin:$PATH"

# ตรวจสอบการติดตั้ง
zero --version
```

### 2.2 ติดตั้ง Modulator CLI (`modulator`)
```bash
git clone https://github.com/PathGuided/modulator.git ~/PathGuided/modulator
cd ~/PathGuided/modulator
npm install --omit=peer
npm link

# ตรวจสอบความพร้อมของระบบ
modulator doctor
```

---

## 3. การเชื่อมต่อกับ Coding Agent และ `zero mcp`

### ตัวเลือก A: ใช้งานบน Antigravity CLI (`agy`)
1. สร้างและติดตั้งปลั๊กอิน Modulator สำหรับ `agy`:
   ```bash
   node ~/PathGuided/modulator/scripts/build-plugin.mjs ~/modulator-plugins
   agy plugin install ~/modulator-plugins/agy
   ```
2. เปิดบรรทัดแสดงสถานะใน `agy` (พิมพ์ครั้งเดียวในแชต `agy`):
   ```text
   /statusline node ~/.gemini/config/plugins/modulator/src/adapters/agy/status.mjs
   ```
3. เปิดโหมด `build` เพื่อให้ Finish Gate ทำงาน:
   - เปิดเฉพาะ session: `MODULATOR_ROLE=build agy`
   - หรือตั้งเป็นค่าเริ่มต้นทุกครั้ง: `modulator config set role build`

### ตัวเลือก B: ใช้งานบน Pi (`>= 1.12`) — รองรับ Isolated Self-Review & Witness เต็มรูปแบบ
```bash
npm i -g @earendil-works/pi-coding-agent
pi install git:github.com/PathGuided/modulator

# เริ่มงานในโหมด build พร้อมให้โมเดลที่สองช่วยตรวจ (witness)
pi --modulator-role build --modulator-witness provider/model
```

### ตัวเลือก C: ใช้งานบน Claude Code / Codex / OpenCode 2
ดูคำสั่งผูก Hook อัตโนมัติของแต่ละตัวได้จากโฟลเดอร์โปรเจกต์ด้วยคำสั่ง:
```bash
modulator init
```

### การเปิด `zero mcp` ให้ Agent เรียกเครื่องมือวิเคราะห์ Hex โดยตรง
เพิ่ม MCP Server ชื่อ `zerolang` ในตั้งค่า MCP ของ Coding Agent ที่ใช้งาน เพื่อให้โมเดลเรียก `zero_verify`, `zero_lint`, `zero_offset_propose`, `zero_catalog_search` ได้โดยไม่ต้องสุ่มเดาคำสั่ง shell:
```json
{
  "mcpServers": {
    "zerolang": {
      "command": "/home/antigravity/.zerolang/bin/zero",
      "args": ["mcp"]
    }
  }
}
```
*(เปลี่ยน `/home/antigravity` เป็น `$HOME` ของเครื่องที่ใช้งานจริง)*

---

## 4. การสร้างโปรเจกต์ใหม่ใน 1 คำสั่ง

ใช้สคริปต์ [init-zerolang-modulator.sh](scripts/init-zerolang-modulator.sh) เพื่อสร้างโครงสร้างโปรเจกต์ ZeroLang + Modulator `v0.2.0` พร้อมประทับ SHA-256 และอนุมัติ Trust อัตโนมัติ:

```bash
~/zerolang-modulator-blueprint/scripts/init-zerolang-modulator.sh ~/my-zero-app
cd ~/my-zero-app

# ตรวจสอบว่ากฎทั้ง 4 ข้อของ zerolang-verified-workflow@0.2.0 โหลดครบ (0 rejected)
MODULATOR_ROLE=build modulator explain --adapter agy
```

โครงสร้างไฟล์ที่ได้ในโปรเจกต์:
| ไฟล์ | สถานะ | หน้าที่ |
| --- | --- | --- |
| `spec-intent.md` | **แก้ไขได้** | เขียนรายละเอียดพฤติกรรม ขอบเขต และการตัดสินกรณีขอบ (Edge Cases) |
| `tests.json` | **แก้ไขได้** | เขียนชุดทดสอบสาธารณะ (`stdin_hex`, `stdout`, `exit`) อย่างน้อย 1 ข้อ |
| `leaf.hex` | **แก้ไขได้** | เขียนไบต์โค้ด Machine Code รูปแบบ Hex พร้อม Ruler และ Comment |
| `AGENTS.md` | **แก้ไขได้** | กติกาสั้นกระชับสำหรับบอกขั้นตอนพื้นฐานให้ Agent ตอนเริ่มงาน |
| `.modulator/pack.json` | **ล็อกด้วย SHA-256** | กฎ Runtime 4 ข้อของ Modulator (`v0.2.0`) |
| `scripts/zero-gate.mjs` | **ห้าม Agent แก้** | สคริปต์ตรวจความถูกต้องครบ 6 เงื่อนไขในคำสั่งเดียว |
| `scripts/lib/strict-json.mjs` | **ห้าม Agent แก้** | โมดูลช่วยอ่าน JSON แบบเข้มงวดที่ `scripts/zero-gate.mjs` เรียกใช้ |
| `app`, `intent.md`, `tests/public.json`, `project.json`, `current.json`, `revisions/` | **ผนึกด้วย Receipt (ห้ามแก้ตรง ๆ)** | ไฟล์ที่จัดการโดยคำสั่ง `zero write` / `zero edit` เท่านั้น |

> [!NOTE]
> ใน repo ต้นแบบนี้ `npm test` และ `npm run verify` จะรัน [check-blueprint.mjs](scripts/check-blueprint.mjs) เพื่อสร้างโปรเจกต์ใหม่จาก source ใน `HOME` ชั่วคราวและตรวจว่าไฟล์ที่ commit สร้างซ้ำได้ตรงกันแล้วจึงรัน Gate ส่วนในโปรเจกต์ที่สร้างขึ้นใหม่ (ใช้ `templates/project/package.json`) คำสั่ง `npm test` และ `npm run verify` จะรัน [zero-gate.mjs](scripts/zero-gate.mjs) โดยตรง

---

## 5. ขั้นตอนการทำงานจริงรายวัน (Daily Production Workflow)

### ขั้นที่ 1: กำหนดความต้องการ (มนุษย์ หรือ โมเดลใหญ่ Neon / Carbon)
แก้ไขเฉพาะไฟล์พัก `spec-intent.md` และ `tests.json` เช่น:
```json
{
  "cases": [
    { "name": "empty", "stdin_hex": "", "stdout": "0\n", "exit": 0 },
    { "name": "sample", "stdin_hex": "2829", "stdout": "1\n", "exit": 0 }
  ]
}
```

### ขั้นที่ 2: สั่งโมเดลลงมือสร้าง (เช่น Helium ในโหมด `build`)
สั่ง Agent ให้เขียนไบต์โค้ดลง `leaf.hex` ตาม `spec-intent.md`:
1. Agent ตรวจไบต์และจัดรูปแบบ:
   ```bash
   zero verify-leaf --file leaf.hex && zero fmt --file leaf.hex && zero lint --file leaf.hex
   ```
2. Agent เผยแพร่ (Publish) เข้าโปรเจกต์:
   ```bash
   # ครั้งแรกของโปรเจกต์ (จะล็อกเกณฑ์ intent + tests เข้ากับโปรเจกต์)
   zero write --project . --range leaf_main --leaf-file leaf.hex --intent-file spec-intent.md --tests-file tests.json

   # ครั้งถัดไปเมื่อแก้เฉพาะโค้ด leaf.hex
   zero write --project . --range leaf_main --leaf-file leaf.hex
   ```
3. Agent รัน Gate ตรวจสอบก่อนจบงาน (ถ้าลืมรัน Modulator จะบล็อก `finish` อัตโนมัติ):
   ```bash
   node scripts/zero-gate.mjs
   ```

> [!TIP]
> ในระหว่างทำงานสามารถเปิดเทอร์มินัลที่สองรัน `modulator summary --follow` เพื่อดูแบบสด ๆ ว่า Modulator ดักเตือนหรือบล็อกอะไรไปบ้าง และหลังจบ session รัน `modulator summary` เพื่อดูสรุปสถิติได้

### ขั้นที่ 3: ทดสอบเจาะระบบก่อนนำขึ้น Production (Fuzz + Witness)
ก่อนเปิด PR หรือ Merge ให้รัน 2 คำสั่งนี้เพื่อปิดช่องโหว่นอกขอบเขต Formal Proof:
```bash
# 1. สุ่มอินพุตทดสอบไบนารีจริงใน isolated guest
zero fuzz --elf app --source leaf.hex --iterations 1000 --json

# 2. (เมื่อติดตั้ง Pi) ให้โมเดลที่สองพยายามสร้างเคสเจาะตาม intent.md
modulator witness --spec intent.md --model provider/model --base HEAD~1
```

---

## 6. การแก้ปัญหาที่พบบ่อย (Troubleshooting)

> [!WARNING]
> **ข้อผิดพลาด `receipt-untrusted` (`intent.md is not the text the accepted revision recorded`)**
> - **สาเหตุ:** มีการแก้ไฟล์ `intent.md` หรือ `tests/public.json` ในโปรเจกต์โดยตรงนอกคำสั่ง `zero write` (มักเกิดเมื่อปิด Modulator ไว้)
> - **วิธีแก้:** คืนค่าไฟล์ที่ผนึกจากโฟลเดอร์ `revisions/<digest-ล่าสุด>/` กลับมา แล้วใช้ไฟล์พัก `spec-intent.md` / `tests.json` แทน:
>   ```bash
>   rev=$(jq -r '.digest | sub("^sha256:";"")' current.json)
>   cp -f "revisions/$rev/intent.md" intent.md
>   cp -f "revisions/$rev/tests/public.json" tests/public.json
>   zero receipt --project .
>   ```

- **ข้อผิดพลาด `revision-exists` ตอนรัน `zero write` ครั้งแรก:**
  เกิดจากไบต์ใน `leaf.hex` ยังเป็น 4 ไบต์เริ่มต้นเดิม (`48 89 f0 c3`) ทำให้ SHA-256 ของ `app` ซ้ำกับ revision ตั้งต้น ให้เขียนโค้ดใหม่ลง `leaf.hex` ก่อนรัน `zero write`
- **แก้ไขกฎใน `.modulator/pack.json` แล้วกฎไม่ทำงาน:**
  ทุกครั้งที่แก้ `.modulator/pack.json` ต้องประทับ digest และอนุมัติ trust ใหม่เสมอเพื่อความปลอดภัย:
  ```bash
  modulator rule digest .modulator/pack.json --write
  modulator rule validate .modulator/pack.json --repo . --adapter agy
  modulator trust approve --pack-id zerolang-verified-workflow --repo .
  ```
