# คู่มือ Verification Runner และแนวทางเริ่มใช้งาน Local Pilot (M2.3)

เอกสารนี้เป็นคู่มือภาษาไทยสำหรับการเตรียมเครื่อง การตรวจสอบความถูกต้องของโค้ดด้วย `verify-runner`, `verify-evidence`, และ `acceptance-gate` รวมถึงตัวอย่างงานจำลองสำหรับ Local Pilot ในขอบเขต M2

> **สถานะเอกสาร:** คำสั่ง `verify-runner`, `verify-evidence`, และ `acceptance-gate` ในคู่มือนี้ซ้อมจริงบน Host แล้วที่ `main` SHA `79ffeea1c6d54b8d3e1d7adedcf85fce39c19804`

---

## 1. ขอบเขต Pilot และผู้ใช้งาน

- **ผู้ใช้งานเป้าหมาย:** เจ้าของโปรเจกต์และผู้รีวิวที่ต้องการประเมิน Local Pilot บนสภาพแวดล้อม WSL/Linux (`ubuntu-24.04` / `linux-x64`)
- **สิ่งที่ครอบคลุม:** การตรวจ blueprint ที่เจ้าของไว้วางใจแล้วในระดับ `VERIFIED` / `LOCAL_ONLY`
- **สิ่งที่ไม่ครอบคลุม:**
  - ไม่รับรองโปรเจกต์โปรไฟล์ `published` (ปิดด้วย `BLOCKED` / `EVALUATOR_UNAVAILABLE` exit `2`)
  - ไม่ใช่สิทธิ์อนุมัติ merge (`acceptance-gate --target merge` คืน `BLOCKED` / `CI_REQUIRED` exit `2` ใน M2.3)
  - ไม่ใช้แทน trusted CI หรือการรับรองระดับ production ใน M3

### ขอบเขตของ Advisory CI

Workflow `.github/workflows/advisory-regression.yml` รันเฉพาะชุด `regression/*.test.mjs` แบบ offline บน `ubuntu-24.04` ด้วยสิทธิ์ `contents: read` เท่านั้น ไม่มี `npm`, `zero`, `modulator` หรือกุญแจรับรอง ผลจาก CI ชุดนี้เป็น **สัญญาณช่วยรีวิว (advisory)** เท่านั้น ห้ามอ้างเป็น `VERIFIED/LOCAL_ONLY`, `ACCEPTED`, หรือผลผ่านของ `published`

---

## 2. การตรวจสภาพแวดล้อมก่อนเริ่ม (Preflight)

ใช้ placeholder `/home/USER`, `<control-id>`, `<run-id>`, `<commit-oid>` แทนค่าจริงในเครื่องเสมอ

```bash
# 1. ตรวจเวอร์ชันเครื่องมือหลัก (อ้างอิง toolchain.lock.json)
node -v          # ต้องเป็น v24.24.0
npm -v           # ต้องเป็น 11.21.3
zero --version   # ต้องเป็น zero 0.20.0 (linux-x86_64)
uname -sm        # Linux x86_64

# 2. ตรวจสถานะ Git และ SHA เต็มของ repo เป้าหมาย
cd /home/USER/src/zerolang-modulator-blueprint
git status --porcelain=v1 --untracked-files=all   # ต้องว่าง (clean)
git rev-parse HEAD                                # <commit-oid> 40 hex

# 3. ตรวจ controls ที่ลงทะเบียนและที่เก็บหลักฐานจาก registry (อ่านอย่างเดียว)
cat /home/USER/.config/zero-blueprint/registry.json
ls -la /home/USER/.config/zero-blueprint/controls/<control-id>/reference.json
```

---

## 3. ตัวอย่างครบหนึ่งงาน: `double-length` ในโฟลเดอร์ชั่วคราว

ตัวอย่างนี้สาธิตการทำงานของ agent ในโปรเจกต์ demo ชั่วคราวใต้ `/tmp` ตั้งแต่รับโจทย์จนถึงตรวจผล เพื่อแยกความเข้าใจระหว่าง **demo SHA** กับ **source SHA** ของ blueprint repo:

- **source SHA (`<commit-oid>`):** commit ของ `zerolang-modulator-blueprint` ที่ `verify-runner` ตรวจความครบถ้วนของเครื่องมือและสคริปต์
- **demo SHA:** commit ภายใน workspace ชั่วคราวของโจทย์ `double-length` ที่ถูกสร้างระหว่างรัน ไม่ใช่ source SHA ของโปรเจกต์หลัก และ **ไม่รับรองโปรเจกต์ `published` ของผู้ใช้**

### Prompt ตัวอย่างสำหรับสั่ง Agent

> "สร้างโปรแกรม `double-length` ใน `$DEMO_DIR` (พาธเดียวกับขั้นตอนด้านล่าง) ที่รับไบต์จาก stdin แล้วพิมพ์ผลคูณสองของความยาวไบต์เป็นเลขฐานสิบตามด้วยขึ้นบรรทัดใหม่ แก้เฉพาะ `spec-intent.md`, `tests.json` (กรณี `empty`, `ascii`, `thai`) และ `leaf.hex` ห้ามใช้คอมไพเลอร์สร้าง machine code จากนั้นรัน `zero verify-leaf`, `zero fmt`, `zero lint`, `zero write`, และ `node scripts/zero-gate.mjs`"

### ขั้นตอนซ้อมในโฟลเดอร์ชั่วคราว

> **คำเตือนก่อนรัน `init-zerolang-modulator.sh`:** สคริปต์นี้ไม่รับ directory ที่มีอยู่แล้ว (ต้องส่งพาธลูกที่ยังไม่มีอยู่จริง) ให้ตั้ง `export MODULATOR_STATE_DIR="$DEMO_ROOT/state"` และสร้างโฟลเดอร์ด้วย `mkdir -m 700` ก่อนรัน init เพื่อไม่ให้แตะ trust store จริงใน `/home/USER/.local/state/modulator/` (ผู้รีวิวยืนยันแล้วว่า trust store จริงไม่เปลี่ยน)

```bash
# เตรียมโฟลเดอร์รากชั่วคราว แยก MODULATOR_STATE_DIR และชี้ DEMO_DIR ไปยังพาธลูกที่ยังไม่ถูกสร้าง
DEMO_ROOT="$(mktemp -d /tmp/pilot-demo-XXXXXX)"
mkdir -m 700 "$DEMO_ROOT/state"
export MODULATOR_STATE_DIR="$DEMO_ROOT/state"
DEMO_DIR="$DEMO_ROOT/demo"
bash /home/USER/src/zerolang-modulator-blueprint/scripts/init-zerolang-modulator.sh "$DEMO_DIR"
cd "$DEMO_DIR"

# หมายเหตุ: ก่อนรัน zero write ตัว gate (node scripts/zero-gate.mjs) จะปฏิเสธโปรเจกต์ใหม่ ซึ่งเป็นพฤติกรรมที่ถูกต้อง

# ให้ agent แก้ spec-intent.md, tests.json, leaf.hex ให้ตรงงานก่อน ถ้าข้ามขั้นนี้ zero write จะคืน revision-exists
# ตัวอย่างที่ผ่านแล้วอยู่ใน regression/fixtures/double-length/ ของ repo หลัก
zero verify-leaf --file leaf.hex
zero fmt --file leaf.hex
zero lint --file leaf.hex
zero write --project . --range leaf_main --leaf-file leaf.hex --intent-file spec-intent.md --tests-file tests.json

# ตรวจ diff และไฟล์ที่เพิ่งสร้าง (git diff ไม่แสดง revisions/<id>/ ที่เพิ่งสร้าง ให้ใช้ git status --short ร่วมด้วย)
git status --short
git diff
node scripts/zero-gate.mjs
# ผลที่คาดของ gate ต้องมี: "ok":true, "recorded_cases":3, "receipt":"verified"

# เมื่อซ้อมเสร็จ ให้ลบโฟลเดอร์ชั่วคราว (trust store จริงไม่ถูกแก้ไข)
cd /
unset MODULATOR_STATE_DIR
rm -rf "$DEMO_ROOT"
```

ผลทดสอบสาธารณะ (`tests.json`) ที่ควรตรวจครบ 3 กรณี:
- `empty` (`""` -> `"0\n"`, exit `0`)
- `ascii` (`"6162"` -> `"4\n"`, exit `0`)
- `thai` (`"e0b881"` -> `"6\n"`, exit `0`)

---

## 4. คำสั่งตรวจสอบบน WSL (Regression → Runner → Verifier → Gate)

```bash
cd /home/USER/src/zerolang-modulator-blueprint

# 1. รันชุด offline regression ทั้งหมด (ไม่ pipe ตัวคำสั่งเพื่อรักษา exit code)
node --test --test-isolation=none --test-reporter=tap regression/*.test.mjs > /tmp/regression.tap
echo "regression exit=$?"
tail -n 10 /tmp/regression.tap

# 2. รันการตรวจ rebuild ของ blueprint
npm test
echo "npm test exit=$?"

# 3. [สำหรับผู้รีวิวเมื่อมี controls จริง] รัน verify-runner
#    หมายเหตุ: หาก stdout ว่างให้ถือว่าไม่ผ่านแม้ exit code เป็น 0
node /home/USER/src/zerolang-modulator-blueprint/scripts/verify-runner.mjs \
  --repo /home/USER/src/zerolang-modulator-blueprint \
  --profile blueprint \
  --sha <commit-oid> \
  --control <control-id>
echo "runner exit=$?"

# 4. [สำหรับผู้รีวิวเมื่อมี controls จริง] นำ <run-id> ที่ได้มารัน verify-evidence
#    หมายเหตุ: หาก stdout ว่างให้ถือว่าไม่ผ่านแม้ exit code เป็น 0
node /home/USER/src/zerolang-modulator-blueprint/scripts/verify-evidence.mjs \
  --run-id <run-id> \
  --repo /home/USER/src/zerolang-modulator-blueprint \
  --profile blueprint \
  --sha <commit-oid> \
  --control <control-id>
echo "verifier exit=$?"

# 5. [สำหรับผู้รีวิวเมื่อมี controls จริง] รัน acceptance-gate สำหรับ --target merge
node /home/USER/src/zerolang-modulator-blueprint/scripts/acceptance-gate.mjs \
  --repo /home/USER/src/zerolang-modulator-blueprint \
  --profile blueprint \
  --sha <commit-oid> \
  --control <control-id> \
  --run-id <run-id> \
  --target merge
echo "gate exit=$?"
```

### ตัวอย่างการอ่านผล JSON และ Exit Code

- `verify-runner` และ `verify-evidence` เมื่อผ่านจะพิมพ์ JSON 6 ฟิลด์ (1 บรรทัด) และ exit `0`:

```json
{"schema_version":1,"run_id":"<run-id>","verdict":"VERIFIED","reason":"LOCAL_ONLY","exit_code":0,"evidence_relpath":"<run-id>/manifest.json"}
```

- `acceptance-gate` ใน M2.3 เมื่อหลักฐาน local ผ่านครบ จะคืน `BLOCKED` / `CI_REQUIRED` (exit `2`) เสมอ เพราะยังไม่มี trusted CI provider ใน M2.3:

```json
{"schema_version":1,"run_id":"<run-id>","verdict":"BLOCKED","reason":"CI_REQUIRED","exit_code":2,"evidence_relpath":"<run-id>/manifest.json"}
```

- **ความหมายของ Exit Code:**
  - `0` — `VERIFIED` (สำหรับ runner/verifier) หรือ `ACCEPTED` (เฉพาะ pure policy simulation ใน unit test; production CLI ใน M2.3 จะไม่คืน `0`)
  - `1` — `REJECTED` (หลักฐาน/SHA/context ไม่ตรง หรือการตรวจล้มเหลว)
  - `2` — `BLOCKED` (ขาด prerequisite, controls drift, ไม่มี trusted CI, หรือ evaluator ปิด)
  - `64` — `USAGE` (`INVALID_ARGUMENT` รูปแบบ flag หรืออาร์กิวเมนต์ไม่ถูกต้อง)
- **ตำแหน่งหลักฐาน:** `<evidence_root>/<run-id>/manifest.json` และไฟล์ประกอบใน `<evidence_root>/<run-id>/` (ดู `evidence_root` จาก `registry.json`)

---

## 5. ตารางแก้ปัญหา (ห้ามแก้หลักฐานเดิมหรือข้ามการตรวจ)

| อาการ / Reason (Exit) | วิธีตรวจ | วิธีแก้ | จุดที่ต้องรันใหม่ |
|---|---|---|---|
| **ไฟล์ค้างก่อนเริ่ม / Dirty source** (`DIRTY_SOURCE`, exit `2`) | `git status --porcelain=v1 --untracked-files=all` | commit หรือย้ายไฟล์ที่ยังไม่บันทึกออกจาก repo ก่อนเริ่มรัน | `verify-runner` → `verify-evidence` → `acceptance-gate` |
| **ไฟล์หรือ HEAD เปลี่ยนระหว่างรัน** (`INPUT_CHANGED`, exit `1`) | ตรวจ `git status` และ `git rev-parse HEAD` เทียบก่อน/หลังรัน | ห้ามแก้ไฟล์หรือเปลี่ยน commit ระหว่างรัน runner; ตรวจสถานะให้สะอาดแล้วรันใหม่ | `verify-runner` → `verify-evidence` → `acceptance-gate` |
| **SHA เปลี่ยน** (`SHA_MISMATCH`, exit `1`) | เทียบ `--sha` กับ `git rev-parse HEAD` และ `manifest.source.commit_oid` | ใช้ `--sha` ที่ตรงกับ commit ที่ต้องการตรวจ หรือรัน runner ใหม่บน commit ใหม่ | `verify-runner` → `verify-evidence` → `acceptance-gate` |
| **Controls ขาด/เพี้ยน** (`CONTROL_MISSING` / `CONTROL_DRIFT`, exit `2`) | ตรวจ `registry.json` และ SHA-256 ของไฟล์ใน `files` / `runner_files` (รวม `scripts/acceptance-gate.mjs`) | ให้เจ้าของรีวิวและติดตั้ง controls รุ่นที่ตรงกับ commit ปัจจุบัน | `verify-runner` → `verify-evidence` → `acceptance-gate` |
| **Catalog / Guest setup** (`CATALOG_UNAVAILABLE` / `GUEST_SETUP`, exit `2`) | ตรวจสิทธิ์ directory chain (ต้องเป็น `0700`/`0755` ไม่ใช่ `0777` หรือ symlink) และ `zero catalog` | แก้สิทธิ์/โครงสร้าง catalog บน host ให้ตรง `reference.json` | `verify-runner` → `verify-evidence` |
| **หลักฐานขาด/ผิด** (`EVIDENCE_INCOMPLETE` exit `2` / `EVIDENCE_MISMATCH` exit `1`) | ตรวจ `<evidence_root>/<run-id>/manifest.json` และ log ของขั้นตอนที่ตก | ห้ามแก้ไฟล์หลักฐานเดิม; เก็บรอบเสียไว้แล้วสั่งรันรอบใหม่ด้วย `<run-id>` ใหม่ | `verify-runner` → `verify-evidence` → `acceptance-gate` |
| **Gate ตกเฉพาะใน sandbox ของ agent** (`Hex lint failed` ทั้งที่ JSON เป็น `lint-clean`, catalog untrusted หรือ `setup 0`) | รัน `node scripts/zero-gate.mjs` บน Host ใน commit เดียวกัน | สั่งให้ agent ขอสิทธิ์รัน `npm test` และ `git` นอก sandbox รายคำสั่ง หรือรัน gate บน Host เอง; ห้ามคัดลอก catalog ไปที่อื่นเพื่อเลี่ยงการตรวจ; Stop hook ปฏิเสธได้ไม่เกิน 3 ครั้งต่อ session และไม่ขอตรวจใหม่เมื่อ HEAD เปลี่ยนโดยเนื้อหาเท่าเดิม จึงต้องรัน gate บน SHA สุดท้ายเองก่อนรับงาน | gate บน Host → `verify-runner` |
| **`published` ปิด** (`EVALUATOR_UNAVAILABLE`, exit `2`) | ตรวจ `--profile` ที่ส่งเข้าคำสั่ง | ขอบเขต M2.3 ปิด `published` ตาม ADR 0001; ใช้ `blueprint` สำหรับ Local Pilot เท่านั้น | ไม่รันต่อใน M2; รอ M3 |
| **Incomplete verification** (`INCOMPLETE_RUN` exit `2` / live hook warning) | ตรวจ timeout, process ที่ค้าง, หรือคำเตือนจาก live session | แก้สาเหตุที่ทำให้งานค้าง/หมดเวลา หรือให้ผู้รีวิวตรวจและปิดคำเตือนพร้อมหลักฐาน | `verify-runner` รอบใหม่ |

---

## 6. วิธีหยุดงาน, เชื่อม Corrective Run และแบบบันทึกปัญหา

เมื่อพบรอบที่ `REJECTED` หรือ `BLOCKED` โดยไม่คาดคิด:
1. **หยุดทันที** ห้ามลบหรือแก้ไขไฟล์ใน `<evidence_root>/<failed-run-id>/`
2. บันทึก `<failed-run-id>`, `verdict`, `reason`, `exit_code`, และ `<commit-oid>` ลงในแบบบันทึกด้านล่าง
3. แก้ไขต้นเหตุในซอร์สหรือสภาพแวดล้อม (สร้าง commit ใหม่หากแก้โค้ด)
4. รัน `verify-runner` ใหม่เพื่อรับ `<new-run-id>` แล้วบันทึกความเชื่อมโยง `failed-run-id -> new-run-id` ในรายงานส่งเจ้าของตัดสินใจ

### แบบบันทึกปัญหา Pilot

```markdown
- วันที่/เวลา (UTC):
- งานที่ทำ / โปรไฟล์:
- Commit SHA (<commit-oid>):
- Run ID ที่พบปัญหา (<failed-run-id>):
- ขั้นที่ติด / Verdict / Reason / Exit:
- ผลที่คาด vs ผลที่เกิดจริง:
- จำนวนครั้งที่ลอง:
- วิธีแก้ไขและ Run ID รอบแก้ไข (<new-run-id>):
- การตัดสินใจของเจ้าของ:
```

---

## 7. ตาราง Reason ของ `acceptance-gate` และ `acceptance-policy`

| ลำดับ | Verdict | Reason | Exit | ความหมายโดยย่อ |
|---|---|---|---|---|
| 1 | `USAGE` | `INVALID_ARGUMENT` | `64` | Flag ไม่ครบ, ซ้ำ, เกิน, `--target` ไม่ใช่ `merge`, หรือรูปแบบ SHA/UUID/path ผิด |
| 2 | `REJECTED` | `SHA_MISMATCH` | `1` | Commit SHA ของ subject, local evidence, CI observation, หรือ revalidation ไม่ตรงกัน |
| 3 | `REJECTED` | `CONTEXT_MISMATCH` | `1` | `policy_digest`, `controls_digest`, `toolchain_digest`, `repo_id`, หรือ `profile` ไม่ตรง |
| 3 | `REJECTED` | `UNTRUSTED_PRODUCER` | `1` | `producer_kind` ไม่ถูกต้อง หรือ `workflow_id` ไม่อยู่ใน `permitted_workflows` |
| 4 | `REJECTED` | `EVIDENCE_MISMATCH` | `1` | หลักฐานขัดแย้งกันเองหรือ verifier ปฏิเสธความถูกต้องของไฟล์ |
| 4 | `BLOCKED` | `EVIDENCE_INCOMPLETE` | `2` | ไม่มีหลักฐาน local/CI หรือ run ที่ `success` ไม่มี `manifest_digest` |
| 5 | `BLOCKED` | `CI_REQUIRED` | `2` | Local verification ผ่านแล้ว แต่ไม่มี trusted CI (ผลสูงสุดของ M2.3 production CLI) |
| 6 | `BLOCKED` | `CI_HISTORY_INCOMPLETE` | `2` | Pagination ไม่ครบ, generation ขาดช่วง/ซ้ำ, run หาย, `unknown`, หรือ fence เปลี่ยน |
| 7 | `BLOCKED` | `CI_PENDING` | `2` | Run ล่าสุดยัง `queued` หรือ `in_progress` |
| 7 | `BLOCKED` | `CI_RUN_BLOCKED` | `2` | Run ล่าสุดถูก `cancelled`, `timed_out`, หรือ `setup_blocked` |
| 8 | `REJECTED` | `LATEST_RUN_FAILED` | `1` | Run ที่ generation สูงสุดจบด้วย `failure` (แม้รอบเก่าเคยผ่าน) |
| 9 | `BLOCKED` | `BASELINE_REQUIRED` | `2` | ยังไม่มี `approved_baseline_digest` หรือไม่ตรงกับ run ล่าสุด |
| 10 | `REJECTED` | `REVIEW_REJECTED` | `1` | มีผลรีวิวล่าสุดที่ตรงรอบรันตัดสิน `rejected` |
| 10 | `BLOCKED` | `REVIEW_REQUIRED` | `2` | ขาดผลรีวิวที่ตรงรอบรัน, quorum ไม่ครบ, ถูกถอน, หรือมี live warning ที่ยังไม่ปิด |
| 12 | `ACCEPTED` | `POLICY_SATISFIED` | `0` | ผ่านทุกเงื่อนไข (ใช้ใน pure policy simulation ของ unit test เท่านั้นใน M2.3) |
| — | `BLOCKED` | `POLICY_UNAVAILABLE` | `2` | Input/schema ผิดรูป, exception ภายใน, หรือ production guard ป้องกันผลที่ผิดสัญญา |
| — | `BLOCKED` | `CONTROL_DRIFT` | `2` | ไฟล์ควบคุมหรือ self-pin (รวม `scripts/acceptance-gate.mjs`) ไม่ตรงกับ controls |
| — | `BLOCKED` | `EVALUATOR_UNAVAILABLE` | `2` | โปรไฟล์ `published` ปิดใช้งานใน M2 ตาม ADR 0001 |
