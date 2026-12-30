# ผลดำเนินการ M2.1 — 29 ธันวาคม 2569

เพิ่ม implementation เฉพาะ M2.1 แล้ว แต่ **ยังไม่ผ่านเกณฑ์จบ milestone**
เพราะการทดสอบ Git/subprocess บางส่วนติด sandbox และยังไม่มี reviewed control
สำหรับ live verification ทั้งสอง profile ไม่ได้ดำเนินงาน M2.2–M2.4 หรือ M3

เริ่มจาก working tree สะอาดบน `fix/m0-1-zerolang-compatibility` ที่ SHA
`37a84755309ecd18fd7af5b9d1c69bf7f8f69ac4` แล้วสร้าง
`feature/m2-1-verification-runner` ตามข้อ 8 ปัจจุบัน HEAD ยังเดิม
ไม่มี source commit, push, merge หรือ release ไม่แก้ upstream/global config/trust

## สิ่งที่เพิ่ม

- `scripts/verify-runner.mjs`: CLI สอง profile, ผล JSON และ provisional evidence ภายนอก source
- `scripts/lib/runner-core.mjs`: validation, parser ปฏิเสธ duplicate keys และกฎตัดสินผล
- `scripts/lib/runner-io.mjs`: Git snapshot, ตรวจ bytes/modes และจำกัด child process
- `scripts/lib/runner-controls.mjs`: independent reference, tool/catalog preflight และ environment แยก
- `scripts/lib/runner-plan.mjs`: fixed plan สำหรับ blueprint/published
- `regression/fixtures/double-length/`: specification, 3 cases และ hex ที่เขียนด้วยมือ 7B/4B
- `regression/runner.test.mjs`: Stage A ทั้งสอง profile แยกกรณีย่อยและ execution-plan doubles
- `docs/m2-1-runner.md`: provisioning โดยผู้ดูแลและคำสั่งตรวจซ้ำบน WSL Host

ไฟล์เดิมทั้งหมดไม่มี diff รวม gate, pack, lock, regression เดิม และ receipt-sealed files
ไม่สร้าง reference หรืออนุมัติ baseline ให้ candidate รับรองตัวเอง

## หลักฐานที่รันจริง

เก็บ log ของรอบสุดท้ายใน `/tmp/m2-1-evidence.fomHS5/` นอก repository
นี่คือหลักฐานการพัฒนาใน sandbox ไม่ใช่ VERIFIED run จาก independent runner
และ `/tmp` ไม่ใช่พื้นที่เก็บระยะยาว

| รายการ | ผลจริง |
|---|---|
| regression เดิม | ผ่าน 36/36 ไม่มีการแก้ไฟล์ทดสอบเดิม |
| unit/fixture selection | ผ่าน 68/68, exit 0, ไม่มี skip |
| รวม regression เดิม + Runner | 133 tests: ผ่าน 109, ไม่ผ่าน 24, exit 1, ไม่มี skip |
| fixture positive 7B | verify-leaf, fmt, lint ผ่านจริง; fmt ไม่เปลี่ยน bytes |
| fixture stale 4B | verify-leaf, fmt, lint ผ่านจริง; fmt ไม่เปลี่ยน bytes |
| CLI blueprint / published | exit 2, BLOCKED/INCOMPLETE_RUN จาก Node → Git ใน sandbox |
| gate เดิม | exit 1, receipt `envelope-mismatch`: evaluator นี้ authenticate receipt ไม่ได้ |

ไม่ลดความเข้มของ assertion เพื่อซ่อน failure ทั้ง 24 ข้อ:

- T02/T38, T03 (staged/unstaged/untracked), T04 (HEAD/tracked), T05,
  T06 (symlink/gitlink), T39 (bytes/mode): รวม 22 ข้อย่อยของทั้งสอง profile
  ถูกขวางด้วย `spawnSync /usr/bin/git EPERM` ตั้งแต่สร้าง temporary Git fixture
- T40 ทั้งสอง profile: stream ไม่ได้ข้อมูลตามที่ต้องทดสอบใน environment นี้
  จึงยังพิสูจน์ output overflow แบบ live ไม่ได้ (2 ข้อ)

ผล unit/fixture ครอบคลุม T01, T07–T09, T11–T21, T34, T35, T37, T41
และ missing tracked artifact ของ T06; T01 ใช้ simulated execution steps
สำหรับทั้งสอง profile ไม่ใช่ host pass ของ ZeroLang
T10 และ ENOENT มี assertion ผ่านในรอบรวม แต่ไม่ใช้แทนผล live integration บน Host
T37 ตรวจว่าเมื่อไม่มี reference จะได้ CONTROL_MISSING ผ่าน unit test จริง
ลำดับ preflight ของ CLI ตรวจ Git identity ก่อน จึงได้ INCOMPLETE_RUN ใน sandbox นี้

## Blockers และงานตรวจต่อ

1. ต้องรันชุด Git/process tests บน WSL Host ให้ผ่านครบ โดยคง sandbox ของ Agent ไว้
2. ผู้ดูแลต้องตรวจ diff แล้วจัดทำ reference ภายนอกตาม `m2-1-runner.md`
   ต้องตรวจ runner, policy, toolchain, catalog installation และ fixtures แยกจาก candidate
3. Live runner ต้องใช้ clean committed snapshot ที่มี implementation นี้ การเปลี่ยนแปลง
   ในรอบนี้ยัง uncommitted ตามคำสั่ง จึงห้ามรับรองว่า baseline SHA มีโค้ดใหม่แล้ว
4. ตรวจ receipt authentication ของ workspace เดิมบน Host โดยไม่แก้ sealed files
   หรือ trust เพื่อบังคับให้ gate ผ่าน
5. ยังไม่ยืนยัน bootstrap/demo, full/compact, guest execution, evidence writing
   ครบวงจรกับเครื่องมือจริงและ reference ที่ผู้ดูแลตรวจแล้ว

คำสั่งตรวจซ้ำที่ทำได้ทันทีบน WSL Host:

```sh
cd ~/src/zerolang-modulator-blueprint
export PATH="$HOME/.nvm/versions/node/v24.24.0/bin:$HOME/.zerolang/bin:/usr/bin:/bin"
node --test --test-isolation=none --test-reporter=tap \
  regression/public-results.test.mjs regression/runner.test.mjs
node scripts/zero-gate.mjs
```

คำสั่ง live runner หลังผู้ดูแลจัดเตรียม clean SHA และ reference:

```sh
node scripts/verify-runner.mjs --repo "$PWD" --profile blueprint \
  --sha "$(git rev-parse HEAD)" --control blueprint-local-v1
node scripts/verify-runner.mjs --repo /absolute/path/to/published-project \
  --profile published \
  --sha "$(git -C /absolute/path/to/published-project rev-parse HEAD)" \
  --control published-local-v1
```

ไม่มีผล ACCEPTED และไม่มีหลักฐานเพียงพอให้ประกาศผ่าน M2.1 ทั้ง milestone
