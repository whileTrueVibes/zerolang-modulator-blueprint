# ZeroLang + Modulator Blueprint (`v0.2.0`)

ชุดต้นแบบพร้อมใช้งานจริงสำหรับเชื่อม **[ZeroLang (`zero`)](https://zerolang.ai/)** เข้ากับ **[PathGuided Modulator (`@pathguided/modulator`)](https://github.com/PathGuided/modulator)** เพื่อให้ Coding Agent (แม้เป็นโมเดลขนาดเล็ก/ความเร็วสูง เช่น Gemini Helium หรือ Flash) เขียนไบต์โค้ดระดับ Machine Code (x86-64 / AArch64 / WebAssembly) ได้อย่างปลอดภัย ผ่านการพิสูจน์ทางคณิตศาสตร์ และไม่หลุดขั้นตอน

## เอกสารและข้อมูลใน Repository นี้

- **[GUIDE-TH.md](GUIDE-TH.md)** — คู่มือติดตั้งและใช้งานจริงฉบับสมบูรณ์ (สถาปัตยกรรม 4 ชั้น, วิธีผูกกับ `agy` / `pi` / `claude-code` / `codex`, การเปิด `zero mcp`, ขั้นตอนทำงานรายวัน และการแก้ปัญหา)
- **[.modulator/pack.json](.modulator/pack.json)** — กฎ Runtime `zerolang-verified-workflow@0.2.0` (ผ่าน `modulator rule validate` ครบทั้ง `agy`, `pi`, `dsh`, `opencode2`, `claude-code`, `codex`)
- **[scripts/zero-gate.mjs](scripts/zero-gate.mjs)** — Atomic Verification Gate ตรวจ 6 เงื่อนไขในคำสั่งเดียว (`intent.md`, `zero lint`, ความตรงกันของ `leaf.hex` กับ `app`, `zero verify --full`, `zero test` >= 1 เคส, และ `zero receipt`)
- **[scripts/init-zerolang-modulator.sh](scripts/init-zerolang-modulator.sh)** — สคริปต์สร้างโปรเจกต์ ZeroLang + Modulator ใหม่พร้อมอนุมัติ SHA-256 trust ในคำสั่งเดียว
- **[AGENTS.md](AGENTS.md)** — กติกาตั้งต้นขนาดกระชับสำหรับ Coding Agent
- **[benchmark/REPORT-TH.md](benchmark/REPORT-TH.md)** — รายงานผลการทดลอง A/B จริงบนโมเดลเล็ก (`flash_lite`) ในโจทย์ `paren_depth_unquoted` (`0/16` Vanilla vs `16/16` Modulator) พร้อมสคริปต์ตรวจ [benchmark/grade-paren-depth.py](benchmark/grade-paren-depth.py)

## Quickstart (เริ่มต้นสร้างโปรเจกต์ใหม่ใน 1 คำสั่ง)

```bash
# 1. ติดตั้ง ZeroLang และ Modulator (ทำครั้งเดียวต่อเครื่อง; ต้องมี Node.js >= 22.19)
curl -fsSL https://zerolang.ai/install.sh | sh
export PATH="$HOME/.zerolang/bin:$PATH"

git clone https://github.com/PathGuided/modulator.git ~/PathGuided/modulator
(cd ~/PathGuided/modulator && npm install --omit=peer && npm link)

# 2. สร้างโปรเจกต์ใหม่จาก Blueprint นี้
./scripts/init-zerolang-modulator.sh ~/my-zero-app
cd ~/my-zero-app

# 3. รันตรวจความสมบูรณ์ของโปรเจกต์ตั้งต้น
npm test
```

อ่านขั้นตอนการเชื่อมปลั๊กอินเข้ากับ Coding Agent และลำดับการทำงานเต็มรูปแบบต่อได้ที่ **[GUIDE-TH.md](GUIDE-TH.md)**
