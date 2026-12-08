# Per-function reference

What each `msg.function` selector actually does. Field-by-field payload documentation lives
in `README.md` §*Functions* and in the editor's help text (those two are one document in two
places and change together); wire layouts and measured numbers live in `PROJECT_NOTE.md`.
This file is the thing neither of them is: **which readers a selector calls, what
`subtype`/`params` mean, and how each one fails.**

`msg.function`, `msg.subtype` and `msg.params` override the config node's values per message.

## One poll, end to end

1. `input` → `FanucFocasNode` → the **config node's queue** (`FanucConfigNode.run`). One
   device, one session at a time, however many nodes share that config.
2. `collect()` resolves the path (`0`/`"all"` = every path) and starts **one deadline** for
   the whole round, shared by all paths.
3. `collectPath()` per path: `new Focas()` → `connect()` (open handshake, then
   `_getsysinfo`) → `switch (fn)` dispatches to one `fn…` function.
4. That `fn…` function calls **readers** on `Focas`; each reader is one `_reqSingle`
   (or `_reqMulti`) round trip. FOCAS is sequential: never two in flight.
5. `timestamp`, `path`, `max_path` are attached last.
6. `finally` → `disconnect()` (CLS + socket teardown) — on every path, error or not.
7. The node sends the payload.

`path = all` changes the *shape*: the result becomes `{ meta, device, paths[] }` and the
device/path split is re-checked at runtime (§*Path split* below).

## Selectors

`raises` = the node reports an error and sends nothing. `degrades` = the field is `null`
with the reason in `errors` and the log, and the rest of the payload survives.

| `msg.function` | calls | `subtype` / `params` | failure |
|---|---|---|---|
| `all` | the readers behind the 16 payload fields (17 reads): `machine_state`, `controller`, `timers`, `active_program`, `part_count`, the three alarm reads, feed/spindle, `axes_data`, `tool_life`, `tool_offsets`, `machine_id`, `program_memory`, `calendar`, `pmc_title` | — | degrades, per field |
| `status_info` | `statinfo` | — | raises |
| `system_info` | none beyond `connect()`'s `_getsysinfo` | — | raises |
| `timers` | `readparam3(ALLAXIS, 6750, 6758)` | — | raises |
| `program_number` | `readprognum`, `listprog` | — | raises |
| `part_count` | `readparam3(ALLAXIS, 6711, 6712)` | — | raises |
| `tool_life` | `readtlinfo`, `readngrp`, `readusegrpid`, `readgrpinfo4` (paged), then `readtofsinfo`/`readtofsr` + `read2tlifedata` per group | — | mixed — see below |
| `tool_offsets` | `readtofsinfo`, then `readtofsr` per type | — | raises |
| `alarm_messages` | `readalarmcode` | — | raises |
| `alarm_status` | `readalarmstatus2` | — | raises |
| `pmc_alarms` | `readpmcalarm` (`0x8010`, pair **2/1**) | — | raises |
| `axes_data` | one reader pair per subtype, see below | `feedrate` (default), `spindle_speed`, `spindle_load`, `servo_load`, `servo_current`, `abs_pos`, `rel_pos`, `dist_to_go`, `machine_pos`; `all` → every one of them | raises |
| `parameters` | `readparam3(ALLAXIS, n)` per number | `params` = comma-separated parameter numbers | raises |
| `macro` | `readmacro(n)` per number | `params` = comma-separated macro numbers | raises |
| `machine_id` | `readcncid` | — | raises |
| `work_zero_offsets` | `readzofsinfo`, then `readzofsall` (batched) or `readzofs` per axis | — | raises |
| `sequence_number` | `readseqnum` | — | raises |
| `command` | `readcommand(type, 1)`, `type` = −2 for commanded, −1 for modal | `subtype`: `commanded` or anything else = modal | raises |
| `program_memory` | `readproginfo` | — | raises |
| `maintenance` | `readpm_item` | — | raises |
| `block_count` | `readblkcount` | — | raises |
| `calendar` | `gettimer` | — | raises |
| `system_software` | `readsyssoft3` | — | raises |
| `pmc_title` | `readpmctitle` (`0x800b`, pair **2/1**) | — | raises |
| `status_info2` | `statinfo2` | — | raises |
| `pmc_read` | `readpmc` per address (`0x8001`, pair **2/1**) | `params` = up to 128 comma-separated `R0.0`, `D100:word`, see below | raises |

The opcode behind each reader, and the machine it was captured on, is in `PROJECT_NOTE.md`
(§*Tool life*, §*Alarm status and PMC alarms*, §*Tier-1/2 read set*, §*Software / PMC title /
group tool*). Opcodes are **captured from vendor DLL traffic**, never guessed — a wrong one
answers with another function's data or `EW_FUNC`, and neither reply says which.

## `all`

One connection, every field read through `read(key, fn)`, so a failing field becomes `null`
plus an `errors[key]` entry and the rest of the snapshot survives. Extra rules:

- `axes_data` and `tool_life` are **one field each**: a sub-read failure nulls the whole block.
- **Six selectors are deliberately not in it**: `sequence_number`, `command`,
  `maintenance`, `block_count`, `status_info2`, `system_software`. They are per-series
  absences (`cnc_rdcommand` does not exist on 16i/18i/21i) or low-frequency options, and each
  would cost a round trip on every poll to report an absence. Poll the one you want.
- The polling budget (§*Deadline* below) covers `all` and every selector whose reads **loop**:
  `tool_life` (paging and the per-group geometry read), `axes_data: all`, `parameters`,
  `macro`, `pmc_read`, `work_zero_offsets`. For those it **raises** rather than degrades —
  half a compensation table or part of a parameter map is worse than no answer, so the
  failure column above stays "raises". The remaining selectors make at most five round
  trips, which the 5 s per-request timeout already bounds near the budget.

## `axes_data`

`feedrate` → `actual_feedrate_mm_min` · `spindle_speed` → `actual_spindle_rpm` ·
`spindle_load` → `spindle_load_percents` + `spindle_names` ·
`servo_load` → `servo_load_percents` + `servo_axes` ·
`servo_current` → `servo_current_amps` + `servo_axes` ·
`abs_pos` / `rel_pos` / `dist_to_go` / `machine_pos` → `readaxes(1 / 2 / 16 / 4)`.

Every value array travels with a **name array of the same length**, because one index cannot
address two arrays of different lengths. When the names do not cover the values the block is
degraded rather than published misaligned — a value without a name reads as a real reading
with an unknown owner, which is worse than `null`. The two load meters take their value count
from the **reply length**, so one of them can come back short; `All Data` nulls `axes_data`
when they disagree on the count, and a single-subtype read slices its own name list instead.

## `tool_life` — mixed failure behaviour

Three reads are wrapped individually and fall back to a default **without raising**:
`readtlinfo` → `max_* = 0`, `readngrp` → `group_count = 0`, `readusegrpid` →
`using_group = null`. Each still logs, and `docs/NOTE.md` records why `EW_NOOPT` must read as
an *absence* rather than a fault.

The **paging loop is not wrapped**: a failing `readgrpinfo4` propagates and the node raises.
Pinned offline in `tools/verify-node-toollife-offline.js` §3/§3b.

`geometry_z` is not a separate read: it is a lookup from the group's `h_code` (falling back
to `tool_num`) into the `tool_offsets` table the same poll just read. A group whose offset
number is not in that table keeps `null`, never `0`.

## `parameters` / `macro`

`msg.params` is a comma-separated list of numbers; empty or unparsable entries are dropped.
The payload is a map `{ [number]: value }` with one round trip per number, so a long list
costs a long poll.

## `pmc_read`

`msg.params` is up to 128 comma-separated specs, each
`<area><address>[:byte|word|long]` or `<area><address>.<bit>` — e.g. `R0.0`, `D100:word`.
Areas come from `PMC_AREAS`; an unparsable spec raises with the offending one named, because
silently reading the wrong ladder address is worse than failing. Bit specs return
`{ spec, area, address, bit, value, byte }`, whole ones return the decoded number.

## `command`

`subtype: 'commanded'` asks for the commanded F/S/T/B (`type` −2), anything else for the
modal values (−1). Whether a word is present is decided by the `0x0800` flag, not by the
value, so "no command" and "command value 0" stay distinguishable.

## `work_zero_offsets`

Reads the table size, then tries the **batched** `readzofsall` first and falls back to
`readzofs` per axis. An axis the table does not have answers `EW_ATTRIB`; that is a property
of the table, so it becomes a `null` for that axis instead of failing the field.

## Path split (`path = all`)

`collect()` returns `{ meta, device, paths[] }`. `device` holds only keys measured to be
identical across paths; the classification is **re-checked at runtime** and any key that
differs is demoted back into `paths` with an entry in `device_mismatch`, because publishing
one path's value as the machine's is the failure mode this guards.

## Deadline

`fnAll` checks a per-round wall-clock budget (30 s, `POLL_DEADLINE_MS`) before starting each
read: past it the field is `null` with `errors[key] = { error: 'poll deadline exceeded' }`
and **no `code`** — that is not a CNC status, and a missing `code` must never be read as `0`.
Rationale, the measurement it is derived from, and what it overshoots by are in
`PROJECT_NOTE.md` §*Poll deadline*.

## What every selector shares

- **Errors surfaced, not swallowed.** A reader raises with `function: CNC returned EW_X (n)`,
  so the reason names the function and the status word.
- **One session, then closed.** Connect per poll, disconnect in `finally`. `close` on the node
  destroys the in-flight connection immediately and drops whatever was still queued.
- **The series comes from the controller, not the config.** `cnc_type` reported at connect
  chooses every per-series enum (alarm types, run modes), so a flow copied from another
  machine cannot silently mislabel.
