# Project notes — FOCAS integration record

The measured record of this repository's FOCAS integration: which opcodes were captured,
what each response layout actually is on the wire, what is implemented, and what was
deliberately left out.

These are **memos, not specifications**. Every number was measured on the machine named
next to it — re-measure before relying on it for a different controller. Where a layout is
still open, the text says so; do not implement from a note that says "not measured".

Companion documents:

| Document | Holds |
|---|---|
| `FOCAS_API_GUIDE.md` | the FOCAS API itself — connection, structures, enums, `EW_*`, function families |
| **`PROJECT_NOTE.md`** (this file) | what this repository measured, captured, implemented and left out |
| `NOTE.md` | pitfalls: official warnings plus integration traps, each with its evidence |

Everything below is read-only measurement or a decode decision. No write, reset, clear or
mode-change call appears anywhere in this repository's probe set, and the few write
functions the SDK offers are deliberately unimplemented (see *Tool offsets*).

---

## Controller session limits

Measured 2026-09-23 against the 31i at `192.168.100.128:8193` (cnc_type `31`, series `G11Z`,
maxaxis 32, 3 servo axes, 1 spindle).

**A controller accepts a limited number of concurrent FOCAS sessions — 5 here.** The 6th is
answered with frame type `0x0103` in place of the usual open response `0x0102`. The frame
type is not documented in the SDK, so the node reports it as it is:

```
Open refused by controller — every FOCAS session is in use
  (ftype 0x0103, bytes=18, head=a0 a0 a0 a0 00 03 01 03 00 08 00 00 00 02 00 00)
```

**Below that sits a TCP-level limit.** Past roughly 30 simultaneous connects the board stops
answering `0x0103` at all and the connection itself is refused (`ECONNREFUSED` on the local
side). That one is outside the FOCAS protocol and nothing at this layer can work around it.

Both are transient — a single poll fired immediately after a 50-connect storm succeeds.

Fan-out: N nodes pointing at **one** controller, all triggered at once, `All Data`:

| nodes | result |
|-------|--------|
| 4 / 6 / 10 | all succeed |
| 20 | 15 ok — 5 refused (`0x0103`) |
| 30 | 25 ok — 4 `ECONNREFUSED`, 1 refused |
| 50 | 25 ok — 23 `ECONNREFUSED`, 2 refused |

Client-side cost with **one node per device** (measured against a local stub that answers the
open/close handshake and every variable request but caps nothing, so the controller's own
limits stay out of the way):

| nodes | result |
|-------|--------|
| 50 | 50/50 in 0.17s |
| 100 | 100/100 in 0.29s |
| 200 | 200/200 in 0.51s |

Roughly linear, nothing refused — the Node side is not the constraint, the controller is.
Wall-clock for a real fan-out is the slowest device rather than the sum, because each node
polls its own device in parallel.

To isolate the client side again, run a stub FOCAS answerer on localhost and point N nodes at
it. `tools/verify-node-sessions.js` probes the real limit and guards the refusal path.

**Where the limit is absorbed:** the poll queue lives on the config node, which holds the
`host`/`port` pair, so it is **one queue per device** (see the next section). A controller
therefore only ever sees one session from this flow, whatever the limit happens to be on that
model — the 5 above is a measurement on one 31i, not a protocol constant.

---

## One poll queue per device, not per node — 2026-12-08

The queue used to live in `FanucFocasNode`, so it serialised a **node's** own polls: two nodes
pointed at the same controller still opened two sessions at once and could collide.

It now lives in `FanucConfigNode` (`_chain` + `run()`), which is the object that owns
`host`/`port` — so **one queue per device**, not one globally. Forty controllers are forty
independent queues that never see each other, and a fan-out across devices still costs the
slowest device rather than the sum.

Within one device the polls now run one after another: N nodes firing on the same inject take
the **sum** of their poll durations instead of the longest. That is the deliberate trade — the
slot limit is what made the parallel case fail, and `0x0103` is the symptom. Size the inject
interval against that one device's summed polls.

Guarded offline by `tools/verify-node-queue-offline.js` §1: two nodes on one config, fired at
once, must never have more than one session in flight.

**Still open:** two *config nodes* pointed at the same `host:port` would still be two queues.
A per-process map keyed by `host:port` would close that, and it is not done because the
deployment is one config per device.

---

## Deferred: bounded queue

The queue is still a plain promise chain, so a device whose poll outlasts the inject interval
accumulates messages without limit — memory, plus a latency that keeps growing. Now that it is
per device rather than per node, one sick device also delays every other node pointed at it.

It bites when a device is sick (see the poll deadline below: without it one round can cost
330 s) or the inject is faster than a poll. The measured `All Data` round is **1378–1463 ms**
on `10.192.233.196` (31i, 2026-12-04, `tools/time-all-data.js`, 66 reads) — an earlier note in
this file quoted ~130 ms, and that number predates the tier-1/2 fields.

**The change:** bound the queue and drop stale messages, or coalesce duplicates so only the
newest pending request survives. Dropped messages still need their `done()` called, or the
upstream node waits forever — pick that semantics deliberately.

---

## Poll deadline: 30 s per round — 2026-12-08

`All Data` is 66 sequential reads, and each read carries its own 5 s receive timeout
(`focas.js`'s `_recv`). A controller that answers nothing therefore bounds one round at
**330 s**, with the device's queue held for those five minutes and every other node on that
device waiting behind it — or, for `pmc_read` with its 128-address cap, **640 s**. Nothing
else in the node can bound that.

Two exits, one reason string:

- **`all` degrades.** `fnAll`'s `read(key, fn)` checks the budget before starting each read;
past it the field is `null`, `errors[key] = { error: 'poll deadline exceeded' }`, and the same
reason goes to the node log through the usual `log(key, err)` path.
- **A looping single-value selector raises.** `tool_life` (paging and the per-group geometry
read), `axes_data: all`, `parameters`, `macro`, `pmc_read` and `work_zero_offsets` check the
runtime before each iteration and throw the same reason. Half a compensation table or part of
a parameter map would be worse than no answer, so those keep their `raises` behaviour.

**No `code`** on either — the contract already says a failure that is not a CNC status carries
no code, and this is not one.

The comparison uses `performance.now()`, not `Date.now()`: an NTP step on an industrial PC
would otherwise turn a 30 s budget into instant or infinite.

**The 30 s value** (`POLL_DEADLINE_MS`) comes from the only round measurement in this repo:
1378–1463 ms of wall clock over 5 runs on `10.192.233.196` (31i, 2026-12-04,
`tools/time-all-data.js`; slowest single reads `read2tlifedata` 272 ms, `listprog` 232 ms,
`readtofsr` 165 ms). 30 s is roughly 20× that, which leaves room for tool-life paging and for
a 3-path machine, where `collect()` gives the N+1 connections of `path=all` **one shared
budget** rather than one each.

**Not measured: how long a legitimately slow controller may take.** If an honest round ever
approaches 30 s the deadline starts nulling fields that are merely slow — exactly the
`EW_NOOPT`-vs-failure confusion this project exists to avoid. Run `tools/time-all-data.js` on
a new deployment before trusting the value there.

**Overshoot:** the read already in flight when the deadline passes still runs to its own 5 s
timeout, so the real bound is `deadline + 5 s`, not `deadline`.

Guarded offline by `tools/verify-node-queue-offline.js` §2 (`FANUC_POLL_DEADLINE_MS=20`, a
slow `cnc_statinfo`): the first field keeps its value, the next is `null`, the reason carries
no `code`. §2b does the same for `parameters`: the poll raises and sends nothing.

---

## Stop / deploy closes the poll out — 2026-12-08

The node's `close` handler used to only reset the status. A deploy or a node deletion therefore
left the in-flight poll running to the end, holding a controller session until it finished —
and, with a backlog queued, repeating that for every pending message.

Now `on('close', (removed, done))` destroys the in-flight `Focas` immediately (the node passes
a holder object into `collect()` so it can reach the instance) and any message still queued for
that device is dropped instead of opening a session. `FnAll`'s per-field reader also stops on
`focas.destroyed`, so a destroyed connection does not produce 60-odd failure entries on its way
out.

The two-argument form matters: the runtime only waits for `done` when the callback declares it
(`Node.prototype.close`, 15 s budget), and a one-argument handler is treated as synchronous.

**Boundary:** this is a *graceful stop*, not protection against a frozen event loop. Both this
callback and every timer sit on the same loop, so a synchronously blocked Node-RED keeps the
socket open no matter what — and with keepalive never enabled, the controller only learns of a
vanished client when its own session timeout expires. That timeout is **not measured** in this
repository.

---

## Axis load current: cnc_rdaxisdata has no opcode of its own

Measured 2026-09-24 against the same 31i at `192.168.100.128:8193` (cnc_type `31`,
series `G11Z`, maxaxis 32, 3 servo axes, 1 spindle).

The 64-bit `Fwlib64.dll` is a dispatcher. `cnc_rdaxisdata(cls=2)` — the call that reaches
the servo load meter and the **load current in Ampere** — does not put a new function code
on the wire. It decomposes into calls the node already makes:

| `cnc_rdaxisdata` cls=2, `type` | wire |
|---|---|
| `0` load meter | `0x56` arg `1` |
| `1` load current (%) | `0x56` arg `1` |
| `2` load current (Ampere) | `0x56` arg `3` |
| `1,2` | `0x56[1]` + `0x56[3]` |
| `0,1,2` | `0x56[1]` + `0x56[1]` + `0x56[3]` |

Around those it sends `0xa4` (axis count) for the length and `0x89` (axis names) for the
names; the unit/dec the SDK reports are read off the wire, not filled in from a table.

**So Ampere is reachable with no new opcode** — `0x56` with `3` in place of the `1`
`readsvmeter()` sends today. The unit sits in the record itself:

| `0x56` arg | `dec` at +6 | unit |
|---|---|---|
| `1` | `0` | % |
| `3` | `2` | Ampere (value / 100) |
| `0`, `2` | `0x0281` | accepted, but the block does not decode as load records — do not use |
| `>= 4` | — | `EW_ATTRIB` |

All values read `0` on the 3-axis mill: the machine was idle. The `dec` is taken from the
wire record and the Ampere identity is corroborated by the SDK's own unit enum (9), but a
single idle sample cannot separate "amperes" from "the same percentage carried at a finer
decimal" — both fit the same numbers.

Re-measured 2026-09-24 on the **5-axis lathe at `10.192.232.161:8193`** (axes `X1 Z1 C1 Y1
T1`), under load. Two polls 1.1 s apart:

| axis | `0x56[1]` % | `0x56[3]` A | A / % |
|------|-------------|-------------|-------|
| X1 | 70 | 18.00 | 0.257 |
| Z1 | 4 | 1.22 | 0.305 |
| C1 | 0 | 0 | — |
| Y1 | 50 | 13.17 | 0.263 |
| T1 | 0 | 0 | — |

Two things follow. The readings are **not the same quantity** — 70 against 18 kills the
finer-decimal reading of `0x56[3]`, which would have put 70.00 there. And they are
**proportional through the origin**: X1 and Y1 agree to 2%, Z1 sits inside its own
quantisation (4% carries ±0.5, so 0.27–0.35), giving **100% of the load meter ≈ 26 A** on
these axes. A pair taken seven minutes earlier read 17.98 / 1.19 / 13.23 A, so the scale is
stable across time, not noise.

That is the shape a real current reading has. What it cannot show is whether 26 A is the
axes' *rated* current or a peak/stall reference — the normalising base is a motor and
parameter property that these samples do not reveal. **Check the implied 26 A against the
servo motor nameplate to close the absolute scale.**

**Capturing this again:** `tools/probe-dll-opcode.py` drives the vendor DLL through a local
TCP proxy and hexdumps both directions. `cnc_rdsvmeter` runs first as a control — its
opcode is already known to be `0x56`, so a capture that does not show `0x56` is lying about
something and the rest of its output is worthless. The DLL answers `EW_NODLL (-15)` unless
the series drivers (`fwlib30i64.dll`, …) are preloaded by absolute path — the dispatcher
looks them up by bare name, and a bare name does not search `AddDllDirectory` paths.

`tools/probe-funcsupport.js` carries the `0x56` arg `1`/`3` rows, so the controller answers
both without needing the vendor DLL.

---

## Tool life: opcodes and wire layout

Opcodes measured 2026-09-28 against the 31i at `192.168.100.128:8193` (cnc_type `31`,
series `G11Z`); the response layout was pinned the next day on the 31i at
`10.192.233.33:8193` (series `G103`), which has the tool-life option enabled.

Four calls make up tool-life management. None of their function codes are in the SDK
headers, so they were read off the vendor library's own traffic with
`tools/probe-dll-opcode.py`, the same way the load meters were:

| call | wire func | request args |
|---|---|---|
| `cnc_rdusegrpid` | `0x48` | — |
| `cnc_rdngrp`     | `0x4a` | — |
| `cnc_rdgrpinfo4` | `0x1c1` | `grp_no`, `direction`, `num_to_read` |
| `cnc_rdtlinfo`   | `0x1c4` | — |

Re-issued over raw TCP from `focas.js`, the **controller answers all four with
`EW_NOOPT (6)`** — the request frames are right, but this machine does not have the
*刀具寿命管理* (tool life management) option enabled, so there is no success payload to
decode. `cnc_rdgrpinfo4`'s arguments were read straight off the wire (`grp_no=1`,
`direction=0`, `num_to_read=0x0a`), so the request side is settled.

**The response layout is not the SDK struct.** Seen on a controller with the option on, the
wire widens every field to a 4-byte long:

| call | wire |
|---|---|
| `cnc_rdngrp` | `long group_count` at **+0** — the C struct's `dummy[2]` offset (+4) is where `max_group` actually lands |
| `cnc_rdtlinfo` | one leading long, then `max_group`, `max_tool`, `max_minute`, `max_cycle` at **+4/+8/+12/+16** |
| `cnc_rdgrpinfo4` | 7 × long per record — `grp_no`, `n_tool`, `life`, `counter`, `count_type`, `opt_grpno`, `life_rest` (the C `short grp_no` + 2-byte pad become one long) |
| `cnc_rdusegrpid` | 12 bytes: `[next][use][slct]` — `datano`/`type` are documented "not used" and are not sent |

`cnc_rdngrp` and `cnc_rdtlinfo` return the **same 20-byte block** — the group count sits in
front of the limits, which is why the two calls appeared to disagree:

```
00 00 00 1e  00 00 00 80  00 00 00 08  00 00 ea 60  05 f5 e0 ff
     30           128           8          60000       99999999
```

The mistake this replaced: `focas.js` read the C-struct offsets, so it reported
`group_count = 128` and `max_group = 30` — two adjacent longs swapped by the missing leading
field — and decoded every group number as `0`, a `short` read of a `long` `grp_no`. That is
why `most_used_group` came back as `0` instead of `13`: all 30 groups had collapsed onto
group number `0`. Separately, `cnc_rdusegrpid`'s 12-byte reply tripped `readusegrpid`'s
16-byte assumption; `fnToolLife`'s non-fatal `try/catch` swallowed the throw, so
`using_group`/`next_group`/`selected_group` were silently `null` rather than erroring.

**`life_rest` vs `life − counter`.** `makeToolGroup` prefers `life_rest` when it is `> 0` and
otherwise falls back to `life − counter`, matching `FanucCnc.ToolLifeCore`. FanucBlazor's
README says the opposite ("compute `life − counter`, do not trust `life_rest`") — the C# code
is the one that counts; the prose is stale. The two behave identically on any controller
without tool-life management B, where `life_rest` is always 0.

**A large `num_to_read` is refused, not clamped.** Measured on the same controller:
`cnc_rdgrpinfo4` is answered normally up to `num_to_read = 103`; from `104` up the reply is
frame type `0x2103` (not the usual `0x2102`) carrying `EW_PROTOCOL (-17)`. `_reqSingle`
surfaces that as `unexpected reply frame 0x2103` with the head bytes, rather than reporting
it as a malformed frame. The vendor DLL never hits this — it quietly lowers
the request to `51`. The ceiling is undocumented and there is no call that reports it, so
`focas.js` reads groups in pages of `TOOL_GROUP_PAGE` (64) and advances `grp_no`, rather
than asking for one large block.

**Capturing this again:** `python tools/probe-dll-opcode.py <ip> 8193` decodes the four
calls through the vendor DLL and hexdumps both directions; `node tools/probe-toollife.js
<ip>` dumps the raw payloads the node itself sees, with an int32/int16 view of every
offset. `node tools/verify-node-toollife.js <ip>` checks the decoded model end to end. On a
controller without the option the verify script reports `EW_NOOPT` instead of failing, so
the decode path is simply not exercised there.

`node tools/verify-node-toollife-offline.js` needs no controller at all — it stubs the
socket and drives the real node code, covering the wire offsets, the per-group model, the
paging loop's four stop conditions and the three `reqErr` failure shapes. Run it on any
change to the decoders or the page loop.

---

## Alarm status and PMC alarms: opcodes

Captured 2026-10-12 with `tools/probe-dll-opcode.py` on two controllers, which agreed
byte-for-byte on every request below:

| | machine |
|---|---|
| 1 | the 31i at `10.192.233.95:8193` — cnc_type `31`, maxaxis 32, 5 axes (`X1 Z1 C1 Y1 T1`) |
| 2 | the 31i at `192.168.100.128:8193` — cnc_type `31`, series `G11Z`, maxaxis 32, 3 axes (`X Y Z`) |

`cnc_rdsvmeter` ran first on both as the control and its `0x56` was present, so the
captures are sound. A sound capture is not the same as a sound transcription, though: one
row of the table was written down with its command pair reversed. See the `pmc_rdalmmsg`
note below.

| call | wire func | c1/c2 | request args |
|---|---|---|---|
| `cnc_alarm`   | `0x1a`   | 1 / 1 | — |
| `cnc_alarm2`  | `0x1a`   | 1 / 1 | — (byte-identical frame to `cnc_alarm`) |
| `pmc_rdalmmsg`| `0x8010` | 2 / 1 | `s_number`, `read_num` |

**`pmc_rdalmmsg` is 2 / 1, and this table said 1 / 2 until 2026-10-12.** The two words of
that request were read off the hexdump in the wrong order, and the transposition went into
`focas.js` as `PMC_RDALMMSG_C2 = 2` with `c1` left at 1. It is not a benign difference and it
is not an "unknown function" answer either: the controller takes the second word of the pair
as a path/unit selector, so the transposed request is answered **`EW_PATH` (11)** — a *path*
error for a function that has no path argument — on every poll, while the correct one is
answered normally.

What closed it was putting both requests on the same controller and diffing them, the 31i at
`192.168.100.128` (2026-10-12): the vendor library's `pmc_rdalmmsg` came off the proxy as
`... 00 02 00 01 80 10 | 00 00 00 01 00 00 00 0a ...` and this project's as
`... 00 01 00 02 80 10 | 00 00 00 01 00 00 00 0a ...` — the arguments and the opcode byte for
byte identical, only the command pair swapped. With the pair corrected, `readpmcalarm()` on
that machine answers `{read_num: 0, exist: -1}` (EW_OK, no PMC alarm pending), matching the
library's own result. All other requests in the table are 1 / 1 and were unaffected.

`tools/probe-dll-opcode.py --stub` now prints every request as `c1=2 c2=1 func=0x8010
args=1 10 0 0 0` rather than as hex, which is the form that would have caught this on the
day. It runs against a stub controller (no machine needed) and reuses the open-response body
recorded below.

**The open handshake is not as thin as this project's client assumes.** `cnc_allclibhndl3`
sends `a0 a0 a0 a0 | 0001 | 0101 | 0002 | 0001` and a controller answers with a **360-byte**
structure of capability and version words (`ftype 0x0102`, and `0003` where the request had
`0001` in the word at offset 4). `focas.js` reads the frame type and discards the body, which
is fine for a client, but the vendor library parses it: replay a short body and
`cnc_allclibhndl3` returns `EW_PROTOCOL` (-17) without sending a single call. That body is
what makes `--stub` work, which is why it is kept verbatim in the tool. The word at offset 4
is 1 in every request the library makes and 3 in every reply this machine gives.

**`cnc_alarm2` is not a second opcode.** The library puts a byte-for-byte identical
request on the wire for both APIs; the only difference is the width the caller asked for
(`ODBALM.data` is a `short`, `cnc_alarm2` writes a `long`). `focas.js` sends `0x1a` for
both and masks — 16 bits for `readalarmstatus()`, 32 for `readalarmstatus2()`. The mask
matters: on a word carrying only an upper-half alarm, `cnc_alarm` reports nothing at all,
which is why the 30i family needs the second call.

**`0x22` is not `cnc_alarm`.** `tools/probe-funcsupport.js` and `tools/probe-alarms.js`
labelled it that way and the label was never verified — nothing in this project had put
`0x22` on the wire as an alarm read. It was corrected to `0x1a` in both. `0x22` belongs to
some other function; which one is unknown.

**Response layouts.** `cnc_alarm` answers with a 4-byte data block — `ODBALM`'s
`short dummy[2]` is dropped and `data` widened to a long, the same treatment `ODBALMMSG`
gets. The 4 bytes are confirmed on both controllers; the second one answered `0x0001`
(bit #00, *Parameter switch on*, on the 30i bit table), so the decode is exercised on a
non-zero word rather than only on zeroes. `pmc_rdalmmsg` answers with an 8-byte header,
two longs: `read_num` (records that follow) then `exist` (`-1` none, `0` all read, `1`
more — `PMC_ALARM_NO`/`_ALL_READ`/`_STILL`).

The PMC record **width is still unmeasured.** Every controller this has run against had no
PMC alarm pending (`read_num=0`, `exist=-1`) — the two captured above and, after the c1/c2
fix, `192.168.100.128` again, where `readpmcalarm()` now answers the same `{read_num: 0,
exist: -1}` the library does. Nothing has been seen after the 8-byte header, so
`readpmcalarm()` slices records out of `(payload − 8) / read_num` rather than assuming
`ODBPMCALM`'s 128 bytes. Re-run the capture on a controller with a PMC alarm up to close
that.

---

## Audit against the SDK spec, 2026-11-12

Measured on the 31i at **`10.192.233.166:8193`** — `cnc_type` `31`, series `G40A`,
version `37.0`, `max_axis` 32, **`axes` `"05"`** (5 servo axes `X Y Z B X2`, 1 spindle `S1`).
Every request in this section is a read; nothing was written, reset or cleared.

The tools that produced it are `tools/probe-readonly-audit.js` (every call the node makes,
with raw bytes), `tools/probe-param-types.js` (the `cnc_rdparam3` attribute codes),
`tools/probe-position-compare.js` (`readaxes()` against the vendor library's opcodes),
`tools/probe-progdir-layout.js` (the 72-byte record) and `tools/probe-dll-param.py` (the
argument order for param/macro/progdir/names, captured from the vendor DLL through the
proxy, like `probe-dll-opcode.py`).

### `cnc_rdparam3` — the wire is not the C struct, and the type enum is not the C enum

The vendor library's own request for `cnc_rdparam3(number, axis, length, absolute)` is
`0x8d args=<number> <number> <axis> 0 0` — the **second argument repeats the parameter
number**, and the axis travels in the third slot. That is why `focas.js`'s
`_reqSingle(1, 1, 0x8d, first, last, axis)` works: `first`/`last` are the same number for a
single-parameter read. Sending the documented C order (`number, axis, length, absolute`)
instead is answered `EW_NUMBER (3)`.

The response block is **8 bytes per axis**, not 4:

```
datano(i32) | type(i16) | attr(i16) | record[MAX_AXIS] of 8 bytes
                                        value(i32) | dec(i32)
```

`type` is `0xffff` on this controller for every parameter, so it carries nothing. The
**attribute is the word at +6**, and its enum is *not* the `IODBPSD.type` enum the spec
documents (`0 bit / 1 byte / 2 word / 3 2-word / 4 real`). Measured by sweeping parameter
numbers:

| attr at +6 | parameters seen | meaning |
|---|---|---|
| 0 | 1000, 1001, 1002, 1004, 1300, 1800, 5000, 5001, 6000, 6700, 9000, 10000, 13000, 18000 | byte / word / 2-word — the value is the i32 at +0 either way |
| 1 | 1020, 1022, 1023, 1024, 1025, 1026 | **bit** — the value is the byte at +3 (1020 reads `88 89 90 42 88` = `X Y Z B X2`) |
| 2 | 1825 | word with axis (6000 = the servo loop gain) |
| 3 | 1850, 6711, 6750 | 2-word with axis (6711 = 23101 parts, 6750 = 3044565 ms) |
| 4 | 1700, 10000 | **real** — `value(i32)` then `dec(i32)`; 5001 read `64` with dec 0 |

So the old decoder had three faults at once: it read 4-byte records out of an 8-byte
stride, it took the attribute from `type` at +4 (always `0xffff` here) instead of +6, and it
had the bit/byte meanings of 0 and 1 swapped relative to the documented enum — which is
also not the enum this controller uses.

**6711 and 6750 are 2-word parameters, not real ones.** The old code's `valtype === 3`
branch read the i32 at +0 and got the right number by luck; the `valtype === 4` branch was
never reached, so a real parameter returned `undefined`.

### `cnc_rdmacro` — the second argument is an END number, and `(n, n)` is the single read

`0x15 args=<number> <end_number>`. The vendor library sends `args=100 100` for
`cnc_rdmacro(100, 10)` — it rewrites the second argument to the end of the range it wants,
which for a single variable is the variable number itself. The raw wire agrees:

| args | result |
|---|---|
| `(1, 1)` | 8 bytes — one record |
| `(1, 2)` | 16 bytes — two records |
| `(1, 10)` | 80 bytes — ten records |
| `(100, 100)` | 8 bytes — one record, `mcr_val=120000000 dec=5` |
| `(100, 101)` | 16 bytes — two records |
| `(100, 10)` | **`len = -1`** — malformed frame |
| `(500, 1)` | **`len = -1`** — malformed frame |

So the second argument is an end number and must be ≥ the first. `focas.js`'s
`readmacro(first, last)` already sent `(first, last)` with `last = first` for a single
read, which is the correct form — the earlier `decode8()` on the record was the real bug:
the record is `mcr_val(i32) | dec_val(i16) | 2 bytes`, not the 8-byte
`value/format/dec` shape the feedrate decoder expects, so every macro read came back
`null`. `dec_val = -1` is the spec's "vacant" marker and is now reported as `null`.

### `cnc_rdprogdir` — 72-byte records, and the arguments are not the C order

`0x06 args=<start> <count> <format>`. The node's `(start, 0x13, 2)` asks for 19 records in
format 2 and gets `19 × 72 = 1368` bytes; `(1, 3, 2)` gets 216. The record is:

```
number(i32) | length(i32) | comment[64]
```

`(1, 3, 2)` decoded: `903 / 28000 / "(19237-0903_REVC_150670003)"`,
`8000 / 500 / "(RENISHAW VECTOR CAL)"`, `8001 / 1500 / "()"`. So the node's 72-byte stride
and `number`/`length`/`comment` offsets are **correct** — the layout was right even though
it is not `PRGDIR`'s ASCII text form. The C order `(type, datano_s, datano_e, length)` is
answered `EW_ATTRIB (4)`.

### `cnc_rdaxisname` / `cnc_rdspdlname` — 4-byte records, and `data_num` is sent as 0

`0x89 args=<data_num>` returns `data_num × 4` bytes; `0x8a` likewise. The record is
`name` + `suff` + 2 bytes of padding (`58 00 6e 10` = `"X"`), so the node's 4-byte stride
is right.

**`data_num` is sent as 0, and that is what works.** The vendor library puts
`0x89 args=0 0 0 0 0` on the wire for both calls, and the raw wire agrees: `0x89[0]`
returns all five names, while `0x89[5]` on this 5-axis machine is **`EW_ATTRIB (4)`**.
The spec says 0 or less is `EW_LENGTH`, and the library's own `cnc_rdaxisname(0)` does
return `EW_LENGTH` — but the wire form the library actually sends is 0, and that is the
form the controller answers. The count only bounds how many records are kept.

### `cnc_rdusegrpid` / `cnc_rdngrp` / `cnc_rdtlinfo` — the measured layouts hold

`0x48` → 12 bytes `00 00 00 00 | 00 00 00 02 | 00 00 00 02` (next 0, use 2, slct 2).
`0x4a` and `0x1c4` → the same 20 bytes `14 | 100 | 4 | 100000 | 99999999`, i.e. group count
20, max_group 100, max_tool 4, max_minute 100000, max_cycle 99999999. `0x1c1` → 10 records
of 28 bytes. All three match the earlier measurement in this file, so the "wire drops the
C `dummy`" reading is confirmed on a second machine.

### `cnc_rdalmmsg` — no alarm was pending, so the record layout is still open

`0x23` answered `len = 0` for every argument form tried — `(type, num)`, `(type, num, 1,
32)`, `(type, num, 1, 64)`, `(type, num, 1, 44)` — because this controller has no active
alarm. **The 16-byte-header record layout is still unmeasured**, and so is whether the
fourth argument widens the text field. The spec says `cnc_rdalmmsg` is capped at 32
characters and that `cnc_rdalmmsg2` is the 64-character call for the 30i family, so the
node now sends the documented 32 and validates the stride instead of assuming 64 works.

### `cnc_rddynamic2` / positions — the node's selectors are not the library's

`0x26` accepts every selector 0..9 and returns 32 × 8-byte records for each, so the
selector is a *data kind*, not a position type. The vendor library reaches the four
position types with `0x88[1]`, `0x88[2]`, `0xa3[0,-1]` and `0x26[0,-1]`; `0x88` and `0xa3`
answer 128-byte blocks that do not decode as 8-byte records at all, while `0x26[0,-1]`
returns the same shape the node already decodes.

Back to back on this machine, `readaxes()` and the library disagree on which selector is
which position:

| | node `readaxes()` | library `cnc_rdaxisdata(cls=1)` |
|---|---|---|
| absolute | `0x26[4]` → `18.938, 32.945, -2, 0, -308.381` | `0x26[0]` → `19.796, 32.312, -2, 0, -307.522` |
| machine | `0x26[1]` → `-308.185, -275.171, -496.769, 0, -308.207` | `0x88[1]` |
| relative | `0x26[6]` → `-308.007, 4.31, -496.565, 0.002, -308.032` | `0x88[2]` |
| distance | `0x26[7]` → `8.069, -15.866, 0, 0, 0` | `0xa3[0,-1]` |

The absolute values agree to within the machine moving between the two reads, so
`0x26[4]` and `0x26[0]` are the same quantity. The other three cannot be checked the same
way because the library's opcodes for them do not decode here. **Left as it is** — the
node's four selectors return four distinct, plausible position sets, and changing them
without a way to verify the replacement would be the guess this project forbids. The
`0x88`/`0xa3` mapping is recorded above for whoever picks it up with a machine that can be
moved deliberately.

### `cnc_actf` / `cnc_acts` — 8 bytes, `dec` at +6

`0x24` → `00 00 00 c8 00 0a 00 00` = 200 with dec 0; `0x25` → `00 00 09 c4 00 0a 00 00` =
2500 with dec 0. The 8-byte `value(i32) + format(i16) + dec(i16)` shape `decode8()` assumes
is confirmed, and `dec` is at +6 as the code says.

### `cnc_rdsvmeter` / `cnc_rdspmeter` — signed values, `dec` at +6, **8-byte records**

`0x56[1]` → 32 records, first five `-12, 33, -10, 0, -24` at dec 0. `0x56[3]` → the same
axes at dec 2 (`-1.47, 8.69, -2.79, 0, -2.95` A). **The readings are signed** — a
regenerating axis reads negative — which is why `readsvmeter()` takes the magnitude and
`readspmeter()` did not. Both are magnitudes now.

> **Correction, 2026-11-17.** This note used to say `0x40[0,-1]` answered "4 records of
> 16 bytes". The record is **8 bytes**, the same as the servo meter, and the 16-byte stride
> was a decode fault, not a measurement: it read record 0 correctly and every later record
> out of the padding. On the single-spindle 31i at `10.192.232.189` that only surfaced as an
> occasional implausible value (`584 %`), because `readspmeter()` bounds the read by the
> controller's spindle count — 1 here — so record 1 was never read on that machine.
>
> Measured there, `0x40[0,-1]` answers a **64-byte buffer**:
>
> ```
> 00 00 01 53 | 00 0a | 00 00      record 0: data 339, +4 = 0x000a, dec 0
> 00 00 00 36 | 00 0a | 00 00      record 1: 54
> ff ff ff f5 | 00 0a | 00 00      record 2: -11
> 71 10 71 10 | 00 0a | 2f 08      tail: not a record
> ```
>
> The constant `0x000a` at +4 repeats on every record and is **not** the `LOADELM` unit
> enum — the same value sits at +4 on `0x56`, whose `dec` is known to be at +6. Only the
> records up to the spindle count are real; past that the buffer holds ASCII (`G40A` appears
> as `47 34 30 41`) and padding, which is why a payload-length-based count is wrong and the
> controller's own spindle count is what bounds the read.
>
> `0x40[1,-1]` has the same shape and carries the motor speed: measured `00 00 05 b6 | 00 0a
> | 00 00` = 1462 against `cnc_acts` reporting 1250–1251 rpm at the same moment. They are
> different samples of the same quantity, so matching magnitude is the check, not equality.
>
> **Loads are not clamped to 100 %.** The same machine read 122 % and 241 % during a cut.
> Do not treat `> 100` as a fault.

### `cnc_statinfo` — 14 bytes, and `axes` is not `max_axis`

`0x19` → `00 01 00 03 00 01 00 00 00 00 00 00 00 00` = `aut 1 (MEMory)`, `run 3 (STaRt)`,
`motion 1`, `mstb 0`, `emergency 0`, `alarm 0`, `edit 0`. The 14-byte block and the
`aut`-first offset are confirmed.

`cnc_sysinfo` on this machine reports `max_axis = 32` and `axes = "05"`. The node's
`fnSystemInfo()` reported `axes: si.maxaxis`, i.e. **32 for a 5-axis machine**.

---

## Tool offsets: the opcodes this project would have guessed are all wrong

Measured 2026-11-13 on the same 31i at `10.192.233.166:8193` (`cnc_type` `31`, `mt_type`
` M`, series `G40A`). **The node implements no tool-offset function at all** — this section
exists so the next person does not start from the numbers that look obvious.

The SDK documents `cnc_rdtofs` / `cnc_rdtofsr` / `cnc_rdtofsinfo` / `cnc_rdzofs` /
`cnc_rdzofsinfo` but, as everywhere else here, **not their function codes**. Probing the
codes that look adjacent to the other `Ncdata` reads (`0x2c`, `0x2d`, `0x2e`, `0x2a`,
`0x2b`) gets answers — and every one of them is a *different function*:

| call | guessed | what the guess actually did |
|---|---|---|
| `cnc_rdtofs`   | `0x2c` | answered 12 bytes, **identical for every offset number and type** |
| `cnc_rdtofsr`  | `0x2d` | answered 8 bytes, identical for every range |
| `cnc_rdtofsinfo` | `0x2e` | `EW_NUMBER (3)` |
| `cnc_rdzofs`   | `0x2a` | `EW_FUNC (1)` |
| `cnc_rdzofsinfo` | `0x2b` | `EW_LENGTH (2)` |

An answer that never changes with its arguments is the signature of a wrong opcode: the
controller is answering some other function and nothing in the reply says so. Captured
from the vendor library with `tools/probe-dll-tofs.py` (same proxy technique as
`probe-dll-opcode.py`), the real codes are:

| call | wire func | c1/c2 | request args |
|---|---|---|---|
| `cnc_rdtofs`     | **`0x08`** | 1 / 1 | `number`, `type`, `length` |
| `cnc_rdtofsr`    | **`0x08`** | 1 / 1 | `s_number`, `e_number`, `type` |
| `cnc_rdtofsinfo` | **`0x0a`** | 1 / 1 | — |
| `cnc_rdzofs`     | **`0x0b`** | 1 / 1 | `number`, `axis`, `length` |
| `cnc_rdzofsinfo` | **`0x0d`** | 1 / 1 | — |
| `cnc_tofs_rnge`  | **`0xc8`** | 1 / 1 | `type`, `0`, `0x3638` |

`cnc_rdtofs` and `cnc_rdtofsr` are **the same opcode** `0x08`, told apart by the argument
pattern: `(number, type, length)` reads one value, `(s_number, e_number, type)` reads a
range. The library sends `args=1 1 1002 0 0` for `cnc_rdtofs(1, type=2)` — the third word
is `1000 + type`, not a length — and `args=1 5 1 0 0` for `cnc_rdtofsr(1, type=1, 5)`.

### Response layouts

Every one of these answers a plain run of **8-byte records** — `value(i32) | dec(i16) |
unit(i16)` — with **no header**. That is the same record shape `cnc_rdparam3` and
`cnc_rdsvmeter` use, and it is not the C struct in any of the three cases.

`cnc_rdtofs` answers one record (8 bytes):

```
value(i32) | dec(i16) | unit(i16)
```

Measured `number=1 type=2` → `00 00 00 50 | 00 0a | 00 03` = 80 at dec 0, unit 3.

`cnc_rdtofsr` answers `8·N` bytes, one record per offset in the range, **no header**:

```
record[N] of value(i32) | dec(i16) | unit(i16)
```

Measured `s=1 type=0 e=5` → five records `129907, 136379, 97846, 125361, 99581`, all at
dec 3 → 129.907, 136.379, 97.846, 125.361, 99.581 mm. Those are tool-length compensation
values, which is what type 0 means on this M-series machine.

> The first attempt at decoding these assumed a `datano_s | type | datano_e` header
> because `IODBTO` has one. It does not: the wire drops it, exactly as it drops
> `ODBALM`'s `dummy[2]` and `ODBUSEGR`'s `datano`/`type`. Reading a header out of the
> first record turns the first offset value into a "datano" and shifts every value after
> it — the numbers still look plausible, which is why this has to be checked against a
> known-good value rather than eyeballed.

`cnc_rdtofsinfo` answers 8 bytes: `ofs_type(i32) | use_no(i32)` — measured `00 00 00 63 |
00 02 00 00` = `ofs_type 99`, `use_no 131072`. The second word does **not** read as a
small count, so it is not `use_no` in the C sense; treat only `ofs_type` as trustworthy
until a machine with a different table size is measured.

`cnc_rdzofsinfo` answers 4 bytes: `ofs_type(i32)` = 307.

`cnc_rdzofs` answered `EW_ATTRIB (4)` for every axis tried (1, 2, 3) and `EW_NUMBER (3)`
for `number=2`, so its layout is **not measured** — the vendor library got `EW_OK` with
`axis=1` on the same machine minutes earlier, which means the argument packing differs
from `(number, axis, length)`. Do not implement it from this note.

### Offset type numbers (from the spec, not measured)

`cnc_rdtofs.xml` gives the `type` enum per series. On this M-series machine the four that
answered were 0/1 (cutter radius wear/geometry) and 2/3 (tool length wear/geometry);
30i adds 6/7 (imaginary tool nose) and 10/11 (corner R). T series uses 0/1 X, 2/3 Z,
4/5 nose R, 6/7 imaginary nose, 8/9 Y, 30/31 4th axis, 32/33 5th axis.

### The two forms use different type numbers

`cnc_rdtofs` (single) and `cnc_rdtofsr` (range) are the same opcode but **do not agree on
what a type number means**. Measured over offsets 1..20 on the 31i at 10.192.233.166:

| single type (spec enum) | range type | values |
|---|---|---|
| 0 cutter radius wear | **3** | `0, 0, -0.005, 0, 0` |
| 1 cutter radius geometry | **2** | `0, 0, 0, 0, 0` |
| 2 tool length wear | **1** | `0.08, 0, 0.02, 0.2, 0.15` |
| 3 tool length geometry | **0** | `129.907, 136.379, 97.846, 125.361, 99.581` |

So `range type = 3 − single type` for the four types this machine has. The single form
follows the spec's enum; the range form does not. `fanuc-focas.js` keeps
`TOFS_RANGE_TYPE` for the mapping rather than assuming either numbering.

Types 4..11 are `EW_ATTRIB` on this machine in **both** forms — it has only the four.

### What is implemented

`focas.js` has `readtofsinfo()`, `readtofs(number, type)` and `readtofsr(s, e, type)`, and
`fanuc-focas.js` exposes them as the **Tool Offsets** function and the `tool_offsets` field
of `All Data`. The node uses the range form (one call per type) because it is 33× faster:
396 single reads took 5.5 s against 163 ms for four range reads.

**The write side is deliberately absent.** `cnc_wrtofs` (0x09), `cnc_wrtofsr` and
`cnc_wrzofs` (0x0c) have not been captured, and a wrong write opcode changes a machine's
offsets. Capture them with `tools/probe-dll-tofs.py` before adding any of them.

`cnc_rdzofs` is also still unimplemented: its argument packing is not settled (see above),
so it is a probe (`tools/probe-tofs.js`) rather than a decoder.

---

## Tier-1/2 read set: opcodes and wire layouts

Measured **2026-11-13** on the 31i at **`10.192.232.189:8193`** — `cnc_type` `31`,
`mt_type` ` M`, series `G40A`, version `60.0`, `max_axis` 32, `axes` `"05"`.
The machine was in MEM with `run=3` (START) and `motion=1` for part of the run, so the
values below are live readings, not a parked controller.

Two tools produced this:

- `python tools/probe-dll-opcode.py --stub --tier12` — the opcodes, from the vendor
  library's own traffic. No controller needed; the request bytes are on the wire before
  any reply is parsed, so they are sound even though the stub's replies are synthesised.
- `node tools/probe-tier12-layout.js` / `probe-tier12-verify.js` / `probe-pmc-byteorder.js`
  — the response layouts, from the controller itself.

Every function here was checked against its SpecE page first: **none carries
`stop sampling` / `cnc_stopophis` / `stop logging`**, so none of them interrupts the
CNC's own history recording. The ones that do (`cnc_rdalmhistry*`, `cnc_rdophistry*`,
`cnc_rdalmhisno`, `cnc_rdophisno4`, `cnc_rdomhis*`) are deliberately absent.

### Opcodes

| call | wire func | c1/c2 | request args |
|---|---|---|---|
| `cnc_rdcncid`      | `0x0e8` | 1 / 1 | — |
| `cnc_rdzofsinfo`   | `0x0d`  | 1 / 1 | — |
| `cnc_rdzofs`       | `0x0b`  | 1 / 1 | `number`, `number`, `axis` |
| `cnc_rdseqnum`     | `0x1d`  | 1 / 1 | — |
| `cnc_rdcommand`    | `0x97`  | 1 / 1 | `type`, `block` |
| `cnc_rdopmsg3`     | `0xd0`  | 1 / 1 | `0`, `type`, `1` — **not implemented, see below** |
| `cnc_statinfo2`    | `0xe2` + `0xe1` + `0x98` | 1 / 1 | — (three sub-requests, one frame) |
| `cnc_rdproginfo`   | `0x07`  | 1 / 1 | — |
| `cnc_rdpm_item`    | `0xbe`  | 1 / 1 | `start`, `num` |
| `cnc_rdblkcount`   | `0x35`  | 1 / 1 | — |
| `cnc_gettimer`     | `0x45`  | 1 / 1 | `type` |
| `cnc_rdexecprog`   | `0x20`  | 1 / 1 | `length`, 0, 0, 0, 0 |
| `pmc_rdpmcrng`     | `0x8001`| **2 / 1** | `s_number`, `e_number`, `adr_type`, `data_type`, 0 |

**`pmc_rdpmcrng` is 2/1, like `pmc_rdalmmsg`.** The second word of the pair is a
path/unit selector, so sending 1/2 is answered `EW_PATH` (11) — the same trap that cost
this project a release. Its arguments are also **not** the C order: the wire is
`(s_number, e_number, adr_type, data_type, 0)`, and `length` never goes on the wire at
all — the library computes it.

### Three functions need no new opcode

| call | what it actually sends | note |
|---|---|---|
| `cnc_rdalminfo`   | `0x23` | the same opcode as `cnc_rdalmmsg`; `withtext=0` is the "without message" form |
| `cnc_rdspload`    | `0x40[0]` | same opcode as `cnc_rdspmeter`, but **not** its `type=0` — that sends `0x40[4]` (captured 2026-12-04); its value lands in `ODBSPN.data[]`, a bare short, not `LOADELM` |
| `cnc_rdspmaxrpm`  | `0x40[1]` | same opcode as `cnc_rdspmeter`, but **not** its `type=1` — that sends `0x40[5]` |
| `cnc_rdspgear`    | `0x40[2]` | **not** in `cnc_rdspmeter`'s documented 0/1/-1 enum |

`cnc_rdalminfo(type=0)` puts `(-1, 25, 0, 32, 0)` on the wire, which is exactly
`cnc_rdalmmsg(type=-1, maxmsgs=25, withtext=0, textlen=32)`. The node's
`readalarmcode()` with `withtext=0` already reaches it.

### Response layouts

Every one of these widens `short` to a 4-byte long and drops the C `dummy` fields, the
same treatment `ODBALM` and `ODBUSEGR` get. The C struct is not the wire.

| call | wire bytes | layout |
|---|---:|---|
| `cnc_rdcncid`    | 16 | 4 × `unsigned long`, **matches the C struct** |
| `cnc_rdzofsinfo` | 4  | one long (`307` on this machine) — not `sizeof(short)` |
| `cnc_rdzofs`     | 8  | `value(i32) \| unit(i16) \| dec(i16)`, no header |
| `cnc_rdseqnum`   | 4  | one long; `ODBSEQ`'s `dummy[2]` is dropped |
| `cnc_rdcommand`  | 12·N | `adrs(u8) \| num(u8) \| flag(u16) \| cmd_val(i32) \| dec_val(i32)` |
| `cnc_rdopmsg3`   | — | **not decoded** — the reply could not be identified, see below |
| `cnc_statinfo2`  | 22 + 4 + 2 | sub1 = 11 shorts starting at `aut`; sub2 = `hdck`/`tmmode`; sub3 not used |
| `cnc_rdproginfo` | 16 | **four longs**: registered, available, used_mem, unused_mem |
| `cnc_rdpm_item`  | 80·N | `name[64] \| type(i32) \| total(i32) \| remain(i32) \| stat(i32)` — name padded 62→64 |
| `cnc_rdblkcount` | 4  | one long |
| `cnc_gettimer`   | 12 | **6 shorts: year, month, day, hour, minute, second** |
| `pmc_rdpmcrng`   | N·width | raw PMC bytes, no header |

#### `cnc_rdzofs` — the argument packing is settled

The second slot **repeats the offset number**, the same shape `cnc_rdparam3` uses:

| call | wire args |
|---|---|
| `cnc_rdzofs(1, axis=1)` | `1 1 1` |
| `cnc_rdzofs(1, axis=2)` | `1 1 2` |
| `cnc_rdzofs(2, axis=1)` | `2 2 1` |

That is why the C order `(number, axis, length)` was answered `EW_ATTRIB` — the third
slot is the axis, not a length. Measured values on this machine: offset 1 axis 1 =
−299.015 mm, axis 2 = −199.000, axis 3 = −400.000, all at dec 3, unit 10.

#### `cnc_gettimer` — date and time are two calls, and each fills only its own half

The spec says date and time are separate calls selected by `type`, and the wire agrees
— but the reply is always the full 12 bytes, and **the half that was not asked for
keeps whatever was in the buffer**:

```
type=0 (date) → 2026 11 13 8269 18228 12353   ← tail is stale
type=1 (time) → 2026 11 13 17 18 26           ← head is the last date read
```

So `gettimer()` reads `type=0` for the date and `type=1` for the time and takes each
half from the call that asked for it. **Reading one type twice does not work** — the
unasked half is never filled. An earlier version of this note said one call returned
both; that was wrong, and the first end-to-end run against the controller caught it
(the hour came back as 8269).

#### `cnc_rdopmsg3` — NOT implemented, because the reply could not be identified

The opcode `0xd0` was captured, but on the 31i at 10.192.232.189 the reply is not an
`OPMSG3` at all: 268 bytes whose content is the `cnc_sysinfo` block (`G40A`, `60.0`,
`05` — that machine's series, version and axis count) followed by zeros, **identical
across every `type` and every call**. That is the signature this file records for a
wrong opcode — an answer that does not change with its arguments — and the machine had
no operator message set, so the real layout could not be measured either way.

There is no decoder for it. Do not add one until a controller with a message typed on
screen can be probed.

#### `cnc_statinfo2` — sub1 starts at `aut`, and sub3 is not part of ODBST2

One frame carries `0xe2`, `0xe1` and `0x98`. The assembly is **not** `sub1 + sub2` in
`ODBST2` declaration order. Measured 2026-11-13 on the 31i at 10.192.232.189, back to
back with the plain `cnc_statinfo`:

```
cnc_statinfo (0x19) : 1 3 1 0 0 0 0            (aut run motion mstb emergency alarm edit)
statinfo2 sub1 (e2) : 1 3 1 0 0 0 0 0 0 0 0    (11 shorts)
statinfo2 sub2 (e1) : 0 3                      (2 shorts)
```

sub1's first seven shorts are **byte-identical** to `cnc_statinfo`'s seven, so **sub1
starts at `aut`** — not at `hdck`. sub2 is then `hdck`/`tmmode`, the two fields `ODBST2`
declares first. Reading sub1 as if it began with `hdck`/`tmmode` shifts every field by
two; an earlier version of this decoder did exactly that and reported `run=****` /
`motion=Stopped` while the machine was in `STaRt`/`Moving`.

`0x98` answers 2 bytes and is **not** part of the struct — do not request it.

#### `cnc_rdproginfo` — four longs, not two shorts then two longs

The wire is 16 bytes of **four longs**:

```
00 00 00 81 | 00 00 03 70 | 00 02 bd 2c | 00 7e ca fc
    129          880           179500        8309500
```

The C `ODBNC` union's `bin` branch is `short reg_prg | short unreg_prg | long used_mem |
long unused_mem`, and reading the wire that way gives `registered = 0` — which is wrong.
That machine has **112 programs in its directory** and **129 registered**, so the
four-long reading is the one that agrees with an independent count. The wire widens the
two shorts to longs, the same treatment every other record here gets.

#### `pmc_rdpmcrng` — the data_type enum is FwSymbol.h's, not the spec's

`FwSymbol.h` defines `PMC_BYTE 0`, `PMC_WORD 1`, `PMC_LONG 2`. The SpecE page's prose
says "0: Byte type, 1: Word type, 2: Long type" but the `length` formula on the same page
is written against a different numbering, and reading `dtype=2` as a word is what made
the first pass look contradictory. **Use 0/1/2 = byte/word/long.**

`s_number` and `e_number` are **byte addresses at every width**. The element count is
`(e − s + 1) / width`, and the reply is that many elements — so the same byte range read
at all three widths always returns the same number of bytes.

**Byte order: the byte path is little-endian within each 2-byte word.** Reading the same
8 bytes three ways on this machine:

```
D100..D107 byte : 22 05 03 14 00 22 05 03
D100..D107 word : 05 22 14 03 22 00 03 05
D100..D107 long : 14 03 05 22 03 05 22 00
```

Reversing each 2-byte group of the byte read reproduces the word read exactly, and the
same holds on the K area (`K0..K7`), so it is not a D-table quirk. Confirmed directly:
`D100` as a word is `0x0522`, and `D100`/`D101` as bytes are `0x22`/`0x05` — **D100 holds
the low half**. The long read is the word read's bytes taken 4 at a time, so it inherits
the same order.

**Bit reads return one byte per bit** (8 bits → 8 bytes), not one byte holding eight
bits. The caller masks.

#### `cnc_rdpm_item` — the name is padded to 64

`IODBPMAINTE` declares `char name[62]`, but the wire stride is **80**, not 78: the name
occupies 64 bytes. Confirmed by asking for 1, 2, 3 and 10 items — the reply is exactly
`80·N` every time, and records 0 and 1 are byte-identical on this machine (no maintenance
items configured), which is what a correct stride looks like when the data is uniform.

#### `cnc_rdcommand` — the modal block is the useful one

`type=-1` (all modal) answers 14 records of 12 bytes; `type=-2` (all commanded) answers 3
on this machine. The modal block carries `D`(27) `E`(0) `F`(5000) `H`(23) `L`(0)
`M1`(8) `N`(20) `O`(8002) `S`(1400) `T`(13) plus four empty `M2..M5` slots. `flag` bit
`0x0800` is set on every populated record and clear on the empty ones — **use it to tell
"no command" from "command is zero"**, which is the distinction the node's payload
contract requires.

### `cnc_rdexecprog` — opcode captured, pointer behaviour NOT verified

`0x20`, args `(length, 0, 0, 0, 0)`. Its spec page says the execution pointer moves to
the next block under single-block operation. The machine was cutting (`run=3`,
`motion=1`, feed 5000 mm/min, spindle 1399 rpm) when this was measured, so **the
pointer check was not run** — it needs an idle machine that can be watched.

It is therefore **not** in `probe-funcsupport.js`'s default set. Pass
`--include-execprog` to add it, and only against a controller that is not cutting.

Under `--stub` it faults inside the DLL (access violation, not a Python exception, so it
cannot be caught): the stub answers an empty success and the handler writes `*length`
bytes from a reply it expects to be non-empty. `probe-dll-opcode.py` skips it in stub
mode for that reason.

### Series support — several of these are HSSB-only or absent on older CNCs

From each function's `<support>` table (`O` = both, `E` = Ethernet only, `H` = HSSB only,
`X` = cannot be used). This project is Ethernet, so **`H` and `X` both mean "not on this
machine"**:

| call | 15 | 15i | 16/18/21 | 16i/18i/21i-B | 0i-D/F | 30i-A/B |
|---|:--:|:--:|:--:|:--:|:--:|:--:|
| `pmc_rdpmcrng` | H | O | H | O | O | O |
| `cnc_rdcncid` | X | X | X | X | O | O |
| `cnc_rdzofs` / `cnc_rdzofsinfo` | H | O | H | O | O | O |
| `cnc_rdseqnum` | H | O | H | O | O | O |
| `cnc_rdcommand` | X | O | X | X | O | O |
| `cnc_rdopmsg3` | H | O | X | O | O | O |
| `cnc_statinfo2` | X | X | X | X | O | O |
| `cnc_rdproginfo` | H | O | H | O | O | O |
| `cnc_rdpm_item` | X | X | X | O | O | O |
| `cnc_rdalminfo` | H | O | H | O | O | O |
| `cnc_rdspgear` / `rdspload` / `rdspmaxrpm` | H | O | H | O | O | O |
| `cnc_rdblkcount` | H | O | H | O | O | O |
| `cnc_gettimer` | H | O | H | O | O | O |

`cnc_rdcommand` additionally says "use `cnc_modal` instead" for 15, 16i/18i/21i,
0i-A/B/C and Power Mate i — a different struct and a different type enum, so it is a
separate decoder, not a fallback.

**Do not put these in `All Data`'s mandatory path.** On an older machine each one costs a
round trip and returns `EW_FUNC` (1) or `EW_NODLL` (-15); the node's `read()` helper
already degrades that to `null` plus an `errors[key]` entry, which is the right contract,
but a per-poll error on every old machine is noise.

### What was verified on 10.192.232.189

`node tools/probe-funcsupport.js 10.192.232.189 8193` — 46 probes, **45 `EW_OK`**, 0
`EW_NOOPT`, 1 other. The one non-OK is `cnc_rdparam` (`0x0e`), which is the 16/18/21i
form of `cnc_rdparam3` and is *expected* to answer `EW_FUNC` on a 30i; the node only
tries it when `0x8d` comes back empty.

All 12 new functions answered `EW_OK` on this machine. That is one 31i, not a support
matrix — the table above is the vendor's, and the older series were not tested.

### Two decode faults a captured log caught

`logs/20261113-log.json` (an `All Data` poll of this machine) showed two fields that did
not match the machine, even though `errors` was empty — which is exactly the failure mode
the payload contract is meant to prevent: a wrong decode is not an error, it is a
plausible-looking number.

| field | logged | correct | cause |
|---|---|---|---|
| `program_memory.registered_programs` | `0` | `129` | the block is four longs; it was read as two shorts then two longs |
| `machine_state_ext.run_state` / `.motion` | `****` / `Stopped` | `STaRt` / `Moving` | sub1 starts at `aut`; it was read as if it began with `hdck`/`tmmode` |

Both were found by comparing against an independent read — the program directory for the
first, `cnc_statinfo` for the second — not by looking at the numbers. `tools/probe-log-audit.js`
reproduces the comparison, and `tools/verify-node-tier12.js` now asserts that
`status_info2` and `status_info` agree on every field they share.

**A third field looked wrong and was not.** `calendar` reported 17:35 while the poll
timestamp was 15:22 local. That is a real **133-minute offset in the CNC's own clock**, not
a decode fault: the hour is plausible, and a wrong `type` would have produced a nonsense
value like `8269` (which is what the earlier one-call version did). The CNC clock is a
machine setting; the node reports it as-is and does not correct it.


---

## Software / PMC title / group tool: opcodes captured 2026-11-16

Captured from the vendor library's own traffic — `Fwlib64.dll` driven through a local TCP
proxy at the 31i `10.192.232.189:8193`, both directions hexdumped. The capture ran
`cnc_rdtofsinfo` **first as a control**: its opcode is already known to be `0x0a`, and the
frame showed `func=0x000a`, so the capture could not be lying about which bytes carry the
opcode. Every call here is read-only.

| Function | Pair | Opcode | Wire arguments |
|---|---|---|---|
| `cnc_rdsyssoft3` | 1/1 | `0x01b8` | `(s_id, read_num, 0, 0, 0)` |
| `pmc_rdpmctitle` | **2/1** | `0x800b` | none |
| `cnc_rd2tlifedata` | 1/1 | `0x004d` | `(grp_no, use_no, 0, 0, 0)` |

`pmc_rdpmctitle`'s **2/1** pair is the same per-function trap as `pmc_rdalmmsg` and
`pmc_rdpmcrng`: the second command word is a path/unit selector, and `1/1` is answered
`EW_PATH` (11).

### Pinning response layouts with a byte-pattern stub

One real sample is not enough to prove a layout. This machine's PMC title decoded to
something plausible-looking but shifted, and there was no way to tell which field widths
were wrong from the values alone. The method that settles it:

1. Run `--stub`-style: a fake controller answers each function with a payload whose byte
   *i* is `i & 0xff`.
2. Ask the **real DLL** to decode it (`cnc_rdpmctitle`, `cnc_rdsyssoft3`, …).
3. Dump the struct the DLL filled in. Every struct byte names the wire offset it came from,
   so a field's width and offset are read off directly, and padding shows up as zeros.

This is what proved `pmc_rdpmctitle` is **256 bytes**, not the C struct's 380, with widths
`mtb[32] machine[32] type[32] prgno[4] prgvers[2] prgdraw[32] date[16] design[32]
written[32] remarks[32]`. Decoding with the header's `48/48/48/8/4/48/32/48/48/48` reads the
builder and model correctly and then shifts everything after `prgvers` by two fields — the
date lands inside the designer name — while still looking like a plausible payload.

### `cnc_rdsyssoft3` — `read_num` is the second argument

The captured request was `args=0 40 0 0 0` for `cnc_rdsyssoft3(s_id=0, read_num=40)`.
Putting `read_num` in the fourth slot (the shape every other read here uses) is answered
`EW_LENGTH` (2), which reads like a bad length rather than a misplaced argument.

Reply: `read_num(i16) | all_num(i16)` then `read_num` records of
`soft_id(i16) | soft_series[5] | soft_edition[5]` = **12 bytes**, which does match the C
struct. Measured on the 31i: `read=20 all=20`, 4 + 20×12 = 244 bytes, ids
`0x0101 … 0x0a18`. Paging follows the spec (`s_id = last + 1`); the node stops on a short
page, on reaching `all_num`, or at the highest id the spec defines, because a loop with no
upper bound keeps a controller that always answers a full page busy.

`all_num` is the **count of software entries**, not the highest `soft_id` — a machine with
20 entries and an id as high as `0x0a18` is normal.

### `cnc_rd2tlifedata` — six widened longs, not the C struct

The C `IODBTD` is `short datano | short type | long tool_num | long h_code | long d_code |
long tool_inf` = 20 bytes. The wire is **24 bytes: six 4-byte longs**, with `datano` and
`type` widened. Measured `grp_no=1, use_no=0`:

```
00 00 00 01 | 00 00 00 01 | 00 00 00 01 | 00 00 00 00 | 00 00 00 00 | 00 00 00 01
grp 1       | use 1       | tool 1      | h 0         | d 0         | info 1
```

Reading the first two as shorts gives `grp_no=0, use_no=1` — a plausible pair, and wrong.
The record also starts after a 4-byte prefix, so the tail is what gets decoded.

`h_code` is the tool **length** compensation number and is what the Z geometry offset must
be looked up with; `tool_num` is only the pot number. They coincide on this machine (both
`1` for group 1) but are different fields.

A `grp_no` the controller rejects answers `EW_NUMBER` (3) — the normal reply for a group
with no current tool, not a fault.

## Tool life `geometry_z`: how the value is resolved

The platform infers an actual tool change **only** from this value changing, so a group
whose Z cannot be resolved must stay `null` — `"0"` would read as a real offset of zero and
a null-as-zero would invent a change on every poll.

Three steps, per group:

1. `cnc_rd2tlifedata(group, 0)` → the group's current tool; use `h_code`, falling back to
   `tool_num` when `h_code` is 0.
2. `cnc_rdtofsr` → the offset table (one range read per type, shared by all groups).
3. Take that number's column, resolved **by label** — `tool length geometry` on M series,
   `Z geometry` on T series — not by a fixed type index, because the type numbers differ
   per machine.

Measured on the 31i at `10.192.232.189`, 23 groups: all 23 resolved, e.g. group 1 → tool 1
→ offset 1 → `"129.965"`. Cost: ~0.9 s for the `cnc_rd2tlifedata` calls plus the shared
offset-table read.

The payload field is one record per group, `{ offset, value, raw, dec }` (since 2026-12-06):
`offset` used to be a sibling `geometry_z_offset`, and `raw`/`dec` are carried so a consumer
can recompute or convert the number without re-reading the offset table. Compare `value`
for a tool change, not `raw`: `raw` is the same number at the controller's `dec`, so it is
stable, but `value` is what the README shows and what a flow logs. `null` still means the
whole record is absent.

Both reads are best effort. No tool-life option, an unreadable offset table, or a machine
with no Z column leaves the groups' `geometry_z` at `null` and the payload otherwise intact.

## Work zero offsets: `use_no` is a count, and `ALL_AXIS` batches the axes

`cnc_rdzofsinfo` reports the **number** of offsets, and the spec numbers them
`0 .. use_no-1`: `0` is the external work zero, `1..6` are G54–G59, `7..306` are
G54.1P1–P300. Measured on the 31i: `use_no = 307`, number 306 answers, number 307 is
`EW_NUMBER`. The node looped `1..use_no`, which dropped offset 0 and requested one number
that does not exist. Fixed 2026-11-17.

The axis argument takes `ALL_AXIS = -1`: one reply holds every axis of that offset,
measured at 256 bytes = 32 × 8-byte records, and the first `axis_count` records are
byte-identical to the per-axis reads. Records past the controlled axis count are zero-filled,
so the axis count — not the payload length — decides how many are real.

On a 307-offset 5-axis table that is 307 round trips instead of 1535: **21.5 s → 4.6 s**
measured on the 31i. The per-axis path is kept as the fallback for a controller that refuses
`ALL_AXIS`, but a *throw* from the batched read is propagated rather than caught — an
early version caught it and silently turned a bug (a mistyped constant) into a working but
5×-slow path.

## Tool offset unit: parameter 5001 bit 0

`cnc_rdtofsinfo` says nothing about units, so `Tool Offsets` also reads parameter 5001 and
takes **bit 0**: 0 = metric (`mm`), 1 = inch. Same source and same interpretation as the
C# collector, so the two agree. Measured `5001 = 64 (0x40)` → bit 0 clear → `mm`.

Best effort: if the parameter cannot be read, `unit` is `""` and `unit_source` says why.
A wrong unit is worse than an unknown one, so there is no `mm` default.

The outcomes are distinct, because a consumer cannot otherwise tell them apart:

| `unit` | `unit_source` |
|---|---|
| `mm` / `inch` | `parameter 5001 bit 0` |
| `""` | `parameter 5001 unreadable: <the error>` |
| `""` | `parameter 5001 read, value absent` |
| `""` | `parameter 5001 read, dec <n> — bit 0 not readable` |
| `""` | `parameter 5001 read, scaled value <v> — bit 0 not readable` |

`unreadable` is a failure that produced no reply at all (transport or session). A
controller *refusing* the parameter is not that: `readparam3` returns `null` rather than
throwing, so a refusal and an empty reply both land on `value absent`. Neither string
claims why the value is missing.

The two `not readable` rows exist because the attribute this controller reports for 5001 is
not settled: `cnc_rdparam3` returns the raw integer for attribute 0, but divides by `10^dec`
for a `real` (attribute 4), and both tables in §*cnc_rdparam3* list 5001. Only `dec = 0`
leaves bit 0 meaningful. Testing the decoded value for being an integer does not catch it:
a `real` `6500` with `dec 2` decodes to the whole number `65`, whose bit 0 is 1, which would
report a metric machine as `inch` under a `unit_source` claiming certainty. The decoder
therefore carries `dec` on the record and the node refuses the bit whenever `dec` is non-zero;
`tools/verify-decoders-offline.js` §11 checks all five rows, including the `6500/dec2` one.

## `cnc_rdprgnum`: the opcode is settled, the wire layout is not

`readprognum()` was the one call in `focas.js` whose opcode came in with the original
pyfanuc port instead of from a capture, so it was probed on 2026-12-03 with
`python tools/probe-layout-stub.py --target rdprgnum` (no controller; the bundled
`Fwlib64.dll` against a byte-pattern stub). Two things came out of it:

- **The request is `c1=1 c2=1 func=0x001c` with no arguments** — this target prints every
  DLL→CNC frame (the other targets only decode a reply), so this is the library's own
  traffic, not a guess.
- **The reply is 8 bytes**, and the bundled 4-digit DLL fills its `ODBPRO` shorts from wire
  **+2** and **+6**.

That last measurement does **not** settle the layout the way the other stubs in this repo
do. Two shapes consume those 8 bytes identically:

```
A   data(i32) | mdata(i32)                              <- what focas.js reads
B   dummy(i16) | data(i16) | dummy(i16) | mdata(i16)    <- the C struct with dummy[0] kept
```

A 4-digit DLL writes its `short data` at +2 in either case, so a byte-pattern reply cannot
separate them — the same trap the section above warns about, in the one place the stub
cannot help. `focas.js` reads A because every other record in the file is the widened-long
form (the C `dummy` is dropped and `short` becomes a 4-byte long), and because an 8-digit
program number cannot fit in a short at all.

**How to settle it, with one read on a machine:** poll Program Number on a controller whose
running program is known, say `O0123`. Reading `123` means A; reading `8060928`
(`123 << 16`) means B. If B turns out to be right, `readprognum()` needs
`readUInt16BE(2)`/`readUInt16BE(6)`, and §3.3 of `FOCAS_API_GUIDE.md` has to be consulted
for the 8-digit build. `tools/verify-decoders-offline.js` §13 pins layout A so the choice
cannot change by accident — it is not evidence that A is the wire.


---

## How `focas.js` maps onto the API

`focas.js` is a hand-rolled client for the FOCAS frame layer. Its shape, and why each part
exists:

- `encap(ftype, payload, fvers=1)` / `decap(data)` — frame building and parsing.
- `_reqSingle(c1, c2, func, v1..v5, payload)` — one sub-request. Returns `{ len, data }`;
  `{ len: 0, data, error }` on a non-zero status; `{ len: -1 }` on a malformed or unexpected
  frame.
- `_reqMulti(list)` — several sub-requests in one frame. Used by `readaxes()` only, to fetch
  the position types in one round trip; every other multi-part read (`statinfo2`, the
  tool-life block) is separate `_reqSingle` calls whose results the caller assembles.
- `_recv()` — reads until `len(2)+10` bytes have arrived; **a timeout destroys the socket**,
  because a partially consumed frame leaves the stream desynchronised and the socket would
  then be unusable in a way that looks like a different bug.
- `connect()` — open handshake; frame type `0x0103` is reported as *all sessions in use*,
  never as a network fault.
- `destroy()` / `disconnect()` — `disconnect` writes the close frame and **does not wait**
  for the reply, then destroys the socket so no TIME_WAIT is left behind.

Design consequences that follow from measured behaviour:

1. **FOCAS is strictly sequential per socket.** One request in flight, one socket, and the
   node serialises its own polls. Parallelising calls would interleave frame reads.
2. **A field that fails degrades alone.** `EW_NOOPT`, `EW_PARAM`, a malformed reply — the
   field becomes `null` and the reason lands in `errors`. The poll never aborts, because one
   option this machine lacks is not a reason to lose the other 40 fields.
3. **`EW_HANDLE` and `EW_SOCKET` invalidate the session.** They are reported as themselves
   rather than as a generic failure, because a remote consumer has to tell "option not
   fitted" (ignore) from "session lost" (reconnect).

---

## Adding a FOCAS function: the procedure

Follow this order; skipping a step is how the mistakes recorded above happened.

1. **Check availability** in `All/flist_All.xml` (or the function page's Available-CNC
   table) for the series you are targeting. `X` means stop.
2. **Read the XML page** — prototype, arguments, return codes, CNC option, CNC parameter,
   CNC mode.
3. **Capture the opcode and its `c1`/`c2`** from DLL traffic:
   `python tools/probe-dll-opcode.py <ip> 8193` (or `--stub` with no controller).
   Compare the printed `c1=… c2=… func=0x… args=…` line, never a hexdump.
4. **Capture the response bytes** with a read-only probe against the machine, and/or pin the
   layout with a byte-pattern stub: `python tools/probe-layout-stub.py --target <call>`.
   One real sample is **not** enough — a shifted decode still looks plausible.
5. **Record the measurement in this file** with the machine, date and tool.
6. **Write the decoder** in `focas.js`, decode from the captured bytes, not from `Fwlib64.h`.
7. **Add a fixture** to `tools/verify-decoders-offline.js` or
   `tools/verify-tier12-offline.js`; a decoder with no offline fixture is unguarded.
8. **Run all offline verifiers** — `node tools/verify-decoders-offline.js`,
   `verify-tier12-offline.js`, `verify-node-toollife-offline.js`,
   `verify-node-alarms-offline.js`. They need no controller.
9. **If it becomes an `All Data` field**, add its stub to the offline node verifier as well —
   `verify-node-toollife-offline.js` asserts that a clean `All Data` run logs no warnings, so
   a new field with no stub fails the test.
10. **Update `README.md` and `fanuc-focas.html`'s help block** together if the payload shape
    changed.

Every probe in `tools/` is **read-only** by design: no write, reset, clear or mode change.
They are run against production machines — keep it that way.

## Whole-API read-only verification on 10.192.233.196 (31i, DMG MORI NH DMU), 2026-12-04
`node tools/verify-focas-api.js 10.192.233.196 8193` — **47 read-only requests, 61 assertions,
0 fail**. This is the first pass that checks *values* rather than decoders: the offline
verifiers replay captured bytes, and each `verify-node-*` script covers one area, so before
this nothing asserted that a decoded number was plausible for the machine that produced it,
nor that two independent calls agreed.

Every request is a read (`cnc_sysinfo`, `statinfo`, `rdprgnum`, `rdprogdir`, `rdproginfo`,
`rdaxisnum`, `rdaxisname`/`rdspdlname`, `rddynamic2`, `rdmacro`, `rdactf`, `rdacts`,
`rdsvmeter`, `rdspmeter`, `rdtofsinfo`, `rdtofs`/`rdtofsr`, `rdtlinfo`, `rdngrp`, `rdusegrpid`,
`rdgrpinfo4`, `rd2tlifedata`, `rdzofsinfo`, `rdzofs`, `rdseqnum`, `rdcommand`, `rdalmmsg`,
`alarm`, `pmc_rdalmmsg`, `gettimer`, `statinfo2`, `rdblkcount`, `rdpm_item`, `pmc_rdpmcrng`,
`rdsyssoft3`, `pmc_rdpmctitle`). One pass, 150 ms between requests, no retry. A socket
timeout or malformed frame aborts the run instead of queueing more requests, because
`focas.js` destroys the socket on timeout and every later request would fail for a reason
unrelated to itself.

Machine: `cnctype="31" series="G40A" version="50.0" mttype=" M" maxaxis=32` with **5 real
axes** — so the oversized position blocks and the 32-record `ALL_AXIS` workpiece-offset
reply are both exercised on the machine, not only in a fixture.

Measurements this pass pinned, beyond what was already recorded:

| Call | Wire facts confirmed on this machine |
|---|---|
| `cnc_rdtlinfo` (`0x1c4`) | `max_group=256 max_tool=4 max_minute=100000 max_cycle=99999999`. The last value is the field-wide **"unlimited"** high value, not a fault; a plausibility check that rejected it was wrong, not the decoder. The leading extra long (+4 offset) is applied correctly — reading at +0 would have shifted every limit. |
| `cnc_rdgrpinfo4` (`0x1c1`) | 28-byte records, `grp_no` ascending from 1; group 1 reports `n_tool=1 count_value=13680 counter=5728 count_type=1` → 13 680 minutes life, 41.8 % used. Ten groups answered as one page, well under the 103-entry refusal point. |
| `cnc_rd2tlifedata` (`0x004d`) | group 1 → `grp_no=1 use_no=1 tool_num=1 h_code=1 d_code=1 tool_info=1`. `grp_no` is only `1` because the record is read as six widened longs; the two-short reading gives `0`. |
| `cnc_rdzofsinfo` (`0x0d`) | `use_no=307`. The node's `0..use_no-1` loop was confirmed right at its lower bound: offset **0** (the external zero) answers, so starting at 1 would silently drop it. |
| `cnc_rdzofs` (`0x0b`) | the `ALL_AXIS` form replies **32 records (256 bytes)**, and the first equals the per-axis read of offset 1 (`raw=-299015 dec=3 → -299.015`). Cross-checked, not assumed. |
| `cnc_rdtofs` / `cnc_rdtofsr` (`0x08`) | single form `(number,number,1000+type)` type 3 → `130.372`; range form `(1,5,0)` returns exactly 5 records with **no header** (a header would shift every offset), and its record 0 equals single type 3 — the documented `range 0 == single 3` mapping. A second single read (type 0) gave `-0.015`, so the value/dec pair is not a constant. |
| `cnc_rdtofsinfo` (`0x0a`) | `ofs_type=0 use_no=99` → "memory A", 99 offsets. Only the 4-short reading yields an enum value the spec admits. |
| `cnc_statinfo2` (`0xe2`+`0xe1`) | `hdck=0 tmmode=3`, and its seven shared shorts **byte-equal** to `cnc_statinfo` (`aut=1 run=3 motion=1 mstb=0 emergency=0 alarm=0 edit=0`). This is the check that catches the "sub1 starts at `hdck`" fault recorded above. |
| `pmc_rdpmcrng` (`0x8001`) | `D100..D103` as bytes → `[34,5,3,20]`; the same range as two words rebuilds word 0 as `0x0522` from bytes 0/1, i.e. the byte layer is little-endian inside each word as recorded. `R0` answers too, so this is not a D-table quirk. |
| `cnc_rdcommand` (`0x97`) | 14 modal records (`D8 E- F450 H9 L- M1-496 N20 O904 S3500 T17`, M2..M5 empty); every `present` flag recomputed from `flag & 0x0800` matched. Modal `F=450` while `cnc_rdactf` read `400` on the first pass and `450` on a second, i.e. **commanded vs actual** — they track each other while a block executes and diverge otherwise, so asserting equality would have been wrong (the smoke test now only reports the pair). Commanded set (`type=-2`) gave `X -12.310 / Y 0 / I 36.339 / J -5.059` with `dec_val=3`, the one place the `3` in the log came from. |
| `pmc_rdpmctitle` (`0x800b`) | `mtb="DMG MORI CO., LTD." machine="NH DMU SERIES" type="F31iB PMC" prgno="1967" prgdraw="6L8119678A" date="2022.05.27"`. With the 48-byte header widths every field after `prgvers` would be two off; the 256-byte layout is the one that yields a date. |
| `cnc_rdsyssoft3` (`0x01b8`) | 20 entries, ids ascending, first `0x0101`, all ≤ `0x0a18`, `G40A`/`50.0`. One page, so the paging loop beyond page 0 is still unexercised. |
| `cnc_gettimer` (`0x45`) | 2026-12-04 09:11:02, and two seconds later on the second read. The unasked half carries stale bytes, so a value like `8269` appears in the wrong half if the two calls are merged; none did. |
| `cnc_rdpm_item` (`0xbe`) | 80-byte records; on this machine all ten are **unset** (`name=null type=0 total=0 remain=0 stat=0`) — a legitimate result, and it is why the check accepts type 0 rather than demanding a populated item. |
| `cnc_alarm` / `cnc_alarm2` (`0x1a`) | no alarm: `status=0 bits=[]`, `readalmmsg` → `[]`, `pmc_rdalmmsg` → `read_num=0 exist=-1`, agreeing with `statinfo.alarm=0`. **The alarm *content* layouts are still pinned only by fixtures.** |
| `cnc_rdsvmeter` (`0x56`) | load and current both give 5 entries with a different `dec` per selector (0 for %, 2 for amps). |
| `cnc_rddynamic2` (`0x26`) | ABS/REL/REF all exactly 5 values on a `maxaxis=32` machine: the oversize block is bounded by the real axis count and no undefined slot leaked through. |

**One log oddity, explained by the spec, not a fault.** `tools/verify-focas-api.js` printed
`dec = 65535` on a modal record. `cnc_rdcommand.xml` says `dec_val` is *the number of decimal
places* and gives no field for "no value"; an address the block does not set (`E`, `L` here)
carries `flag=0` (no bit 0x8000) with `cmd_val=0` and a stale `dec_val`. So `decodeCommand`'s
rule — scale only when `dec` is 0..9, otherwise keep the raw value — is the right one, and the
`present` flag is what distinguishes "no command" from "command is zero".

**What this pass cannot show.** It ran while the machine was in `MEMory`/`STaRt`; alarm
messages, an `EW_NOOPT` option, `cnc_rdcommand` on a 16/21i, and any paged `cnc_rdsyssoft3`
path were unexercised. A decode that only fails under those conditions is still unguarded —
the offline fixtures remain the guard for them, which is why both are run.

## `cnc_rdparam3` real (attr 4) parameters: `dec` is the i16 at +6, not the i32 at +4
Measured 2026-12-04 on **two** 31i machines — `10.192.233.196` (`G40A` `50.0`) and
`10.192.232.190` (`G40A` `60.0`), both `maxaxis=32` with 5 real axes — by
`node tools/verify-focas-api.js <ip> 8193`.

The slot is the same 8-byte shape as `cnc_rdmacro` and the load meters:

```
value(i32) | format(i16) | dec(i16)
```

Param 1320, axis 1, on both machines: `00 00 03 e8 | 00 0a | 00 03` → `1000 / 10^3 = 1`.

**The fault.** `parseParamBody` read `dec` as `chunk.readInt32BE(4)`, which spans the
`format` and `dec` halves: `00 0a 00 03` = **655363**. Every real parameter then evaluated
to `1000 / 10^655363 = 0` — not an error, not `null`, but **a plausible-looking zero**,
which is the failure mode this project treats as the dangerous one.

**Impact, measured on the node's own calls.** `All Data`, `Timers` and `Part Count` read
6750–6758, 6711, 6712, all of which answer **attr 3** (2-word with axis) — unaffected.
The blast radius is `Parameters` for any attr-4 number the flow asks for, plus
`readLengthUnit()`'s 5001 read when a controller reports 5001 as attr 4 (neither machine
does; both report attr 0). So the visible symptom was: **a real parameter read through
`Parameters` always came back `0`**.

**Why the fixtures did not catch it.** The only attr-4 fixture was param 5001,
`00 00 00 40 | 00 00 00 02`. Its dec word's low half is also `2`, so the i32-at-+4 and
i16-at-+6 readings agree — and 5001's true value is 0 on the machines where it was
captured, so any wrong decode also looked right. `verify-decoders-offline.js` now carries
the real 1320 bytes (`1000/dec3 → 1`, plus a `99999.999` row), which distinguishes the
two readings; the same bytes were read on both machines before being committed as a fixture.

**Second symptom, same misunderstanding.** `values.dec` was assigned inside the per-axis
loop, so the *last* slot won. Slots past the real axis count carry leftover bytes, not a
decimal count: on param 1320 the per-slot `dec` reads `3,3,3,3,3,0,0,…`, but a stale tail
slot reported `20520` (196) and `10000` (190), and on 5001 `8269`. `readLengthUnit()` treats
any non-zero `dec` as "bit 0 not readable", so a metric machine would have reported **no
unit at all**. `dec` is now taken from the first slot only.

| what | before | after |
|---|---|---|
| param 1320 axis 1 (`1000`, dec 3) | `0` | `1` |
| param 1320 axis 4 (`99999999`, dec 3) | `0` | `99999.999` |
| param 1420 axis 1 (`50000000`, dec 3) | `0` | `50000` |
| `record.dec` for 1320 | `655360` / `665360` / `20520` / `10000` | `3` |
| `record.dec` for 5001 (attr 0) | `8269` (stale slot) | absent, as it should be |

Both machines: **59 read-only requests, 72 assertions, 0 failures** after the fix; the four
offline verifiers also pass.

## Spindle load meters: `0x40`'s first argument is a selector, not the C `type`
Measured 2026-12-04 on the 31i `10.192.233.196`, by driving `Fwlib64.dll` through
`tools/probe-dll-opcode.py`'s local proxy **and** reading the same machine with `focas.js`
in the same second. Two independent facts, not one plausible sample.

### What the vendor library actually sends

```
cnc_rdspmeter(type=0)  →  0x40  args=[4, -1]     spindle load meter (%)
cnc_rdspmeter(type=1)  →  0x40  args=[5, -1]     spindle motor speed (rpm)
cnc_rdspload()         →  0x40  args=[0, -1]     (same quantity as 4, different sample)
cnc_rdspmaxrpm()       →  0x40  args=[1, -1]     maximum rpm, NOT the current one
cnc_rdspgear()         →  0x40  args=[2, -1]     gear ratio
```

The reply is a 64-byte, `maxaxis`-sized block of 8-byte records
`value(i32) | unit(i16) | dec(i16)`. Only the first `count` slots are valid.

### The fault this replaced

`focas.js` sent `args=[0, -1]` for "load" and `args=[1, -1]` for "motor speed", reading the
C `type` enum straight onto the wire. Both selectors answer `EW_OK`, so neither looked wrong:

| sel | what it really is | same second, this machine |
|---|---|---|
| 0 | spindle load, one sample | 148–162 %, varies per call — this is what `cnc_rdspload` uses |
| 1 | **maximum** rpm | **4096** constant; tracks parameter 3736 (4095 → 4096 when the limit changed) |
| 3 | commanded speed | 3500, equals the modal `S` word |
| 4 | **always 0** | the library sends this for `cnc_rdspmeter(type=0)`; a second DLL call through the same proxy read `cnc_rdspload` (sel 0) at 62 while `cnc_rdspmeter(type=0)` read 0 |
| 5 | actual motor speed | 2500, **equals `cnc_rdacts`** (2500) |

So `readspmeter(1)` — the "spindle motor speed" reader — was reporting the machine's
**rpm ceiling**, not its speed. On a spindle turning at 2500 rpm it returned 4096, and that
number never moved when the speed did.

**The library's own selector for `type=0` is the one that does not work here.** `sel 4` is
identically 0 on this machine while `sel 0` carries the live load, so following the vendor
traffic for that half of the call would have shipped a field that reads zero forever. Load
comes from `sel 0`, speed from `sel 5`; both were then cross-checked against independent
calls (`cnc_rdacts`, the modal `S` word) before being written down. The mapping in `focas.js`
is therefore `0 → sel 0` and `1 → sel 5`, which is *not* the library's own mapping.

The confirming cross-check is `cnc_rdacts` (`0x25`), an entirely different function: at the
moment `sel5` read 2500 and `sel3` read 3500, `cnc_rdacts` read 2500 and the modal `S` word
read 3500. A wrong selector cannot produce that agreement by accident.

### `cnc_rdspdlname`: `0` is not the same as `ALL_SPINDLES`

The vendor library sends `args=[-1]` for `cnc_rdspdlname` (`0x8a`), not `0`:

| `data_num` | reply length | meaning |
|---|---|---|
| `0` | **4 bytes** | one name |
| `-1` | **20 bytes** | every spindle name |
| `1` | 4 bytes | one name |
| `2` | `EW_ATTRIB (4)` | rejected |

`0x89` (`cnc_rdaxisname`) is the opposite — the library sends `0` there and `0` returns all
names. The two calls need **different** values, which is exactly the kind of "the pair is
per-function" trap this project already recorded for `c1`/`c2`.

### Fixed

| file | change |
|---|---|
| `focas.js` | `SPMETER_SELECTOR` maps the public `type` 0 → selector 0 (load), 1 → selector 5 (speed); `readspindlenames` sends `ALL_SPINDLES (-1)` |
| `focas.js` | the measured selector table is now a comment above `LOADELM_STRIDE` |

Offline verifiers pass (4/4) and `tools/verify-focas-api.js` passes 73 assertions on this
machine. `readspmeter(1)` now returns 4000 on a spindle turning at 4000 rpm while `sel1`
reports 4681 (the ceiling) — the two are distinguishable, which they were not before, and the
API verifier asserts that `readspmeter(1)` equals `cnc_rdacts` and that `sel1` does not.

### Cross-machine confirmation, 2026-12-04

`node tools/verify-load.js <ip> 8193` on three controllers. Each run is one connection,
150 ms between requests, every request a read.

| machine | type | spindle | sel1 (ceiling) | sel5 (actual) | `cnc_rdacts` | verdict |
|---|---|---|---|---|---|---|
| `10.192.233.196` | 31i `G40A/50.0`, M | 1 | 4681 | 4000 | 4000 | PASS |
| `10.192.232.190` | 31i `G40A/60.0`, M | 1 | 2690 | 2299 | 2300 | PASS |
| `10.192.233.93`  | 31i `G413/70.0`, TT (2 spindles) | 2 | 1097 | 336 | 335 | PASS |

So the `sel5 = cnc_rdacts` identity holds on three machines whose ceilings (1097 / 2690 /
4681) differ from their speeds. On none of them does `sel1` track the running spindle — it
is the ceiling on all three, which is exactly the number the old code reported as "motor
speed".

**What the TT machine added.** `10.192.233.93` is `G413/70.0`, `mt_type="TT"`, with **two
spindles**, and it behaves differently in five ways that the single-spindle M machines
cannot show:

1. **Spindle slot is not spindle number 1.** `readspmeter(1)` returned `[344, 0]` and
   `cnc_rdacts` returned `341` — the running spindle was **slot 1**, not slot 0. The reader
   returns one record per spindle in spindle order, so a caller must match a spindle by
   position, not assume index 0 is the one turning.
2. **Load legitimately exceeds 100 %.** `readspmeter(0)` read `588` while cutting. A
   `<= 400` plausibility bound (written from the single-spindle machines) would have
   failed here; the meter's own range, not a percentage, is the bound.
3. **The undefined tail slots are visible.** `0x56` always replies with `maxaxis` (32)
   slots of 8 bytes and only the first `axes` are real. On `.93` the tail's `+6` word read
   `8276` and `7` — the same leftover-content phenomenon already recorded for
   `cnc_rdparam3`. A decoder that scanned `data.length` instead of the axis count would
   divide by `10^8276`.

4. **The tool-offset range/single type mapping does not hold.** On the M machines
   `range type 0` equals `single type 3` (both 130.372). On this TT machine `range type 3`
   carries the Z geometry value (`-211.543`) which is what `single type 3` returns, while
   `range type 0` returns 0. `focas.js` labels types through `tofsTypeName()`, which already
   switches on `mt_type`, but the *range*→single mapping is a separate table and is not
   adjusted — recorded here, asserted only on M machines.
5. **`cnc_rdtlinfo` / `cnc_rdngrp` / `cnc_rdusegrpid` / `cnc_rdgrpinfo4` /
   `cnc_rd2tlifedata` all answer `EW_NOOPT (6)`.** This machine has no tool-life
   management option. That is the "option not fitted" path the payload contract was built
   for — and the first time any of it was exercised on real hardware, since the other two
   machines have the option.

**What an idle machine cannot prove.** On one run `10.192.233.196` was stopped: speed,
feed and every selector were 0. Selector identity is undecidable there, so
`verify-load.js` reports `INCONCLUSIVE` rather than `PASS` or `FAIL`, and re-running while
the spindle turned gave `sel1=4681` / `sel5=4000` / `cnc_rdacts=4000`.

### Re-checked against the SDK itself, 2026-12-04

`focas.js` was compared against `Fwlib64.dll` calling **the same machine in the same
second**, on all three 31i controllers. One correction to the scaffolding matters: `ODBSPLOAD`
holds **two** `LOADELM` (`spload` then `spspeed`), so `cnc_rdspmeter(type=1)` writes into
`spspeed`, not `spload`. Reading only one `LOADELM` makes every `type=1` result look like 0 —
that mistake was made here first and produced a false "the SDK returns 0" conclusion.

| quantity | SDK call | selector on the wire | SDK value | `focas.js` | verdict |
|---|---|---|---|---|---|
| servo load % | `cnc_rdsvmeter` | `0x56[1]` | `22, 32, 12, 0, 20` | `0x56[1]` → abs → `14, 34, 12, 0, 25` | same call, same |abs| rule |
| servo amps | (`0x56[3]`) | `0x56[3]` | dec 2 | dec 2 | identical |
| spindle speed | `cnc_rdspmeter(type=1)` | **`0x40[5]`** | `spspeed = 2799`, `unit = 1` | `readspmeter(1)` → `0x40[5]` = `2799` | **identical** |
| spindle load | `cnc_rdspmeter(type=0)` | **`0x40[4]`** | `spload = 0` | `readspmeter(0)` → `0x40[0]` = `164` | **different call** |
| spindle load | `cnc_rdspload` | `0x40[0]` | `data0 = 171` | `readspmeter(0)` → `0x40[0]` = `164` | same call |

**The two load sources are not the same on `10.192.233.196`.**
`cnc_rdspmeter(type=0)` sends `0x40[4]` and that selector is identically 0 on this machine,
while `cnc_rdspload` sends `0x40[0]` and gets a live percentage. `focas.js` takes the load
from `0x40[0]`, so `readspmeter(0)` reports a real number where the SDK's
`cnc_rdspmeter(type=0)` would report 0. On `10.192.232.190` both read the load (SDK `3`,
wire `101`), and on `10.192.233.93` both read 0 because the machine was idle.

That is a deliberate, documented divergence rather than an accident: the public `type`
still means "0 = load, 1 = speed" as the spec says, but the wire selector is chosen per
quantity from what actually carries data on these machines.

**`unit` is not on the wire.** `cnc_rdsvmeter.xml` says `unit` is "Always 0 (=%)", and the
SDK reports `unit = 0` for the servo meter and `unit = 1` for motor speed — yet the byte at
`+4` of every record is `00 0a` on every machine and at both `.96's` servo/current selectors.
So the field the wire carries is not the C `unit`, and `focas.js` leaving it as the raw `10`
without interpreting it is correct. `readspmeter()` takes the magnitude of every value, which
matches what the SDK does: the raw wire was `[-100, -51]` where the SDK reported `[51, 44]`.

### The load selector was reverted to the SDK's own, 2026-12-04

The previous revision mapped `readspmeter(0)` (logical `type=0`, spindle load) onto
`0x40[0]` because `cnc_rdspload` uses that selector and it returns a moving number, while
`0x40[4]` — the selector `cnc_rdspmeter(type=0)` actually sends — is identically 0 on this
31i. That substitution is now **reverted**: `type=0` sends `0x40[4]`, the SDK's selector.

Why. A value that moves is not the same as a value whose meaning is known, and `0x40[0]`
failed every sanity check for a spindle load:

| observation | `0x40[0]` |
|---|---|
| stable cut, 2500 rpm, 300 mm/min, feed constant | swings **123..167** between samples |
| spindle turning, **`feed=0`, not cutting** | still **~153** |
| idle spindle (`10.192.233.93`, 0 rpm) | 0 |
| relation to the servo load meters | none — servo X/Y/Z stayed 12..62 % throughout |
| what the SDK returns for `cnc_rdspmeter(type=0)`, same second | **`spload = 0`** |
| what `cnc_rdspload` returns | 171 — but that lands in `ODBSPN.data[]`, a bare `short`, **not** `ODBSPN`'s `LOADELM` with `dec`/`unit` |

So `0x40[0]` is `cnc_rdspload`'s number, not `LOADELM`'s, and 150 % at an idle spindle is
not a load. Reporting `0` because that is what the controller answers for the load selector
is the honest result; reporting a swinging, unclamped number as "spindle load %" is the
"plausible number from an unidentified source" failure this project keeps being bitten by.

`readspmeter(1)` (speed) is unaffected and still verified: selector 5, equal to `cnc_rdacts`
on all three machines.

## 2026-12-07 — 负载表回到平铺平行数组：`servo_load_percents` / `servo_axes` 等

**决定。** 三个负载类读数改为**数值数组 + 名字数组**，同序同长：

```json
"servo_load_percents":  [20, 61, …]      "servo_axes":    ["X", "Y", …]
"servo_current_amps":   [2.67, …]         "servo_axes":    ["X", "Y", …]   ← 同一份
"spindle_load_percents": [0]              "spindle_names": ["S"]
```

**为什么推翻了 2026-12-06 的逐轴记录。** 那条记录形状把名字和值绑在一起，好处是
不会错配；代价是每一项是一个对象，Node-RED 流程里取值要写
`axes_data.servo_load[2].percent`，而平台侧要的是 `servo_load_percents[2]`。用户选择了
这种取值的简单性。

**名字丢失的防护仍然保留。** 平行数组的风险是按下标错配，所以节点**宁可不报也不报错
名的值**：`readaxisnames` 返回的条数少于数值条数时整块降级（抛异常 → All Data 里该
字段为 `null`），绝不输出 `[20, 61]` 配 `["X"]`。这条断言在
`verify-node-toollife-offline.js` §6。

**`cnc_rdaxisname` 现在每一轮只读一次（1 次往返，原来 2 次）。** `servo_load_percents`
与 `servo_current_amps` 共用同一份轴名，按连接缓存在 `focas._axisNames` —— 与
`_axnum` 缓存同一个理由（轴名在一条连接内不会变）。`All Data` 的往返数因此比 2026-12-06
又少一次。

**缓存必须在每次调用都校验条数（review 后修正）。** 最初只在填充缓存的那一次校验，返回
时不再检查。两个表的**值**条数各自受限于回包长度（`_loadReadings` 按 `data.length` 截断），
所以一个截断的回包会让两个表不等长：后一个调用拿到发起调用时的名字列表，两个数组就
对不上，而且**没有任何报错**。实测（桩）：`servo_load` 回 3 条、`servo_current` 回 5 条时，
旧实现发出 `loads=[20,61,11]` 配 `axes=["X","Y","Z","B","X2"]`，`errors: {}`。

现在的做法是每次调用都用调用方自己的 `count` 切片，并在 `fnAxesDataAll` 里再守一道：
两个伺服数组必须等长，否则整个 `axes_data` 降级为 `null`，原因写进 `errors.axes_data`。
一个 `servo_axes` 无法同时正确地索引两个不同长度的数组，宁可没数据。
（单读一个子类型仍然可用：它拿到的名字列表已按自己的长度切好。）

守卫在 `verify-node-toollife-offline.js` §6/§6b：§6 断言报错并点名是哪个表；§6b 用 3/5
不等长的桩驱动真实的 `all`，断言降级与错误文字。两条都已反向验证（回退修复后失败）。

**改到的地方。** `fnAxesData` 三个 case + 新增 `servoAxisNames`、
`verify-node-toollife-offline.js` §4/§6、`verify-node-load.js`、`verify-axes-vs-sdk.js`
标题、`README.md` 两处示例与说明、`fanuc-focas.html` 的 Axes Data 条目、
`docs/PIPELINE_TEST.md` 字段列。解码器、opcode 都没动。

**未测。** 形状变更由离线 verifier 守；真机的 `verify-node-load.js` 下次跑时要确认新键名。

## 2026-12-06 — 负载表改成逐轴记录（已于 2026-12-07 推翻，保留作为记录）

**当时的决定。** 三个负载类读数都是**一条记录一个轴/主轴**，名字与值在同一个对象里：

```json
"servo_load":     [ { "name": "X", "percent": 12 }, … ]
"spindle_load":   [ { "name": "S", "percent": 0  } ]
"servo_current":  [ { "name": "X", "amps": 1.85 }, … ]
```

**演变。** 先试过 `{ percents, axes }` 这种命名对象，它解决了“三个平铺键”但不解决
**两个平行数组**：按下标去对名字仍是错配现场，而错配出来的是一个看着完全合理的
轴名。名字跟着值走之后，这个失效模式根本不存在。
`spindle_load_percent`（第一个主轴的标量副本）也一并删了：单主轴机就是一个一元数组，
而标量与数组在部分失败时会不一致。

**电流为什么单独一条。** 安培与百分比是两个量，合进同一个 `servo_load` 会让人以为
可以互换。它现在有与两表同形状的 `servo_current`（字段名 `amps`），
不再是 `servo_load_current_amps` + `servo_load_axes` 这对平行数组。

**改到的地方。** `fnAxesData` 三个 case、`verify-node-toollife-offline.js` §4（新形状 +
六个旧键必须不存在）、`verify-node-load.js`、`verify-axes-vs-sdk.js` 标题、`README.md`
两处示例与说明、`fanuc-focas.html` 的 Axes Data 条目、`docs/PIPELINE_TEST.md` 字段列。
解码器、opcode、名字读取都没动。

**未测。** 没上真机——形状变更由离线 verifier 守。真机的
`tools/verify-node-load.js` / `verify-axes-vs-sdk.js` 下次跑时要确认新键名存在。

asserts the *shape* (one record per spindle) instead of a plausible magnitude, with the
controller's answer printed beside it.

> The field names quoted above are the ones that section was written against. On 2026-12-06
> both meters became an array of `{ name, percent }` records — so the values and the
> argument above stand, the key names do not. See *负载表改成逐轴记录* above.

**Provenance correction.** The earlier table in this file said `cnc_rdspload = 0x40[0]` and
`cnc_rdspmaxrpm = 0x40[1]`, which is right, but it also implied `cnc_rdspmeter(type=0)` was
that same call. It is not: `cnc_rdspmeter` sends `4` for load and `5` for speed, captured
from `Fwlib64.dll` on 2026-12-04 on all three machines.

## Axes Data vs the SDK, quantity by quantity, 2026-12-04

`node tools/verify-axes-vs-sdk.js <ip> 8193` — takes a `Fwlib64.dll` snapshot and then the
node's own read, and compares all nine sub-types. Three 31i: `.196`, `.190`, `.93`. All PASS.

| node sub-type | SDK call | verdict |
|---|---|---|
| `feedrate` | `cnc_rdspeed(-1).actf` (`SPEEDELM`, unit 0 = mm/min) | equal |
| `spindle_speed` | `cnc_rdspeed(-1).acts` (unit 2 = rpm) | equal |
| `servo_load_percents` | `cnc_rdsvmeter` (`ODBSVLOAD`) | per-axis equal to the SDK's magnitude |
| `servo_current_amps` | no separate call — `cnc_rdaxisdata(cls=2,type=2)` decomposes to `0x56[3]`, the same selector the node uses | shape and magnitude only |
| `spindle_load_percents` | `cnc_rdspmeter(-1).spload` | equal (both `0` on these machines — see above) |
| `abs_pos` | `cnc_rdposition(-1).abs` | per-axis equal |
| `machine_pos` | `.mach` | per-axis equal |
| `rel_pos` | `.rel` | per-axis equal |
| `dist_to_go` | `.dist` | shape only — by definition it changes with every move |

**Two facts this pinned, both of which change how a test must be written.**

1. **`cnc_rdposition(-1)` returns all four position families in one call; the node sends four
   separate `0x26` sub-requests.** So SDK and node read the machine at different instants.
   Measured on `.190`: one SDK round trip is **40 ms** and the X axis moves **0.165 mm** at
   600 mm/min; the node's four sub-requests plus the SDK snapshot span about 0.3 s, so the
   two readings legitimately differ by up to ~3 mm. A `±0.01` comparison against a moving
   machine fails on timing, not on decoding — that is what the first run of this test
   reported, wrongly. The script now scales the tolerance by `feed × 0.3 s`.
2. **`dist_to_go` cannot be compared across time at all** — it is "how far is left", so every
   step recomputes it. The first version compared it per axis and "failed" by 4 mm for exactly
   that reason.

**Units the SDK reports on these machines.** `POSELM.unit` is `0` (mm) for X/Y/Z and `2`
   (degree) for B — the node carries no unit for positions, so this is a decode fact worth
   recording rather than a defect. Axis names from `POSELM.name` are `X Y Z B X`, i.e. the
   5th axis is named `X` again (`X2` in `cnc_rdaxisname`), which is a CNC-side naming
   question, not a wire one.

## Tool Life / Tool Offsets vs the SDK, 2026-12-04

`node tools/verify-tool-vs-sdk.js <ip> 8193` — SDK snapshot via `Fwlib64.dll` (`cnc_rdtlinfo`,
`cnc_rdngrp`, `cnc_rdusegrpid`, `cnc_rdgrpinfo4`, `cnc_rd2tlifedata`, `cnc_rdtofsinfo`,
`cnc_rdtofs`), then the node's own `tool_life` / `tool_offsets` payload, field by field.
Three 31i: `.196`, `.190` pass; `.93` passes with one skip (no tool-life option).

### Two real faults this found

**(1) `cnc_rdtofsinfo`: the fields are at `+2` and `+4`, not `+0` and `+2`.**

The C `ODBTLINF` is two shorts, but the wire answer is **8 bytes** and neither field is
where the struct says. Pinned with the byte-pattern stub
(`python tools/probe-layout-stub.py --target rdtofsinfo`): answering wire byte *i* with
`(i & 0xff)` made the DLL fill `ofs_type = 0x0405`, `use_no = 0x0203` — i.e. **`ofs_type`
comes from +4, `use_no` from +2**, with +0 and +6 unused.

The old decoder read `+0`/`+2`. On the real reply `00 00 | 00 63 | 00 02 | 00 00` that
gives `ofs_type = 0` (**memory A**) when the machine is memory **C** (`ofs_type = 2`) —
and 0 is a legal enum value, so the wrong answer looked like a right one. The SDK and the
machine disagreed with the node on all three controllers until this was fixed. The
`-----` case is worse than a cosmetic label: `readLengthUnit` and any consumer that keys
off "memory A/B/C" was reading the wrong table class.

**(2) The tool-offset range→single type mapping is per `mt_type`, and the T table is not a
mirror of the M table.**

`fnToolOffsets` reads the table with `cnc_rdtofsr` (one range call per type instead of 99
single calls) and needs the range selector that carries each spec-enum type. The M table
`{0:3, 1:2, 2:1, 3:0}` was hard-coded. Measured on the TT machine `10.192.233.93`
(`mt_type="TT"`) by comparing each `cnc_rdtofs(1, type=t)` against every range selector:

| spec type | single value | equals range |
|---|---|---|
| 0 (X wear) | -700 | **5** |
| 1 (X geometry) | -390600 | **1** |
| 2 (Z wear) | 250 | **7** |
| 3 (Z geometry) | -211543 | **3** |

So on a T machine the four types land on `{0:5, 1:1, 2:7, 3:3}` — not `3 - single`, and not
the same as M. With the M table the node reported `X geometry = -0.7` where the SDK says
`-390.6`, i.e. it showed the **wear** column under the **geometry** label: plausible, and
wrong. `fnToolOffsets` now picks the table from `sysinfo.mttype`, the same discriminator
`tofsTypeName()` already used for the labels.

### Everything that matched

| quantity | SDK call | result |
|---|---|---|
| `ofs_type` / `use_no` | `cnc_rdtofsinfo` | identical after fix (2/99, 2/99, 1/99) |
| per-type offset values | `cnc_rdtofs(1, type=0..3)` | `data` and `raw` identical on all four types, both machine types |
| `max_group` / `max_tool` / `max_minute` / `max_cycle` | `cnc_rdtlinfo` | identical (256 / 4 / 100000 / 99999999) |
| `group_count` | `cnc_rdngrp` | identical (19) |
| `using_group` / `next_group` / `selected_group` | `cnc_rdusegrpid` | identical (the node turns 0 into `null`) |
| every group's `tool_count`, `life`, `counter`, `count_type`, `life_rest_raw` | `cnc_rdgrpinfo4` | identical, and `remaining` / `usage_percent` recomputed from the SDK's own numbers reproduces the node's |
| `geometry_z` | `cnc_rd2tlifedata` + the offset table | the compensation number is `h_code` (or `tool_num` when `h_code` is 0) and the value equals the Z-geometry column |

**`EW_NOOPT` was exercised on real hardware for the first time.** `10.192.233.93` has no
tool-life management option: `cnc_rdgrpinfo4` answers `EW_NOOPT (6)`, the node throws with
that name and code, and nothing in the payload pretends otherwise. SDK and node agree that
the option is absent rather than that the machine has no groups.

## Multi-path machines: the node reads path 1 only, and there is no way to ask otherwise

`docs/FANUC_Focas_API/Document/SpecE/Misc/cnc_setpath.xml`:

> Selects the path number which is the target path in the multi-path system or system with
> loader control. **All Data window library functions input from/output to the CNC's path
> selected by this function.**

`cnc_getpath` returns the current `path_no` and the machine's `maxpath_no`. The selection is
**per handle**, not per call: it changes what every later `cnc_statinfo`, `cnc_rdposition`,
`cnc_rdtofs`, `cnc_rdprogdir`, `cnc_rdparam3`, … returns for that session.

**`focas.js` never calls `cnc_setpath` (or `cnc_getpath`).** Every connection therefore
reads whatever path the controller defaults to. Measured on the three 31i:

| machine | `path_no` | `maxpath_no` |
|---|---|---|
| `10.192.233.196` | 1 | 1 |
| `10.192.232.190` | 1 | 1 |
| `10.192.233.93` | 1 | **2** |

So `10.192.233.93` is a **two-path** machine and the node reports path 1 only. Verified by
selecting path 2 on that session and reading again:

| | path 1 (what the node sees) | path 2 |
|---|---|---|
| `cnc_rdprgnum.main` | `29688261` | `95225261` |
| `cnc_rdposition` axis count | **5** (X Z C Y T) | **7** |
| positions | X 376.027, Z 268.627, C 330.000 … | all 0 on the first axes, Z 200.000 … |

`cnc_setpath(2)` returned `EW_OK` and the readings changed, so this is not a decode
question — path 2's data is simply never requested. `cnc_setpath(1)` restored the previous
reading exactly, which also shows the switch is a session-level selector and not something
that moves the machine.

**What the SPEC says is per-path in the functions the node already calls.** Three of them
carry the caveat explicitly, and all three are read every poll:

- `cnc_statinfo` — "*In case of multi-path, all status exist for each path*", and "in case of
   multi-path, there are difference of path for only 'Status of axis movement, dwell' and
  'Status of M,S,T,B function'". So `motion` / `mstb` are legitimately path-scoped.
- `cnc_statinfo2` — the same sentence for `ODBST2`.
- `cnc_rdparam3` — `absolute` selects "relative axis (the current path)" vs "absolute axis
  (all CNC paths)". The node passes the axis number as arg 3 and **leaves `absolute` at 0**,
  i.e. current path, which is the behaviour documented above and not a bug on its own.
- `cnc_rdtofs` / `cnc_rdtofsr` / `cnc_rdtofsinfo` — the SPEC sizes the table "each path", so
  the offset table is per path by construction.

**What this means for a flow.** A multi-path machine reports half its axes and half its
programs, with no `errors` entry and no null — the payload is internally consistent, it is
just scoped to path 1. That is the "plausible and wrong" shape this project treats as the
dangerous one, so it is recorded here rather than left implicit.

### How the path is actually selected on the wire, 2026-12-04

`cnc_setpath` puts **no frame** on the wire. Captured through the DLL proxy on
`10.192.233.93`: `cnc_setpath(2)` → `EW_OK`, `cnc_setpath(3)` → `EW_PATH (11)`, and the
capture shows zero request frames for either call. `cnc_getpath` likewise emits nothing.

What changes is the **`c2` word of every subsequent request**. Measured directly:

```
path 1 → c1=1 c2=1 func=0x001c     (cnc_rdprgnum)
path 2 → c1=1 c2=2 func=0x001c     (reads a different main program)
```

So the "path" is not a request parameter and it is not a session handshake — it is the second
command word, `1` for path 1 and `2` for path 2. Every Data-window call carries it, which is
consistent with `c2` already being documented here as a per-function variant selector
(`pmc_rdalmmsg` is 2/1, `pmc_rdpmcrng` is 2/1, and 1/2 answers `EW_PATH`).

**`maxpath_no` IS on the wire — in the open handshake, at `+22`.** An earlier version of this
note said it could not be read; that was wrong.

`cnc_getpath` itself emits **no frames** (five consecutive calls, `new_frames=0` each). What
it reads is the library's local state, filled from the **open handshake reply** — a 360-byte
body this client already receives on every connect.

Pinned by capturing the `0x0102` body through the DLL proxy on three machines:

| machine | `cnc_getpath` `maxpath_no` | open body `+22` |
|---|---|---|
| `10.192.233.93` | 2 | **2** |
| `10.192.232.190` | 1 | **1** |
| `10.192.233.196` | 1 | **1** |

So the count is free: `connect()` stores `res.data.readUInt16BE(22)` as `this.maxpath`
(falling back to 1 when the body is too short). No extra round trip.

Other shorts in that body also differ (`+16`/`+18` are `12` vs `5`, `+60` is `4` vs `2`), but
`+22` is the one that matches `maxpath_no` exactly on all three, so it is what the code reads.

### Implemented

| where | change |
|---|---|
| `focas.js` | `Focas(ip, port, { path })` (the old numeric `timeout` third argument still works); `this.path`; `_reqSingle`'s `c2` accepts `null` meaning "use `this.path`" |
| `focas.js` | all **38** Data-window call sites now pass `c2 = null`; the three `pmc_*` calls keep their own explicit `c1`/`c2` constants, because there `c2` is a PMC unit selector and not a path |
| `fanuc-focas.js` | `collect(..., path)`; config node stores `path`; `msg.path` overrides it per message; every payload gains a **`path`** field beside `timestamp` |
| `fanuc-focas.html` | **Path** field on the config node, shown in the node label when it is not 1, plus a help section |

Verified end to end on `10.192.233.93` through the real node:

```
config path=1: payload.path=1  axes=5  program=O453
config path=2: payload.path=2  axes=7  program=O1453
msg.path=2 override (config is 1): payload.path=2  axes=7
```

The four offline verifiers and six online suites still pass; `path` defaults to 1, which is
what the single-path machines use and what every existing flow expects.

**Path iteration.** `max_path` is now known, so the node can enumerate: Path field `all`
(or `msg.path = 0` / `"all"`) makes `collect()` first open one connection to learn
`max_path`, then read **one connection per path** — the path is connection-level state, so it
cannot be changed mid-session. Verified on `10.192.233.93` through the real node:

```
config path=1   → {"path":1,"max_path":2,"axes":5, …}
config path=2   → {"path":2,"max_path":2,"axes":7, …}
config path=all → { "meta": {"timestamp","max_path":2}, "device": {…}, "paths": [{…},{…}] }
```

> The `path=all` shape was revised on 2026-12-07: it used to be a bare array of payloads each
> carrying `path` and `max_path`, and `max_path` used to live in `device`. Both moved — see
> *Path comparison on `10.192.233.93`* below for the current contract. The two single-path
> lines above are unchanged.

One extra open/close per path is the cost. On a single-path machine `all` still returns the
`{ meta, device, paths }` object with `paths` of length one, so a flow using `all` always
treats the result as a list.

**A self-correction worth keeping.** The first version of this section claimed the path count
could not be obtained at all. It was concluded from `cnc_getpath` emitting no frames, without
checking the open reply — where the value had been sitting on every connection. Two lessons:
"this call sends nothing" does not mean "this value is not on the wire", and the answer was
one frame earlier in the transcript than the place being inspected.

## Path comparison on `10.192.233.93`, and the multi-frame `c2` bug it exposed, 2026-12-04

`node tools/dump-payload.js 10.192.233.93 8193 all` produced both paths' payloads in one
`logs/` file. Of **123 flattened fields, 87 are identical and 36 differ** — and the shape of
that difference is the interesting part.

### What differs, and why it should

| field | path 1 | path 2 |
|---|---|---|
| `controller.axes` | 5 | 7 |
| axis names | `X1 Z1 C1 Y1 T1` | `X2 XS Z2 C2 Y2 B2 T2` |
| spindle names | `S1 S2` | `S3 S4` |
| `active_program.main_program` | `O453` | `O1453` (comments differ too) |
| `sequence_number` | 5 | 90 |
| `block_count` | 1343 | 111 |
| `part_count` | 24664 | 24718 |
| `timers.cutting_time` | 2697h 49m | 167h 49m |
| modal `F` / `S` / `T` / `M1` | 0.1 / 1500 / 1111 / 85 | 500 / 500 / 4040 / 246 |
| `tool_offsets.offsets` | non-zero | all zero |

### What is identical, and confirms they are one machine

`cncid` (`3c7b5d01-9e815cd2-be2b2789-6462c4a8`), `cnc_type`/`series`/`version`/`mt_type`,
`pmc_title` (`DMG MORI CO.,LTD. / NZX SERIES`), `system_software.count` (24),
`program_memory.registered_programs` (89), `tool_offsets.ofs_type` (1, memory B),
`use_no` (99), `alarm_status` (0), `active_alarms` / `pmc_alarms` (empty),
`machine_state.mode` (MEMory), calendar date/hour/minute, `maintenance.items`.
So the two paths share the CNC identity and the offset-table *shape* but not its contents —
which is what "each path" means in the SPEC.

### The bug this comparison found

**`readaxes()` hard-coded `c2 = 1` inside its sub-commands and leaked path 1's positions
onto path 2.**

`readaxes` is the only caller of `_reqMulti`, which packs several sub-commands into **one
frame**. Each sub-command carries its own `c2` word, written by `readaxes` itself — so the
`c2 = null → this.path` rule added to `_reqSingle` never reached it. Measured on
`10.192.233.93`:

```
0x26 c2=1 on path 2  → [376.027, 268.627, 330.000, 0, 224.996]      ← path 1's positions
0x26 c2=2 on path 2  → [0, 0, 200.000, 0, 0, 799.983, 202.497]      ← path 2's, matches SDK
```

The SDK's `cnc_rdposition(-1)` sends `c2=2` on path 2 and reports
`[0, 0, 200.000, 0, 0, 799.983, 202.497]`, so the single-selector read was already correct —
only the multi-frame path was wrong. That is why the dumping comparison caught it and
`verify-focas-api.js` did not: the latter runs single-path by default.

Fixed by writing `this.path` into each sub-command. Diagnosing this also explains the
symptom that looked like a decode fault: path 2 has **7 axis names** but its position array
carried **path 1's 5 values followed by two zeros**, i.e. a self-consistent-looking payload
with the wrong machine's numbers.

**Lesson.** When a `c2` default is introduced on one request primitive, every *other* place
that writes a `c2` by hand has to be found. `_reqMulti` was one of them.

### `path=all` returns `{ device, paths }`, and the split is checked at runtime

SPEC's rule of thumb settles the default: `cnc_setpath.xml` says "*All Data window library
functions input from/output to the CNC's path selected by this function*". So **everything is
path-scoped unless there is a positive reason to call it machine-wide**, and absence of the
phrase "per path" on a page means nothing — eleven functions this node calls
(`cnc_sysinfo`, `cnc_rdprgnum`, `cnc_rdseqnum`, `cnc_rdaxisnum`, `cnc_rdaxisname`,
`cnc_rdspdlname`, `cnc_rdsvmeter`, `cnc_rdblkcount`, `cnc_rdprogdir`, `cnc_rdcommand`,
`cnc_gettimer`) carry no path wording at all and yet returned **different values** on the two
paths of `10.192.233.93`.

So the payload is shaped as:

```json
{ "meta": { "timestamp": "2026-12-07T05:42:30.969Z", "max_path": 2 },
  "device": { "controller": { "cnc_type": "31", … }, "machine_id": {…},
              "pmc_title": {…}, "program_memory": {…} },
  "paths": [ { "path": 1, "controller": { "axes": 5 }, … },
             { "path": 2, "controller": { "axes": 7 }, … } ] }
```

| bucket | keys | why |
|---|---|---|
| `meta` | `timestamp`, `max_path` | describes the **snapshot**, not the machine; appears once, repeated nowhere else (moved out of `device` on 2026-12-07) |
| `device` | `machine_id` (`cncid`), `pmc_title`, `program_memory` (capacity) | identical on both paths **and** semantically whole-machine |
| `device.controller` | `cnc_type`, `mt_type`, `series`, `version`, `max_axes` | same reason |
| `paths[].controller` | **`axes`** | 5 on path 1, 7 on path 2 — the object is mixed, which is why the split is per key and not per object |
| `paths[]` | everything else | differs per path, or the SPEC marks it per-path |

**`timestamp` is one instant for the whole poll.** The paths are read in turn (each opens
its own connection), so the per-path read times do differ — but the payload is one sample of
the machine, and handing out two timestamps invites a consumer to compare them, when neither
says anything about what a field means. `max_path` is likewise a property of the payload
shape. Both lived in `device` until 2026-12-07, which meant the same two values were copied
into `device` *and* every `paths[]` entry; `device` is for machine attributes that get
verified key by key, and a timestamp is not one.

**The split is a hypothesis that the code tests, not an assumption.** `device` is taken from
path 1 and then compared key by key against every other path; any key that disagrees is
**demoted back into `paths[]`** and named in `device_mismatch`. A wrong classification
therefore shows up as an extra `device_mismatch` entry plus the key present on every path, not
as a silently wrong single copy.

A **single-path** read (`path: 1`) is unchanged: the same flat object as before, plus `path` /
`max_path` / `timestamp`. Only `path=all` produces the `{ meta, device, paths }` shape, so
existing flows are unaffected.

Note that three of the "identical on both paths" fields are only *temporarily* identical and
are therefore **not** in `device`: `machine_state` (`motion`/`mstb` — the SPEC says these are
per-path and both paths merely happened to be `Stopped`/`Inactive`), `alarm_status`
(both zero), and `pmc_read` (the PMC bytes coincide). They stay in `paths[]`.

## All Data timing, and what made it faster, 2026-12-04

Measured with `node tools/time-all-data.js <ip> 8193 <path> <runs>`, which wraps every
`Focas` reader and records wall time, the sum of reader time, and each reader's call count.
Logs and full payloads land in `logs/`; `tools/timing-report.js` summarises them.

### Before → after

| machine / path | before | after | change | frames per poll |
|---|---|---|---|---|
| `10.192.233.93` `path=all` (2 paths) | 2328 ms | **2039 ms** | −12 % | 108 → 94 reader calls |
| `10.192.233.196` `path=1` | 1806 ms | **1520 ms** | −16 % | 79 → 66 |
| `10.192.233.93` `path=1` | 1204 ms | ~1000 ms | −17 % | 54 → 44 |

`path=all` is close to double `path=1` because each path opens its own connection and runs
the full read set — the path is connection-level state, so that cost cannot be shared.

> **Six of those reads left `All Data` on 2026-12-06** (see the section below):
> `sequence_number`, `modal_commands`, `maintenance`, `block_count`, `machine_state_ext`,
> `system_software`. The numbers above are the pre-trim baseline and still describe the
> per-reader costs; the current snapshot is **six round trips shorter per path**, because
> the frame counts below include them.

### What was actually optimised (three redundant things, no semantic change)

**(1) `cnc_rdparam3` accepts an end number, so seven reads became one.**

`readparam3(axis, 6750, 6758)` returns **9 records of 264 bytes** (measured: 2376 bytes),
one per parameter number. The timers used to read 6750, 6751, 6752, 6753, 6754, 6757, 6758
as **seven separate round trips** (155 ms); `part_count` did 6711 and 6712 as two. Both are
now one range read. `parseParamBody` already walked multiple records per stride — this is the
multi-record path that had no live evidence before, and the range read confirms it decodes
9 records correctly (`6750..6758` gave the same values as nine single reads).

Effect: `readparam3` 60 calls / 918 ms → **18 calls / 329 ms**.

**(2) Axis and spindle counts were re-read 14 times per poll.**

`readaxiscount` was called from `readsvmeter` (2×), `readspmeter` (1×), `readaxes` (4×) and
others — 14 calls, each issuing its own request. The count cannot change within a connection
(it changes only with the path, and the path is connection-level state), so it is now cached
on the instance. Verified: **14 calls → 1 frame**.

Effect: `readaxiscount` 543 ms → **218 ms**.

**(3) The tool-offset table was read twice per poll.**

`fnAll` reads `tool_offsets` for the field and `attachGeometryZ` reads the same table again
for Z-geometry. Cached per connection: **8 range reads → 4**.

Effect: `readtofsr` 24 calls → **12** on a single path (4 types × 2 reads became 4).

### What was deliberately left alone

- **`listprog` (126 ms/call)** page-walks 19 records at a time and stops on a short page.
  Raising the page size is possible but the controller's cap is unknown (the tool-group
  reader already refuses above 103 entries), and a rejection would cost a retry — worse than
  the current predictable cost.
- **`readtofsr` still reads the full 99-number table for all four types.** A `use_no`-sized
  read is what the payload promises (`offsets.length === use_no`), so trimming it would
  change the contract.
- **`read2tlifedata` is one round trip per tool group** (19 on `10.192.233.196`, 292 ms).
  The SDK has no batch form for it.
- **Nothing was made concurrent.** FOCAS is strictly sequential on one socket; `Promise.all`
  would corrupt the stream. Running several connections in parallel would take several
  controller session slots out of the ~5 available, which is what the node's queue exists to
  avoid.

### `geometry_z` is a lookup into `tool_offsets`, but the lookup key must still be read

Verified on `10.192.233.196` by comparing every group's `geometry_z` against the same
offset number in `tool_offsets`: **19 of 19 are identical to the last digit**
(`130.372, 138.048, 98.968, …`). So the *value* needs no separate read — which is why
`attachGeometryZ` now reuses the already-read `tool_offsets` table instead of issuing its own
`readtofsr` (that was 4 extra range reads per poll, removed).

**The mapping cannot be dropped, though.** `tool_offsets` contains offset *numbers* and the
four type columns; it contains no group. The only source for "group N uses offset M" is
`cnc_rd2tlifedata`, whose `h_code` is the answer (falling back to `tool_num` when
`h_code` is 0). Measured on `.196`:

| group | tool_num | h_code | offset used |
|---|---|---|---|
| 1 | 1 | **1** | 1 |
| 2..13 | 2..13 | 0 | tool_num |
| **14** | 14 | **11** | 11 |
| 22 | **1** | 0 | 1 |
| 23 | 23 | 0 | 23 |

Group 14 and group 22 show why this is not derivable: group 14's *group number* is 14 but it
compensates with **offset 11**, and group 22's tool number is **1** (the same offset as group
1's). A `group → group` guess would be wrong on both.

**And `cnc_rd2tlifedata` has no range form.** Probed 2026-12-04:

| request | result |
|---|---|
| `0x004d(1, 0)` | 24 bytes, one group |
| `0x004d(1, 1)` | `EW_ATTRIB (4)` |
| `0x004d(1, 2/5/19/99)` | frame type **`0x2103`**, error word `0xffef` = **`EW_PROTOCOL (-17)`** |

So the second argument must be 0 and the call is one group per round trip. `cnc_rdgrpinfo4`
cannot substitute — its `IODBTGI4` has no `h_code`/`tool_num` — and no group can be skipped:
on `.196` all 19 groups with `n_tool > 0` returned a usable H code (zero `EW_NUMBER`, zero
zero-of-value).

Result: **19 round trips are the protocol floor** for `geometry_z`, and `0x08` is now 4 reads
per poll (one per offset type) instead of 8.

| machine | before this pass | after |
|---|---|---|
| `10.192.233.196` `path=1` | 1806 ms (original) | **1415 ms** |
| `.196`, cumulative vs original | — | **−21.6 %** |

Frame counts per `All Data` on `.196` (single path): 65 total, of which `0x08` 4 and
`0x4d` 19. `geometry_z` still matches `tool_offsets` on all 19 groups after the change.

---

## All Data trimmed to the always-useful fields, 2026-12-06

**Decision.** `sequence_number`, `modal_commands`, `maintenance`, `block_count`,
`machine_state_ext` and `system_software` are no longer part of `All Data`. Each keeps its
own single-value Function; nothing about the decoder, the opcode or the reader changed.

| field | why it left |
|---|---|
| `modal_commands` | `cnc_rdcommand` (`0x97`) does not exist on 16i/18i/21i → `EW_FUNC` every poll |
| `machine_state_ext` | `cnc_statinfo2` (`0xe2`+`0xe1`) is 0i-D/F and 30i only, **and** `machine_state` already reports the same mode / run_state / motion |
| `system_software` | `cnc_rdsyssoft3` (`0x1b8`) is 0i-D/F and 30i only; the content is constant for the life of the software |
| `maintenance` | `cnc_rdpm_item` (`0xbe`) starts at 16i-B; the ten items move on the hour, not per poll |
| `block_count` | `cnc_rdblkcount` (`0x35`) needs the *program restarting* option → `EW_NOOPT` when unfitted |
| `sequence_number` | `cnc_rdseqnum` (`0x1d`) is a progress hint that changes every block |

**Kept**, because each is either always available or genuinely per-poll on a fresh machine:
`machine_id` (`0x0e8`), `program_memory` (`0x07`), `calendar` (`0x45`), `pmc_title`
(`0x800b`). `machine_id` still costs a round trip on pre-0i-D machines — that is the
remaining `EW_FUNC` in an older machine's snapshot, and the reason a mixed fleet should poll
it as its own function.

The guard is `tools/verify-tier12-offline.js` section 13: it asserts that a full `all` poll
sends **no** request for `0x1d`, `0x97`, `0xbe`, `0x35`, `0xe2`, `0xe1`, `0x1b8`, and that
none of those six keys appears in the payload. Removing a field from `All Data` is otherwise
silent — a reader left behind would keep costing a round trip with nothing to show for it.

**Not in scope, deliberately.** No timing was re-measured: the saving is six requests per
path, which the 2026-12-04 section already prices per reader. `tools/dump-payload.js` and
`tools/time-all-data.js` still exercise the six as individual functions, so their cases did
not have to change.

---

## Why the SDK is not in the repository

`docs/FANUC_Focas_API/` (79 MB) is proprietary FANUC material. It is `.gitignore`d, and
`.gitignore` records why: 3512 SDK files were once committed in `0f5a6a7` and the history
was rewritten on 2026-11-13 (`git filter-repo --invert-paths --path
docs/FANUC_Focas_API`). **Do not remove those ignore lines**, and do not copy SDK text into
committed files — paraphrase the fact, cite the location, and keep the measurement here.

`README.TXT` in the SDK root and `Document/SpecE/FWLIB32.HTM` describe the licensing and the
manual set; the operator's / connection manuals named there (B-63354EN, B-63644EN,
B-64014EN, B-64414EN, …) are the real specification for machine parameters and options. This
repository does not reproduce them.
