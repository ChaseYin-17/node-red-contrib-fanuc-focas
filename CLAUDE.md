# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A Node-RED node that polls FANUC CNC controllers over Ethernet. **No dependencies** — only
Node built-ins (`net`, `Buffer`), no FANUC SDK at runtime, no native bindings. Node ≥ 14,
Node-RED ≥ 2.0. Do not add npm dependencies.

## Commands

There is no build step, no linter and no test runner — `package.json` has no `scripts`. Every
tool is a standalone script run directly with `node` (or `python` for the opcode capture).

Offline checks, **no controller needed** — stub the `Focas` prototype and drive the real node:

```bash
node tools/verify-node-toollife-offline.js
node tools/verify-node-alarms-offline.js
node tools/verify-decoders-offline.js
node tools/verify-tier12-offline.js
node tools/verify-node-queue-offline.js
```

`verify-node-queue-offline.js` needs no controller either and covers no decoder: it drives the
real node to pin the **scheduling** — one session in flight per device however many poll nodes
share a config, the per-round deadline degrading to `null` with a reason that carries no `code`,
and `close` destroying the in-flight connection instead of leaving it to finish.

`verify-decoders-offline.js` replays byte strings captured from a real controller, so it
covers the wire decoders (`cnc_rdparam3`, `cnc_rdmacro`, `cnc_rdprogdir`, `cnc_rdalmmsg`,
the tool-life layouts, the load meters, `cnc_statinfo`) without hardware. `verify-tier12-offline.js`
does the same for the identity/context reads (`cnc_rdcncid`, `cnc_rdzofs`, `cnc_rdseqnum`,
`cnc_rdcommand`, `cnc_rdproginfo`, `cnc_rdpm_item`, `cnc_rdblkcount`, `cnc_gettimer`,
`cnc_statinfo2`, `pmc_rdpmcrng`). Run both on any change to a decoder.

The software/title/group-tool readers (`readsyssoft3`, `readpmctitle`, `read2tlifedata`) and
the batched `readzofsall` have **no offline verifier yet** — their layouts were pinned with
`tools/probe-layout-stub.py` and checked against the 31i, but nothing guards them without
hardware. Adding them to `verify-decoders-offline.js` with the captured bytes is the obvious
next step, and the fixture bytes are quoted in `docs/PROJECT_NOTE.md`.

End-to-end checks against a real controller (first arg is the IP, defaults documented in each
script's header). The `verify-*-vs-sdk.js` trio is the strongest tier: it drives `Fwlib64.dll`
through ctypes and compares the node's payload against the vendor library's own decode in the
same second, so "the decoder looks plausible" is not accepted as evidence.

```bash
node tools/verify-focas-api.js <ip> [port]      # every reader, with cross-checks
node tools/verify-axes-vs-sdk.js <ip> [port]    # 9 Axes Data sub-types vs the SDK
node tools/verify-tool-vs-sdk.js <ip> [port]    # tool_life / tool_offsets vs the SDK
node tools/verify-load.js <ip> [port]           # spindle/servo load selector identity
node tools/verify-pipeline.js <ip> [port]       # SPEC -> focas.js -> fanuc-focas.js
node tools/dump-payload.js <ip> [port] [path|all]          # every payload -> logs/
node tools/time-all-data.js <ip> [port] [path|all] [runs]  # timing -> logs/
node tools/timing-report.js                                 # logs/ -> a md summary
node tools/verify-node-load.js <ip> [port]
node tools/verify-node-axes.js <ip> [port]
node tools/verify-node-toollife.js <ip> [port]
node tools/verify-node-alarms.js <ip> [port]
node tools/verify-node-sessions.js <ip> [port]
node tools/verify-node-tier12.js <ip> [port]   # identity/context/PMC reads
```

Diagnostics that dump raw frames instead of asserting (all read-only):

```bash
node tools/probe-funcsupport.js <ip>          # which function codes this CNC answers
node tools/probe-alarms.js <ip>               # raw cnc_rdalmmsg responses
node tools/probe-toollife.js <ip>             # raw tool-life payloads
node tools/probe-readonly-audit.js <ip>       # every call the node makes, with raw bytes
node tools/probe-param-types.js <ip>          # cnc_rdparam3 attribute codes per parameter
node tools/probe-position-compare.js <ip>     # readaxes() vs the vendor library's opcodes
node tools/probe-progdir-layout.js <ip>       # the cnc_rdprogdir 72-byte record
node tools/probe-tofs.js <ip>                 # tool-offset reads (0x08 / 0x0a)
node tools/probe-tier12-layout.js <ip>        # identity/context/PMC response bytes
node tools/probe-tier12-verify.js <ip>        # the layouts one sample could not pin
node tools/probe-pmc-byteorder.js <ip>        # pmc_rdpmcrng byte order per width
python tools/probe-dll-opcode.py <ip> 8193    # opcodes, captured from the vendor DLL
python tools/probe-dll-opcode.py --stub       # the same request bytes, no controller needed
python tools/probe-dll-opcode.py --stub --tier12  # ... plus the identity/context/PMC set
python tools/probe-dll-param.py <ip> 8193     # argument order for param/macro/progdir/names
python tools/probe-dll-tofs.py <ip> 8193      # argument order for the tool-offset reads
python tools/probe-context-opcodes.py <ip>    # syssoft / pmctitle / rd2tlifedata opcodes
python tools/probe-layout-stub.py --target pmctitle   # pin a field layout, no controller
python tools/probe-layout-stub.py --target spmeter    # ... same for a load-meter stride
python tools/probe-layout-stub.py --target rdprgnum   # ... and the request frame of a call that has no capture
```

Every `probe-*` here is **read-only**: no write, reset, clear or mode change. Keep it that way —
these run against production machines.

## The central discipline: opcodes are captured, never guessed

FOCAS function codes are **not in the SDK headers**. The only faithful source is the vendor
library's own traffic, captured by driving `Fwlib64.dll` through a local TCP proxy
(`tools/probe-dll-opcode.py`). This is how `cnc_rdsvmeter = 0x56`, `cnc_rdspmeter = 0x40`,
`cnc_alarm = 0x1a`, `pmc_rdalmmsg = 0x8010` and the tool-life codes were obtained.

The opcode is not the whole request: the `c1`/`c2` pair in front of it is per-function too,
and mistaking it for a constant costs just as much. `pmc_rdalmmsg` is the one call here that
is not `1`/`1`, and reading its pair off the hexdump backwards produced `EW_PATH` (11) on
every poll — see `PMC_RDALMMSG_C1`/`C2` in `focas.js`. `pmc_rdpmctitle` is the second, also
`2`/`1` for the same reason. `--stub` prints each request as
`c1=2 c2=1 func=0x8010 args=1 10 0 0 0`, which is the form to compare against, not hex.

Guessing one is not a harmless mistake — it silently reads some *other* function's data, or
returns `EW_FUNC`, and neither reply says which. This has already burned the project twice:
the load meters silently reporting `null`, and `0x22` sitting labelled `cnc_alarm` in the probe
tools when the real code is `0x1a`. When adding a function: capture first, then set the
constant, and record the measurement in `docs/PROJECT_NOTE.md`.

The wire layout is usually **not** the C struct either. The wire widens `short` fields to
4-byte longs and drops "not used" padding fields (see `ODBALMMSG`/`ODBALM` in `focas.js`).
Decode from captured traffic, not from `Fwlib64.h`.

**One real sample cannot pin a layout.** A shifted decode still looks plausible — this is how
`pmc_rdpmctitle` decoded "correctly" with the header's 48-byte fields while every field after
`prgvers` was actually two fields off. The method that settles it is a **byte-pattern stub**:
answer wire offset *i* with `i & 0xff`, let the real DLL decode it, then dump the struct it
filled — every field's width and offset is then read off directly. That is what showed
`pmc_rdpmctitle` to be 256 bytes (not 380), `cnc_rd2tlifedata` to be six widened longs (not
two shorts + four longs), and `cnc_rdspmeter`'s record to be 8 bytes (not 16). Reach for it
before trusting any new decoder.

## Layout

- `focas.js` — the FOCAS2 protocol client. No Node-RED in here; it is usable standalone and
  `tools/verify-*.js` drive it directly.
- `fanuc-focas.js` — the Node-RED node: a config node (`fanuc-config`) holding host/port/series,
  and a poll node that calls `collect(...)`. This is where payload shaping happens.
- `fanuc-focas.html` — the editor form and the in-editor help text. Logic is limited to
  showing/hiding form rows; payload documentation lives here *and* in `README.md`.
- `tools/` — `probe-*` dump raw frames, `verify-*` assert. Offline ones need no hardware.
- `docs/FOCAS_API_GUIDE.md` — the FOCAS API reference: connection, structures, per-series enums,
  `EW_*`, function families, availability. States API facts only, records no project decisions.
- `docs/NOTE.md` — pitfalls: every SDK warning plus the traps this integration fell into, each
  tagged [API] or [GOTCHA] with the evidence path.
- `docs/FANUC_Focas_API/` — the vendor SDK. **Gitignored, proprietary, must not be committed or
  redistributed.** It is the spec reference (`Document/SpecE/`) and the capture script's DLL
  source. The path has moved before; the script auto-detects it or takes `FOCAS_DLL_DIR`.
- `docs/PROJECT_NOTE.md` — measured controller limits and deliberately deferred work. Read it before
  touching decoders, timeouts or paging; append new measurements there rather than in `README.md`.
  Its companions are `docs/FOCAS_API_GUIDE.md` (the API reference), `docs/NOTE.md` (pitfalls)
  and `docs/FUNCTIONS.md` (what each `msg.function` calls, which readers, `subtype`/`params`,
  and how it fails — the per-selector view that neither README's field tables nor
  PROJECT_NOTE's wire notes give).
  `.gitignore` excludes only `docs/FANUC_Focas_API/`, so these files commit while the SDK
  beside them does not.

## Protocol notes

Framing: `a0 a0 a0 a0 | fvers | ftype | len | body`. Frame types: `0x0101/0x0102` open
request/accepted, `0x0103` **refused** (every session in use — never a network fault),
`0x2101/0x2102` variable request/response, `0x0201/0x0202` close.

A sub-request is a 6-byte command (`c1`, `c2`, `func`) plus five `int32` arguments. A response
echoes the command, then 6 status bytes, then a 2-byte data length, then the data block.
`_reqSingle` / `_reqMulti` are the only two request primitives — read them before adding a call.

**The path is the request's `c2` word, not a parameter.** `cnc_setpath` puts no frame on the
wire — it just makes every later Data-window request carry `c2 = path_no` (measured: path 1 →
`c1=1 c2=1 func=0x001c`, path 2 → `c1=1 c2=2`). `maxpath_no` is not on the wire either: it
arrives in the **open handshake reply at +22**, and `cnc_getpath` itself emits nothing. `Focas`
holds the path per instance and `_reqSingle(c1, null, ...)` uses it; `_reqMulti` sub-commands
must write `this.path` themselves — that omission once leaked path 1's positions onto path 2.
`path=all` returns `{ device, paths }`: whole-machine keys once, per-path readings per path, and
the `device` split is re-checked at runtime so a wrong classification demotes itself instead of
publishing one silently-wrong copy.

**FOCAS is strictly sequential**: one request in flight per socket. Never `Promise.all` FOCAS
calls. A controller accepts only ~5 concurrent sessions, so the node serialises its polls on a
queue that lives in `FanucConfigNode` — **one queue per device**, so every poll node pointed at
that controller takes its turn and it only ever sees one session from this flow; a `_recv`
timeout destroys the socket, because a partial frame
leaves the stream desynchronised.

## Per-series differences

Several enums differ per series and the **controller's reported `cnc_type` picks the table**,
not the configured `cnc_series` — a flow copied from another machine carries that machine's
series and would silently mislabel everything. See `almSeriesGroup()`. Run modes are the other
main case (`run=0` means *reset*, not STOP, on Series 16/18/21/0i/30i).

Convenient coincidence, verified in the spec: `cnc_rdalmmsg`'s `type` index and
`cnc_alarm`/`cnc_alarm2`'s status bitmask use the same per-series numbering, so
`ALM_TYPES_BY_GROUP` labels both.

## Payload contract

`All Data` reads every field through a `read(key, fn)` helper so one failure degrades **only
that field**: the field becomes `null`, the reason goes to the Node-RED log through the
`log(key, err)` callback the node passes into `collect(...)`, **and** the same reason is
added to the payload's `errors` object under that key. The single-value Functions raise
instead.

**`errors` is additive** — added after the fields themselves, changing none of them, so a
consumer that ignores it behaves exactly as before. It exists because a remote MQTT consumer
cannot read the Node-RED log, and `EW_NOOPT` ("option not fitted") and `EW_HANDLE` ("session
lost") need different handling. Each entry is `{ code, name, error }`, and **`code` is absent
when the failure was not a CNC status** (a malformed reply, a socket fault) — never `0`,
which would mean "the controller answered fine". `null` still means "not read", `[]` still
means "read cleanly, found nothing", and a number still means the controller reported that
number, so the three original cases stay distinguishable.

`describeReadError()` parses the `EW_*` name and code out of the message `reqErr()` builds
(`"cnc_rdalmmsg: CNC returned EW_NOOPT (6)"`) rather than carrying a code on the exception —
readers throw plain `Error`s and that is the one place every failed `All Data` field passes
through. If a reader ever starts throwing a typed error, prefer its code over the regex.

Adding a field to `All Data` is not a local change: the offline verify scripts stub the `Focas`
prototype by hand, and `tools/verify-node-toollife-offline.js` asserts that a clean `All Data`
run produces **no warnings**. A new field with no stub fails that test — add the stub
alongside the new reader.

Arrays keep the poll `timestamp` as a *property* (object-spreading a list would turn it into
`{"0":…}`), so it is not visible in JSON — this is intentional and documented in `README.md`.
Any change to a payload shape means updating `README.md`, `fanuc-focas.html`'s help block, and
`docs/PROJECT_NOTE.md`'s notes if the wire is involved.

`fanuc-focas.js` throws at load time if `focas.js` is missing something it calls (currently
`TOOL_GROUP_PAGE`, `readalarmstatus2`, `readpmcalarm`, `readtofsinfo`, `readtofs`,
`tofsTypeName`, the identity/context set `readcncid`, `readzofsinfo`, `readzofs`,
`readseqnum`, `readcommand`, `readproginfo`, `readpm_item`, `readblkcount`, `gettimer`,
`statinfo2`, `readpmc`, the software/title/group-tool set `readsyssoft3`, `readpmctitle`,
`read2tlifedata`, `readzofsall`, and the `PMC_AREAS`/`PMC_BYTE` exports) — the two files
must be updated together.

**Two reads are deliberately absent and must stay that way without new evidence.**
`cnc_rdexecprog` (`0x20`) has its opcode captured, but its spec page says the execution
pointer moves to the next block under single-block operation and that has not been disproved
on a machine that could be watched. `cnc_rdopmsg3` (`0xd0`) answered the `cnc_sysinfo` block
on every call regardless of its arguments — the signature of a wrong opcode — so it has no
decoder. Both are written up in `docs/PROJECT_NOTE.md`; do not add either from the captured opcode
alone.

## Conventions

Comments in this repo carry *why*, *how it was measured*, and *what was ruled out*, with the
machine and date for any measured number. Match that: a new constant sourced from a controller
should name the controller and the date, and point at the tool that produced it.
