# NOTE — FOCAS pitfalls

Things that will cost you a release. Two kinds, one list, because from the outside they
look the same: **the API's own written warnings**, and **traps this integration actually
fell into**. Each row carries where its evidence lives.

Companion documents:

| Document | Holds |
|---|---|
| `FOCAS_API_GUIDE.md` | the FOCAS API itself — connection, structures, enums, `EW_*`, function families |
| `PROJECT_NOTE.md` | what this repository measured, captured, implemented and left out |
| **`NOTE.md`** (this file) | pitfalls: official warnings plus integration traps |

Each entry says **[API]** when the SDK states it directly, **[GOTCHA]** when the trap was
found by this project, and gives the file and section to check.

---

## 1. Opcodes

**[API]** The SDK documents the C function signature; it never documents the function code
that goes on the wire. The code is compiled into `Fwlib.dll`. Nothing in `Fwlib64.h` tells
you `cnc_rdsvmeter` is `0x56`.

**[GOTCHA]** **An opcode that answers plausibly is more dangerous than one that answers
`EW_FUNC`.** A wrong code makes the controller run *some other function*, and nothing in the
reply says which. Signature to watch for: **the answer does not change with the arguments**.
This project's guessed tool-offset codes (`0x2c`, `0x2d`, `0x2e`, `0x2a`, `0x2b`) each
answered — identical bytes for every offset number and type, or `EW_NUMBER`/`EW_LENGTH`.
The real codes are `0x08` (both `cnc_rdtofs` and `cnc_rdtofsr`), `0x0a`, `0x0b`, `0x0d`.
→ `PROJECT_NOTE.md` §*Tool offsets*

**[GOTCHA]** `cnc_rdopmsg3` (`0xd0`) answered the `cnc_sysinfo` block — series, version,
axis count — on **every** call regardless of arguments. That is a wrong opcode, not a
decoder problem. There is no decoder for it.
→ `PROJECT_NOTE.md` §*`cnc_rdopmsg3`*

**[GOTCHA]** `0x22` was labelled `cnc_alarm` in two probe tools and the label was never
verified. The real code is `0x1a`. `0x22` belongs to some unnamed other function.
→ `PROJECT_NOTE.md` §*Alarm status and PMC alarms*

### 1.1 The `c1`/`c2` pair is per function, and it is not decoration

**[API]** Nothing states this. **[GOTCHA]** The two words in front of the function code
select a path or unit. Getting them in the wrong order is answered **`EW_PATH` (11)** — a
*path* error for a function that has no path argument — on every call.

- `pmc_rdalmmsg` is **2 / 1**. This project shipped **1 / 2** for a while: the two words
  were read off a hexdump in the wrong order. Diagnosed only by putting the vendor
  library's request and this project's request on the same controller and diffing the
  bytes: identical except the pair.
- `pmc_rdpmcrng` is **2 / 1**.
- `pmc_rdpmctitle` is **2 / 1**.
- Everything else this project issues is 1 / 1.

**[GOTCHA]** Print the request as `c1=2 c2=1 func=0x8010 args=1 10 0 0 0`, never as a
hexdump. `tools/probe-dll-opcode.py --stub` does exactly that, and it would have caught the
transposition on the day.
→ `PROJECT_NOTE.md` §*Alarm status and PMC alarms*, `FOCAS_API_GUIDE.md` §7.7

---

## 2. Connection and sessions

**[API]** A handle belongs to the **thread that allocated it**; handing the number to
another thread does not make it usable. → `FOCAS_API_GUIDE.md` §2.2

**[API]** Allocating several handles for one IP still creates **one TCP connection per
process**. If it dies, every handle to that CNC dies with it.

**[API]** A handle that is never freed leaks management memory until allocation fails
(`EW_HANDLE`). `cnc_freelibhndl` is idempotent *except* on `EW_HANDLE` — any other return
means the handle was already free.

**[API]** On Ethernet, CNC power-off leaves the socket **half-open**: the library cannot
see the disconnect until the next call times out, and after that **all** handles to that
CNC answer `EW_SOCKET`.

**[GOTCHA]** **`0x0103` is "every session is in use", not a network fault.** A controller
accepts only a handful of concurrent sessions (5 on the machine measured here). The frame
type is not in the SDK, so it is easy to report it as an opaque handshake failure — this
project did, as *"Open handshake failed"*, which sent the reader after a cable. It is now
reported as all-sessions-in-use, and every node pointed at that controller now shares one
per-device queue, so the flow only ever holds one session on it (`PROJECT_NOTE.md`
§*One poll queue per device*).
→ `PROJECT_NOTE.md` §*Controller session limits*

**[GOTCHA]** Below the session limit sits a **TCP-level** limit: past roughly 30
simultaneous connects the board stops answering `0x0103` and the connection is refused
(`ECONNREFUSED`). That one is outside the protocol.

**[GOTCHA]** **A controller that turns a session away often drops the connection instead of
replying.** Without `close`/`end` listeners that is a full-length silent hang reported as a
generic timeout, hiding the real cause.

**[GOTCHA]** **A receive timeout must destroy the socket.** A partially consumed frame
leaves the stream desynchronised; reusing that socket produces errors that look like a
different, later bug.

**[GOTCHA]** The vendor library **parses the open response body**, which is a ~360-byte
structure of capability/version words. `focas.js` reads only the frame type and discards
the body — fine for a client, but replay a short body to the DLL and
`cnc_allclibhndl3` returns `EW_PROTOCOL` without sending a single call.

**[API]** The handle's `timeout` is in **seconds**, and `0` means *wait forever*.
→ `FOCAS_API_GUIDE.md` §2.1

**[GOTCHA]** `cnc_rdgrpinfo4` with a large `num_to_read` is **refused, not clamped**: up to
103 is answered normally, from 104 the reply arrives in frame type `0x2103` carrying
`EW_PROTOCOL (-17)`. The vendor DLL quietly lowers the request to 51. The ceiling is
undocumented and no call reports it — page instead.
→ `PROJECT_NOTE.md` §*Tool life*

---

## 3. Layouts

**[API]** The library is built with **4-byte structure alignment** (`#pragma pack(4)`). A
redefined structure crossing the API boundary needs the same setting.

**[API]** **String fields carry no `'\0'` terminator** (`cnc_sysinfo`, `cnc_rdprogdir`, …).
Trim to the declared width.

**[GOTCHA]** **The C struct is not the wire.** On the wire `short` widens to a 4-byte long,
`dummy`/"not used" fields are dropped, and char arrays can be padded wider than declared.
Everything in this project that was first decoded from the header was wrong:

| Structure | Header | Wire |
|---|---|---|
| `ODBALMMSG` | 44 bytes | four `i32` header + text |
| `IODBTD` | 2 shorts + 4 longs | six longs (24 bytes) |
| `ODBPMCTITLE` | 380 bytes | **256 bytes** |
| `ODBUSEGR` | 5 fields | three longs (`datano`/`type` dropped) |
| `ODBNC` | 2 shorts + 2 longs | four longs |
| `IODBTGI4` | `short grp_no` + 6 longs | 7 longs |
| `OBDTOFS`/`IODBTO` | `datano_s, type, datano_e` header | dropped — plain 8-byte records |
| `cnc_rdspmeter` | 2 × `LOADELM` | one **8-byte** record per reading |

→ `PROJECT_NOTE.md` §*Response layouts*, `FOCAS_API_GUIDE.md` §6.2

**[GOTCHA]** **`dec` on an 8-byte value record sits at +6, not +4.** `value(i32) | … |
dec(i16)` — the word at +4 is a constant (`0x000a` on every record measured) that is *not*
the `LOADELM` unit enum. Reading `dec` at +4 produced `584 %` load readings.
→ `PROJECT_NOTE.md` §*`cnc_rdsvmeter` / `cnc_rdspmeter`*

**[GOTCHA]** **Every one of those wrong decodes is silent and plausible.** A shifted layout
yields numbers, not errors. Two were caught only by comparing against an independent read:
`registered_programs` logged `0` against a directory that holds 129 programs, and
`run_state` logged `****` while the machine was in `STaRt`.
→ `PROJECT_NOTE.md` §*Two decode faults a captured log caught*

**[GOTCHA]** **One real sample cannot pin a layout.** A shifted decode still looks
plausible — that is how `pmc_rdpmctitle` decoded "correctly" for the builder and model and
was two fields off from `prgvers` on. The method that settles it is a **byte-pattern stub**:
answer wire byte *i* with `i & 0xff`, let the real DLL decode it, dump the struct.
→ `PROJECT_NOTE.md` §*Pinning response layouts with a byte-pattern stub*

---

## 4. Calls that change the machine

**[API]** `cnc_stopophis` / `cnc_stopophis2` **stop** the CNC's own history sampling. Any
call in that family interrupts recording that other systems may depend on.

**[GOTCHA]** Several read-named functions in the history family carry that side effect:
`cnc_rdalmhistry*`, `cnc_rdophistry*`, `cnc_rdalmhisno`, `cnc_rdophisno4`, `cnc_rdomhis*`.
They are deliberately absent from this project for that reason — a poll that silently
disables the machine's operation history is not a read.
→ `PROJECT_NOTE.md` §*Tier-1/2 read set*

**[API]** `cnc_rdexecprog` **moves the execution pointer** under single-block operation. On
16/18/21, 0i-A/B/C and Power Mate i it moves then stops after the block executes; on 15,
30i, 0i-D/F and PMi-A the current block executes and it stops after the pointer moves.

**[GOTCHA]** Reading the executing program therefore perturbs it. Its opcode (`0x20`) is
captured, but the pointer behaviour has **not** been disproved on a machine that could be
watched, so this project has no decoder for it and keeps it behind an explicit
`--include-execprog` flag.
→ `PROJECT_NOTE.md` §*`cnc_rdexecprog`*

**[API]** Write functions exist for nearly everything: `cnc_wrtofs`, `cnc_wrtofsr`,
`cnc_wrzofs`, `cnc_wrparam`, `cnc_wrset`, `pmc_wrpmcrng`, `cnc_wr1tlifedata`, …

**[GOTCHA]** A wrong **write** opcode does not read the wrong value — it **changes a
machine's offsets, parameters or PMC bits**. None of the write codes is captured here, so
none is enabled. Capture first, from a machine you are allowed to change.
→ `PROJECT_NOTE.md` §*What is implemented*

**[API]** Never write PMC `F` and `X` areas, `R9000…`, `K0017…K0019` or `K0900…K0909` —
the spec forbids it.

---

## 5. Per-series differences that silently mislabel everything

**[API]** The series is identified by `cnc_sysinfo`'s `cnc_type`. A configuration field a
user typed is not evidence.

**[GOTCHA]** **Alarm bits and alarm types have three different tables** (15i / 16i family /
30i family). A 30i alarm in bits 16–31 reads as *nothing at all* through the 16-bit
`cnc_alarm` — the call answers `EW_OK` with a zero word.
→ `FOCAS_API_GUIDE.md` §4.1, §4.2

**[GOTCHA]** **`run=0` means different things.** On 16/18/21/0i/30i it means *reset*; on
15/15i it means *STOP*. Reporting "STOP" for an idle 31i is wrong. `cnc_statinfo2` shifts
the numbering again and folds automatic and manual mode into a single `aut`.
→ `FOCAS_API_GUIDE.md` §4.3

**[GOTCHA]** **`ODBST` has two shapes.** The 15/15i block is 13 shorts with
`manual`/`write`/`labelskip`/`warning`/`battery`; the 16i-family block drops those and is
14 bytes. A decoder built for the wrong one reads the wrong field *and* the wrong byte
count, and still reports something plausible.

**[GOTCHA]** `cnc_sysinfo`'s `max_axis` is the **maximum** axis count and `.axes` is the
**current** count. Reporting `axes: maxaxis` gives "32 axes" for a 5-axis machine. On
Series 15, both `max_axis[0]` and `[1]` being `'\0'` means **10 axes**, not 0.

**[GOTCHA]** **`cnc_rdaxisname` wants `data_num = 0`, not the axis count.** The vendor
library sends 0 and the controller answers; `data_num=5` on a 5-axis machine is
`EW_ATTRIB (4)`, while the library's own C-level call with 0 returns `EW_LENGTH`. The wire
form is what matters.
→ `PROJECT_NOTE.md` §*`cnc_rdaxisname` / `cnc_rdspdlname`*

**[GOTCHA]** **`cnc_rdtofs` and `cnc_rdtofsr` share an opcode but not a `type` enum.**
Measured over the four types this machine has, `range type = 3 − single type`. Resolve the
column **by label**, never by a fixed index.
→ `PROJECT_NOTE.md` §*The two forms use different type numbers*

**[GOTCHA]** **Program number width is a build-time choice** (`ONO8D`), not a runtime
argument. A 4-digit build against an 8-digit CNC answers `EW_FUNC` — which reads like
"function unavailable".

**[API]** **FS30i has two library modes** switched by `cnc_setlibopt(LIB_MODE)`: advanced
(32 axes, 8-byte real parameters, 32-bit alarm status) and traditional (8 axes, real values
converted to integers, 16-bit alarm status). Traditional mode is unavailable above 8 axes or
4 spindles.

---

## 6. Options and parameters

**[API]** `EW_NOOPT (6)` means the CNC option is not fitted. It is an **absence**, not a
fault. Tool-life management, custom macros, the program-restarting option, the work-zero
offset option and the extended driver/library licence are all separate.

**[API]** `EW_PASSWD (17)` means the data is protected by the CNC data-protection function
(16i/18i/21i, 0i-B/C, Power Mate i). Policy, not a bug.

**[API]** `7613#0=1` is required for `cnc_rdseqnum` on Series 15, and `7613#0=1` with
`7613#1=1` for `cnc_actf` and its neighbours.

**[GOTCHA]** **`7613#0=1, #1=0, #2=1` on Series 15 answers no error and invalid data.** The
worst possible failure: nothing to detect at the transport layer.

**[GOTCHA]** **The offset unit is not fixed.** `cnc_rdtofs`' unit comes from parameters
(`6007`/`6004`/`6002` on 15/15i, `1004` on 16i family, `5042` on 0i-D/F and 30i) and
`cnc_rdzofs`' decimals from `cnc_getfigure`. The same raw integer is different millimetres
on different machines. This project takes **parameter 5001 bit 0** (0 = mm, 1 = inch) and
reports an unknown unit rather than a wrong one.
→ `PROJECT_NOTE.md` §*Tool offset unit*

**[GOTCHA]** **`cnc_rdzofsinfo` reports a count, and offsets are numbered `0..n-1`.** Offset
`0` is the external work zero; `1..6` are G54–G59. Looping `1..n` drops offset 0 and
requests one number too many (`EW_NUMBER`).
→ `PROJECT_NOTE.md` §*Work zero offsets*

**[GOTCHA]** **`cnc_rdmacro`'s second argument is an END number**, so `(n, n)` is the single
read. `(100, 10)` is a malformed frame. `dec_val = -1` is the "vacant" marker, not a value.
→ `PROJECT_NOTE.md` §*`cnc_rdmacro`*

**[GOTCHA]** **`pmc_rdpmcrng`'s `data_type` is `FwSymbol.h`'s enum** (0 byte / 1 word /
2 long), which is not the numbering implied by the `length` formula's prose. And
`s_number`/`e_number` are **byte addresses at every width**, so the same byte range read at
all three widths returns the same number of bytes. **Bit reads return one byte per bit.**
→ `PROJECT_NOTE.md` §*`pmc_rdpmcrng`*

**[GOTCHA]** **`cnc_gettimer` needs two calls.** Date and time are separate `type`s, and the
half you did not ask for is never filled — reading one type twice returns stale bytes from
the other (the hour came back as `8269` in an early version).
→ `PROJECT_NOTE.md` §*`cnc_gettimer`*

---

## 7. Reading a value that is legitimately alarming

**[GOTCHA]** **Load meter values are signed** — a regenerating axis reads negative. Taking
the raw value without handling the sign reports a large positive load on a braking axis.

**[GOTCHA]** **Loads are not clamped to 100 %.** 122 % and 241 % were measured during a cut.
Do not treat `> 100` as a fault.

**[GOTCHA]** **`ValueRangeN` / `EW_ATTRIB` is not always an error to investigate** —
`cnc_rdaxisdata` accepts at most 4 data kinds per call and answers `EW_ATTRIB` beyond that.

**[API]** `cnc_rdaxisdata`'s `cls=4` (selected spindle) and `cls=5` (speed) always read one
axis, and answer length 0 when there is no selected spindle.

---

## 8. What this project's tooling assumes

**[GOTCHA]** **Every probe in `tools/` must stay read-only.** They run against production
machines. No write, no reset, no clear, no mode change — including "harmless" ones.

**[GOTCHA]** **A capture needs a control call.** `tools/probe-dll-opcode.py` runs
`cnc_rdsvmeter` first because its opcode (`0x56`) is already known: a capture that does not
show `0x56` is lying about which bytes carry the opcode, and the rest of its output is
worthless.

**[GOTCHA]** **The vendor DLL answers `EW_NODLL (-15)` unless the series drivers are
preloaded by absolute path.** It looks them up by bare name, and a bare name does not search
`AddDllDirectory` paths.

**[GOTCHA]** `cnc_rdexecprog` faults **inside the DLL** under stub mode (an access
violation, not a catchable exception), so `probe-dll-opcode.py` skips it there.

---

## 9. The short version

If you remember five things:

1. **Capture the opcode and the `c1`/`c2` pair; never guess either.** `EW_PATH` is the
   signature of a swapped pair.
2. **The wire is not the C struct.** Decode from captured bytes, and pin the layout with a
   byte-pattern stub — one sample is not proof.
3. **A plausible number is not a correct number.** Compare against an independent read.
4. **The CNC's `cnc_type` picks every enum.** Alarm bits, run modes, and offset types all
   differ per series.
5. **`EW_NOOPT` and `EW_PASSWD` are absences, not faults.** Do not let them abort a poll.
