[!["Buy Me A Coffee"](https://www.buymeacoffee.com/assets/img/custom_images/orange_img.png)](https://www.buymeacoffee.com/zhideloh)


# node-red-contrib-fanuc-focas

A Node-RED node for collecting telemetry from **FANUC CNC controllers** via the **FOCAS2 TCP protocol**.

Pure Node.js — no Python, no native libraries, no FANUC SDK required. Works on any platform including **Raspberry Pi (aarch64/arm64)**.

---

## Features

- Connects directly to FANUC controllers over Ethernet using the FOCAS2 wire protocol
- Selectable **Function** — poll only the data you need per node instance
- Sub-type selector for **Axes Data** (position, servo/spindle load, feedrate)
- Configurable **Parameter** and **Macro** variable reads by number
- Sub-second timer resolution (millisecond companion parameters)
- Correct run-state decoding for Series 16/18/21/0i/30i controllers
- Series 15/15i support via config selector
- Status indicator on each node (blue = polling, green = ok, red = error)

---

## Supported Controllers

| Series | Examples |
|--------|---------|
| Series 0i-D / 0i-F | 0i-D T (lathe), 0i-D M (mill) |
| Series 16i / 18i / 21i | 16i-T, 18i-M |
| Series 30i / 31i / 32i | 30i-B |
| Series 15 / 15i | (select Series 15 in config) |

Requires the **FOCAS Ethernet option** to be enabled on the controller (option code `A02B-0207-J732` or equivalent). Default TCP port is **8193**.

---

## Installation

### From Node-RED Palette Manager

Search for `fanuc-focas` in **Menu → Manage Palette → Install**.

### From command line

```bash
cd ~/.node-red
npm install node-red-contrib-fanuc-focas
```

---

## Usage

1. Drag a **fanuc focas** node onto your flow (found under the *input* category).
2. Double-click it and create a new **FANUC Controller** config:
   - **IP Address** — controller Ethernet IP (e.g. `192.168.0.100`)
   - **FOCAS Port** — default `8193`
   - **CNC Series** — `16/18/21/0i/30i` for most modern controllers
3. Select a **Function** from the dropdown.
4. Wire an **Inject** node (e.g. repeat every 2 seconds) to trigger polling.
5. `msg.payload` contains the result for the selected function.

---

## Functions

| Function | Description | `msg.payload` fields |
|----------|-------------|----------------------|
| **All Data** | Full combined snapshot | `controller`, `machine_id`, `machine_state`, `active_program`, `program_memory`, `calendar`, `pmc_title`, `timers`, `part_count`, `feedrate_spindle`, `axes_data`, `tool_life`, `tool_offsets`, `active_alarms`, `alarm_status`, `pmc_alarms`, `errors` |
| **Status Info** | Machine run state | `mode`, `run_state`, `motion`, `mstb`, `emergency`, `alarm`, `edit` |
| **System Info** | Controller identity | `cnc_type`, `mt_type`, `series`, `version`, `axes`, `max_axes` |

> `axes` is the **current** controlled axis count (`cnc_sysinfo`'s `axes`, e.g. `5` on a
> 5-axis machine); `max_axes` is the maximum the CNC can control (`max_axis`, e.g. `32`).
> Reporting the maximum as `axes` is a common mistake and it is what this node used to do.
| **Timers** | Accumulated time counters | `power_on_time`, `auto_operation_time`, `cutting_time`, `cycle_time` |
| **Axes Data** | Position / load / feed | See sub-types below |
| **Parameters** | Raw CNC parameters | `{ [param_number]: value, … }` |
| **Program Number** | Active program | `running_program`, `main_program`, `running_comment`, `main_comment` |
| **Part Count** | Parts produced | `required_parts`, `lifetime_total` |
| **Tool Life** | Per-group tool life | `group_count`, `using_group`, `groups[]`, `most_used_group`, … |
| **Tool Offsets** | Tool compensation table (read-only) | `ofs_type`, `memory`, `use_no`, `types[]`, `offsets[]` |
| **Alarm Messages** | Active alarms | Array of `{ type, type_code, code, axis, text }` |
| **Alarm Status** | Alarm status word | `status`, `bits[]` of `{ bit, label }` |
| **PMC Alarms** | PMC's own ERxx/WNxx messages | Array of `{ message }` |
| **Macro** | Custom macro variables | `{ [macro_number]: value, … }` |
| **Machine ID** | The CNC's own identity | `cncid`, `cncid_values` |
| **Calendar** | The CNC clock | `year`, `month`, `day`, `hour`, `minute`, `second`, `date`, `time`, `iso_like` |
| **Status Info (extended)** | Run state plus warning / 3D check / restart | `mode`, `run_state`, `motion`, `mstb`, `emergency`, `alarm`, `edit`, `warning`, `o3d_check`, `ext_option`, `restart`, … |
| **Program Memory** | Program count and memory use | `registered_programs`, `available_programs`, `used_memory`, `unused_memory`, `used_percent` |
| **Sequence Number** | The N number being executed | `sequence_number` |
| **Block Counter** | The CNC's block counter | `block_count` |
| **System Software** | Series/version of each system software id | `software[]` of `{ id, series, edition }`, `count` |
| **PMC Title** | Machine-tool builder, model, NC/PMC type | `mtb`, `machine`, `type`, `prgno`, `prgvers`, `prgdraw`, `date`, `design`, `written`, `remarks` |
| **Modal / Commanded F,S,T** | What is in effect, or what this block asks for | `block`, `commands` |
| **Work Zero Offsets** | The work-zero offset table (read-only) | `use_no`, `axis_count`, `offsets[]` |
| **Maintenance Items** | The CNC's maintenance items 1–10 | `items[]` |
| **PMC Read** | Machine-builder signals from the PMC | `values[]` |

### Axes Data sub-types

| Sub-type | Description |
|----------|-------------|
| Absolute position | Axis positions in absolute coordinates |
| Machine position | Axis positions in machine coordinates |
| Relative position | Axis positions relative to last reset |
| Distance to go | Remaining distance in current block |
| Servo load meter | Per-axis servo load (%) |
| Spindle load meter | Spindle load (%) |
| Spindle motor speed | Actual spindle RPM |
| Actual feedrate | Feedrate in mm/min |

### Position reads

The position sub-types return **one entry per controlled axis**, in axis order, and
nothing else:

```json
"absolute_position": { "ABS": [0, 0, 0] }
```

> The controller sizes a position block for the *maximum* axis count and leaves the slots
> past the axes it controls undefined. Those slots still carry a decimal flag, so decoding
> them yields plausible-looking numbers that are not positions — the official library hands
> back the same integers at the same indices and leaves it to the caller not to read them.
> The node bounds the array by the controlled-axis count reported by the CNC, so a
> 3-axis machine gets 3 entries however large the configured maximum is.

### Load meters

Both load meters are read with their own FOCAS functions — `cnc_rdsvmeter` and
`cnc_rdspmeter` — not from diagnostic data. Each returns **one value per axis or spindle**,
and the names are kept in a parallel array beside it:

```json
{
  "servo_load_percents": [12, 7, 31],
  "servo_axes": ["X", "Y", "Z"]
}
```

```json
{
  "spindle_load_percents": [0],
  "spindle_names": ["S"]
}
```

Every payload also carries `path` (the FOCAS path it was read on) alongside `timestamp`;
on a single-path controller it is `1`.

`servo_load_percents` and `spindle_load_percents` are **arrays holding one number per axis /
spindle**, each with a name list of the same length and order: entry `i` of the values
belongs to `servo_axes[i]` / `spindle_names[i]`. A number alone is not enough to act on —
`[12, 7, 31]` does not say which axis is at 31 %.

> **Index them together, and read the names first.** A pair of arrays is the shape a Node-RED
> flow consumes most easily (`sv.servo_load_percents[2]`), but nothing inside the payload
> links the two lists. The node therefore refuses to publish a reading it cannot name: if the
> controller answers fewer names than values, the whole meter degrades to `null` rather than
> emitting an unnamed number.
>
> **`servo_load_percents` and `servo_current_amps` must be the same length.** They share one
> `servo_axes`, so a controller that returns a truncated reply for one meter and a full reply
> for the other cannot be represented: index 3 would name a different axis in each list. In
> that case `All Data` sets `axes_data` to `null` and records the reason under
> `errors.axes_data` — a single `Axes Data` poll of each sub-type still works, because each
> one slices the names to its own length.

> **`spindle_load_percents` is the controller's answer, and on the 31i machines here it is
> `0`.** `cnc_rdspmeter(type=0)` sends selector `4` on the wire and those controllers return
> 0 there; `0x40[0]` (the selector `cnc_rdspload` uses) returns a different, unclamped number
> in the 0..180 range that swings on a stable cut and stays ~150 at an idle spindle, so it is
> not a spindle load either. The value is reported as the controller answers it rather than
> substituted, because a plausible-looking number from an unidentified selector is worse
> than an honest zero. Spindle **speed** (`actual_spindle_rpm`, selector `5`) is verified and
> correct.
>
> **Servo loads can exceed 100 %.** A heavy cut on this 31i read `241`, and `122` is
> ordinary. Do not use `load > 100` as a fault test for the servo meter.
>
> Both meters decode **one 8-byte record per axis / spindle** (`data` at +0, `unit` at +4,
> `dec` at +6 — the field at +4 reads `10` on every record and is not the `LOADELM` unit
> enum). `cnc_rdspmeter` was decoded with a 16-byte stride, which read record 0 correctly
> and every later record out of the padding; on a single-spindle machine that only showed up
> as an occasional implausible value (`584 %`). Fixed 2026-11-17 against the 31i at
> `10.192.232.189` — see `docs/PROJECT_NOTE.md`.
>
> `cnc_rdspmeter`'s 64-byte reply carries the first record as the real value and the rest
> as padding (the spindle label appears as ASCII, e.g. `G40A`), so the controller's spindle
> count — not the payload length — bounds the read.

Selecting **Servo load current** reads the same axes in Ampere, sharing `servo_axes`:

```json
{
  "servo_current_amps": [1.85, 0.42, 3.07],
  "servo_axes": ["X", "Y", "Z"]
}
```

It is the same FOCAS call the per-cent meter uses, with the load-current selector, so both
are magnitudes — a regenerating axis reads positive in either. The controller reports the
scale alongside the value (decimal 0 for per cent, 2 for Ampere) and the node applies it.
`cnc_rdaxisdata`, the SDK call that also exposes this reading, has no opcode of its own;
see `docs/PROJECT_NOTE.md` for how the vendor library reaches it.

> The number of axes and spindles is read from the controller (`cnc_rdaxisnum`) rather than
> assumed from the configured maximum, so the arrays are never padded out with unused axes.

### Timer format

Each timer returns both a machine-readable value and a formatted string:

```json
"cutting_time": {
  "total_seconds": 53594.237,
  "formatted": "14h 53m 14.237s"
}
```

### Alarm messages

Active alarms are read with `cnc_rdalmmsg` using alarm category `-1` (*all type*), so every
category is collected in one request. Each entry carries both the decoded label and the raw
numeric category:

```json
[
  {
    "type": "Parameter switch on (SW)",
    "type_code": 0,
    "code": 100,
    "axis": 0,
    "text": "PARAMETER ENABLE SWITCH ON"
  }
]
```

> **Alarm `type` is not universal.** The numeric category is an index into a per-series enum —
> the same number means different things on Series 15i, 16i/18i/21i/0i-A/B/C and
> 30i/31i/32i/0i-D/F/PMi-A. The node picks the right table from the controller's reported
> CNC type. `type_code` is always the raw value, so a label can be re-derived if the
> controller is not recognised.
>
> Message text is limited to 32 characters by `cnc_rdalmmsg` on every series — the spec
> says so and points at `cnc_rdalmmsg2` for the 30i family. The node sends the documented
> 32 and validates that the payload is a whole number of records, so a layout mismatch
> raises instead of silently mis-slicing every alarm.

When **Function** is `Alarm Messages` the payload is an **array**, with the poll timestamp
attached as a property (not visible when the array is JSON-serialised). Other functions return
an object containing `timestamp`.

On a multi-path controller read with `path=all`, the alarm arrays are `paths[]` entries: each
one is the array itself plus a `path` property, and the poll time is `meta.timestamp` — not a
per-path property, because the whole payload is one sample.

### Alarm status

The status word is a **different read from the messages**, and the two do not have to agree.
`cnc_alarm2` returns a 32-bit bitmask; bit *N* is the condition `cnc_rdalmmsg` would report as
category *N*, so the labels come from the same per-series table. A bit can be set with no
message to match it — a status bit is a condition, not always something the controller turns
into text.

```json
{
  "status": 130,
  "bits": [
    { "bit": 1, "label": "Foreground P/S (PS)" },
    { "bit": 7, "label": "PMC error (PC)" }
  ]
}
```

`status` is the raw word and every set bit appears in `bits` with its number and label, so a
label can be re-derived if the controller is not recognised. The 16-bit `cnc_alarm` is not
used: over Ethernet the SDK marks it unsupported on 16i/18i/21i, and it cannot carry the upper
bits the 30i family needs. On the wire `cnc_alarm` and `cnc_alarm2` are the same call.

### PMC alarms

The PMC's **own** ERxx/WNxx messages — ROM parity, I/O allocation errors, ladder size errors.
This is the PMC itself failing, **not** the ladder's external (EX) messages: those arrive as
CNC alarms and appear under `Alarm Messages` instead. The text is served by the FOCAS library's
`fwpmcalm.ini`, so message bodies live on the PC, not on the machine.

```json
[
  { "message": "ER30 Battery Alarm" }
]
```

This is its own field for that reason — merging it into `active_alarms` would mix a PMC fault
with the alarms the ladder is reporting. The call reports whether more alarms are waiting, so
the node pages rather than truncating (capped, so a controller that always says "more" cannot
run the loop away).

### Tool life

**Tool Life** reads the CNC's tool-life management: one entry per registered tool group,
plus the group the machine is currently working through.

```json
{
  "group_count": 3,
  "max_group": 128,
  "max_tool": 24,
  "max_minute": 9999,
  "max_cycle": 9999,
  "using_group": 2,
  "next_group": 3,
  "selected_group": 2,
  "groups": [
    {
      "group": 1,
      "tool_count": 6,
      "life": 500,
      "counter": 412,
      "remaining": 88,
      "usage_percent": 82.4,
      "count_type": 0,
      "unit": "count",
      "in_use": false,
      "life_rest_raw": 0,
      "geometry_z": { "offset": 1, "value": "129.965", "raw": 129965, "dec": 3 }
    }
  ],
  "most_used_group": 1,
  "timestamp": "2026-09-28T07:35:23.213Z"
}
```

> `geometry_z` is the **current tool's Z geometry compensation for that group**, and it is
> the only signal a tool change can be inferred from — a change of this value, not of the
> counter, means the machine actually swapped. It is resolved in three steps: read the
> group's current tool with `cnc_rd2tlifedata` (`h_code`, falling back to `tool_num`), look
> that number up in the tool offset table (`cnc_rdtofsr`), and take the column labelled
> `tool length geometry` (M series) or `Z geometry` (T series) — by **label**, because the
> type number differs per machine.
>
> The record is `{ offset, value, raw, dec }`: `offset` is the compensation number it came
> from (it used to be a separate `geometry_z_offset` field), `value` is the formatted string
> at the controller's `dec`, and `raw`/`dec` are kept so the number can be recomputed or
> converted without going back to the offset table. Compare `value` — a string — rather than
> `raw` when detecting a tool change, so two different `dec` settings of the same machine
> are not read as two different tools.
>
> **`geometry_z: null` means "not read this round", not "zero".** That happens when the
> group has no current tool (`EW_NUMBER`), the offset number is not in the table, or the
> machine has no Z geometry column. A consumer must keep the previous value in that case;> treating it as `"0"` would invent a tool change on the next poll. This is the same rule
> the platform's `ToolLifeGroupDto.GeometryZ` documents.
>
> Both reads behind it are **best effort and read-only**: without a tool-life option, or with
> an unreadable offset table, the groups simply keep `geometry_z: null`. They cost one
> `cnc_rd2tlifedata` per group plus one shared `cnc_rdtofsr` per type, measured at ~0.9 s for
> 23 groups on the 31i at `10.192.232.189`.

> `count_type` is **per group** — `0` counts parts, `1` counts minutes — so each group
> carries its own `unit`. `remaining` prefers the CNC's own rest counter when it reports
> one (tool life management B; the value the change decision uses) and otherwise falls
> back to `life − counter`; the raw value is kept as `life_rest_raw`. A group with no life
> set (`life: 0`) gets `remaining: null` and `usage_percent: null`, never `0` — "0
> remaining" would read as a spent tool and "0%" as plenty left. Groups with no tools
> registered are skipped.
>
> **Needs the CNC's tool life management option.** Without it the controller answers
> `EW_NOOPT (6)`, the poll raises, and the node reports it — rather than returning an
> empty tool table that looks like "no tools".
>
> The wire layout is *not* the SDK's C struct: fields are widened to 4-byte longs, `cnc_rdngrp`
> and `cnc_rdtlinfo` return the same 20-byte block, and `cnc_rdusegrpid` returns only three
> longs. The offsets were corrected against a controller with the option on; see
> [`docs/PROJECT_NOTE.md`](docs/PROJECT_NOTE.md). `node tools/probe-toollife.js <ip>` dumps the raw payloads.
>
> Groups are read a page at a time: the controller refuses a single oversized
> `cnc_rdgrpinfo4` (measured ceiling `num_to_read = 103`), so the node pages through with
> `grp_no` instead of asking for every group in one call.
>
> The limits and the group count are read with `cnc_rdtlinfo` / `cnc_rdngrp` /
> `cnc_rdusegrpid`, and are **best effort**: if one fails the payload still comes back with
> that part zeroed, and the reason goes to the Node-RED log only (`tool_life.readtlinfo`,
> …) — not to the payload's `errors`, which is keyed by top-level field and this is already
> `tool_life`. Only `cnc_rdgrpinfo4` is required — without the option it is what raises
> `EW_NOOPT`.

### Tool offsets

**Tool Offsets** reads the tool compensation table: how many offsets the machine has, and
every offset's value per type.

```json
{
  "ofs_type": 0,
  "memory": "memory A",
  "use_no": 99,
  "unit": "mm",
  "unit_source": "parameter 5001 bit 0",
  "types": [
    { "type": 0, "label": "cutter radius wear" },
    { "type": 1, "label": "cutter radius geometry" },
    { "type": 2, "label": "tool length wear" },
    { "type": 3, "label": "tool length geometry" }
  ],
  "offsets": [
    {
      "number": 1,
      "values": {
        "0": { "label": "cutter radius wear",     "value": 0,       "raw": 0,     "dec": 3 },
        "1": { "label": "cutter radius geometry", "value": 0,       "raw": 0,     "dec": 3 },
        "2": { "label": "tool length wear",       "value": 0.08,    "raw": 80,    "dec": 3 },
        "3": { "label": "tool length geometry",   "value": 129.907, "raw": 129907, "dec": 3 }
      }
    }
  ]
}
```

> **Read-only.** The node has no write path for offsets — not a disabled one, an absent
> one. A wrong write opcode changes a machine's offsets, and none of the write calls
> (`cnc_wrtofs`, `cnc_wrtofsr`, `cnc_wrzofs`) has been captured from the vendor library.
>
> `raw` and `dec` are carried alongside `value` so the unscaled integer is available when
> the decimal position matters. `unit` is on the wire but read 10 on every record measured,
> which is not the `LOADELM` unit enum, so it is not interpreted.
>
> **`unit` / `unit_source` are new.** `unit` is `"mm"` or `"inch"`, read from parameter
> 5001 bit 0 (input unit: 0 = metric, 1 = inch) — the same source the C# collector uses, so
> the two agree. Without it a raw `129965` could not be shown as a length. When the
> parameter cannot be read — or comes back as a scaled (`real`) value, whose bit 0 is gone
> — `unit` is `""` and `unit_source` says why: an unknown unit is better than a wrong one,
> so the node never defaults to `mm`.
>
> The type numbers follow the spec's per-series enum, and the **label comes from the
> controller's `mt_type`**: an M series has cutter radius / tool length, a T series has
> X / Z / nose R under the same numbers.
>
> The table is read with `cnc_rdtofsr` (one call per type) rather than one call per offset:
> measured on a 31i, 396 single reads took 5.5 s against 163 ms for four range reads. The
> range form's `type` numbering is **not** the single form's — measured over the whole
> table, `range type = 3 − single type` — so the node maps the spec enum onto it.
>
> Needs the CNC's tool compensation option; without it the controller answers `EW_NOOPT`
> and the field is `null` with the reason in `errors`.

### Machine ID

```json
{
  "cncid": "3c7b5d01-56818a9a-be282789-6462c4fd",
  "cncid_values": [1014717697, 1451330202, 3190302601, 1684194557]
}
```

The CNC's own identity, read with `cnc_rdcncid`. This is the only identifier here that
survives a software upgrade, so a multi-machine flow should key on it rather than on
`series`/`version` — those are shared by every machine of the same model.

> **0i-D/F and 30i only.** On older series the controller answers `EW_FUNC` and the
> field is `null` with the reason in `errors`.

### Calendar

```json
{
  "year": 2026, "month": 11, "day": 13,
  "hour": 17, "minute": 18, "second": 26,
  "date": "2026-11-13", "time": "17:18:26",
  "iso_like": "2026-11-13T17:18:26"
}
```

Read with `cnc_gettimer`. Date and time are **two calls** — each fills only its own half
of the 12-byte reply, and the half that was not asked for keeps whatever was in the
buffer, so the node reads both and takes each from the call that asked for it.

> The CNC clock carries **no timezone**. `iso_like` has no `Z` and no offset on purpose:
> it is not UTC and not necessarily local time. Do not label it as either.

### Status Info (extended)

`cnc_statinfo2` — the same run state as **Status Info** plus `warning`, `o3d_check`,
`ext_option` and `restart`. The fields `cnc_statinfo` also reports (`mode`, `run_state`,
`motion`, `mstb`, `emergency`, `alarm`, `edit`) are labelled with the **same tables**, so
a flow can read either function and get the same strings. The four extra fields are raw:
their enums differ per series and nothing here interprets them.

> The reply is three sub-requests in one frame, and the assembly is not the C struct's
> field order: the first block starts at `aut`, and `hdck`/`tmmode` arrive in the second.
> Reading it in declaration order shifts every field by two and reports `run_state: "****"`
> on a machine that is running.

> **0i-D/F and 30i only.** On older series it answers `EW_FUNC`.

### Program Memory

```json
{
  "registered_programs": 0,
  "available_programs": 880,
  "used_memory": 179500,
  "unused_memory": 8309500,
  "used_percent": 2.1
}
```

`used_percent` is `null` when the total is zero — never `0 %`, which would read as
"empty" rather than "unknown".

> The wire is **four longs** — registered, available, used memory, unused memory — not the
> C `ODBNC` union's two shorts then two longs. Reading it the C way reports
> `registered_programs: 0` on a machine with 129 programs registered.

### Sequence Number and Block Counter

Neither is in **All Data** any more (see *What All Data does not read*); poll the
*Sequence Number* / *Block Counter* functions instead.

`sequence_number` is the N number of the block being executed. A program with no N
numbers leaves it at the last one it saw, so treat it as a progress hint, not an exact
position.

`block_count` needs the **program restarting** option; without it the controller answers
`EW_NOOPT` and the field is `null`.

### System Software

```json
{
  "software": [
    { "id": 257,  "series": "G40A", "edition": "60.0" },
    { "id": 337,  "series": "60W4", "edition": "0023" },
    { "id": 513,  "series": "40A5", "edition": "34.0" },
    { "id": 529,  "series": "1967", "edition": "8B"   },
    { "id": 1281, "series": "9DB0", "edition": "0024" }
  ],
  "count": 20
}
```

Read with `cnc_rdsyssoft3`: one entry per software id the controller reports — CNC basic and
option software, PMC system and ladder, servo, spindle, graphic. `id` is the spec's
`soft_id` (`0x0101` = CNC basic software, `0x0201` = PMC system software 1, …); `series`
and `edition` are the 5-character ASCII fields.

> **The reply is paged.** `cnc_rdsyssoft3` starts at `s_id` and returns up to 40 entries,
> and a controller with more options needs another call at `last_id + 1`. The node follows
> that, stopping on a short page, on reaching the advertised `all_num`, or at the highest
> `soft_id` the spec defines (`0x0a18`). A paging loop with no upper bound would keep
> asking a controller that always answers a full page.
>
> The request arguments are `(s_id, read_num, 0, 0, 0)` — **`read_num` is the second slot**,
> not the fourth. In the fourth slot the controller answers `EW_LENGTH (2)`, which looks like
> a bad length rather than a misplaced argument.
>
> Empty slots are filtered out: a controller can answer an all-blank record (measured: id
> `0x0251`), which is "no software here", not "software with an empty version".
>
> 0i-D/F and 30i only; older series answer `EW_FUNC` and the field is `null`.

### PMC Title

```json
{
  "mtb": "DMG MORI CO., LTD.",
  "machine": "NH DMU SERIES",
  "type": "F31iB PMC",
  "prgno": "1967",
  "prgvers": "8B",
  "prgdraw": "6L8119678B",
  "date": "2024.02.26",
  "design": "E.TSUTAMURA/K.FUKUNAGA",
  "written": "MASTER:5470373",
  "remarks": "6L8119678B(BASE:I81884B89)"
}
```

Read with `pmc_rdpmctitle` — who built the machine and what model it is, which `cnc_sysinfo`
cannot say (it reports what the *CNC* is, shared by every machine of that controller model).

> **The wire is NOT `ODBPMCTITLE`.** The C struct is 380 bytes with 48-byte name fields; this
> function answers **256 bytes** with these widths:
>
>     mtb[32] machine[32] type[32] prgno[4] prgvers[2]
>     prgdraw[32] date[16] design[32] written[32] remarks[32]
>
> Decoding with the header's widths reads the builder and model correctly and then shifts
> everything after `prgvers` by two fields — the date comes back inside the designer name.
> Pinned by answering a byte-pattern stub and reading the struct back, so every offset names
> its source byte (see `docs/PROJECT_NOTE.md`).
>
> The command pair is **2/1**, like the other PMC calls: 1/1 is answered `EW_PATH`.
>
> 0i-D/F, 30i and PMi-A only. Other failures (no PMC, ladder broken, title being edited) are
> `EW_NOPMC` / `EW_DATA` / `EW_REJECT` and the field is `null` with the reason in `errors`.

### Modal / Commanded F,S,T

```json
{
  "block": "modal",
  "commands": {
    "F": { "value": 5000, "raw": 5000, "dec": 0, "address": "F", "number": 0 },
    "S": { "value": 1400, "raw": 1400, "dec": 0, "address": "S", "number": 0 },
    "T": { "value": 13,   "raw": 13,   "dec": 0, "address": "T", "number": 0 },
    "M1": { "value": 8,   "raw": 8,    "dec": 0, "address": "M", "number": 1 }
  }
}
```

Choose **Modal** for what is in effect or **Commanded** for what the current block asks
for. Only records the controller marks as present are included, so **a missing key means
"no command", not "zero"** — the distinction the rest of the payload keeps.

> **Not available on 16i/18i/21i.** Those need `cnc_modal`, which is a different struct
> and a different type enum; this node does not implement it.

### Work Zero Offsets

```json
{
  "use_no": 307,
  "axis_count": 5,
  "offsets": [
    { "number": 0, "values": {
        "1": { "value": 0,        "raw": 0,       "dec": 3, "unit": 10 },
        "2": { "value": 0,        "raw": 0,       "dec": 3, "unit": 10 }
    } },
    { "number": 1, "values": {
        "1": { "value": -299.015, "raw": -299015, "dec": 3, "unit": 10 },
        "2": { "value": -199,     "raw": -199000, "dec": 3, "unit": 10 }
    } }
  ]
}
```

Read with `cnc_rdzofs`. **Read-only** — the node has no write path for offsets. An axis
the table does not have is `null`, not zero.

> **`use_no` is a COUNT, and the numbers run `0 .. use_no − 1`.** Per the spec, `0` is the
> external work zero, `1..6` are G54–G59, and `7..306` are G54.1P1–P300; the 31i at
> `10.192.232.189` reports `use_no = 307` and answers numbers 0–306 (307 answers
> `EW_NUMBER`). The node used to loop `1..use_no`, which dropped the external offset and
> requested one number too many. Fixed 2026-11-17.
>
> The wire arguments are `(number, number, axis)`: the second slot **repeats** the offset
> number. Sending the C order `(number, axis, length)` is answered `EW_ATTRIB`, which is
> what made this look unimplementable until the capture showed the repeat.
>
> **Axis reads are batched.** `axis = -1` (`ALL_AXIS`) answers every axis of one offset in
> a single reply — measured 256 bytes = 32 × 8-byte records, the first `axis_count` of them
> byte-identical to the per-axis reads. The node uses it and falls back to one call per axis
> only if a controller refuses it. On a 307-offset 5-axis table that is 307 round trips
> instead of 1535: **21.5 s → 4.6 s** on the 31i at `10.192.232.189`.

### Maintenance Items

```json
{
  "items": [
    { "index": 1, "name": "Spindle oil", "type": 1,
      "total": 1000, "remain": 250, "stat": 0, "remain_percent": 25 }
  ]
}
```

The CNC's maintenance items 1–10. `total`/`remain` are in whatever unit `type` selects
and the interface does not return that unit, so the raw numbers are kept.
`remain_percent` is `null` when `total` is zero.

### PMC Read

Reads machine-builder signals straight out of the PMC — door interlocks, clamps,
cycle-complete, counters, whatever the ladder exposes. The address map belongs to the
machine builder, so nothing here interprets the values.

Give a comma-separated list of addresses (up to 128):

```
R0.0            one bit of R0
R0              R0 as a byte
D100:word       D100 as a 16-bit word
D100:long       D100 as a 32-bit long
K0.0            one bit of K0
```

Areas: `G F Y X A R T K C D`.

```json
{
  "values": [
    { "spec": "R0.0", "area": "R", "address": 0, "bit": 0, "value": 0, "byte": 20 },
    { "spec": "D100:word", "area": "D", "address": 100, "bit": null,
      "type": "word", "value": 1314, "hex": "0x0522" }
  ]
}
```

> **Read-only.** There is no PMC write path in this node.
>
> The byte path is **little-endian within each 2-byte word**: reading the same 8 bytes
> three ways on a 31i gave `22 05 03 14 …` as bytes, `05 22 14 03 …` as words and
> `14 03 05 22 …` as longs. The node reads at byte width and assembles wider values
> itself, so there is one ordering rule rather than three.
>
> The command pair is **2/1**, not 1/1 — the second word is a path/unit selector, and
> sending 1/2 is answered `EW_PATH` for a function that has no path argument.

### Series support

The identity and context functions are not on every series. From each function's vendor
support table — and this node is Ethernet-only, so "HSSB only" and "cannot be used" both
mean *not on this machine*:

| Function | Available on |
|---|---|
| Machine ID, Status Info (extended) | 0i-D/F, 30i |
| System Software | 0i-D/F, 30i |
| PMC Title | 0i-D/F, 30i, PMi-A |
| Maintenance Items | 16i-B and later |
| Modal / Commanded F,S,T | 15i, 0i-D/F, 30i (not 16i/18i/21i) |
| Everything else here | 15i and later, but HSSB-only on the non-i series |

A function the series does not have answers `EW_FUNC` or `EW_NODLL`. In `All Data` that
becomes a `null` field plus an `errors` entry, so it never blanks the rest of the
snapshot — but on an older machine it costs a round trip per poll. Use the individual
functions for a mixed fleet.

### What All Data does not read

Six reads have their own function but are **deliberately absent from `All Data`**, because
each costs a round trip on every poll for a value that is series-gated or infrequently
fitted:

| Field | Function | Why it is not in All Data |
|---|---|---|
| `sequence_number` | Sequence Number | a progress hint, changes every block |
| `modal_commands` | Modal / Commanded F,S,T | `cnc_rdcommand` does not exist on 16i/18i/21i |
| `maintenance` | Maintenance Items | 16i-B and later; items change on the hour, not per poll |
| `block_count` | Block Counter | needs the *program restarting* option |
| `machine_state_ext` | Status Info (extended) | 0i-D/F and 30i only; `machine_state` already carries the run state |
| `system_software` | System Software | static for the life of the software; one read at commissioning |

Reading one of them costs one function call and one session round trip. A flow that wants
them every cycle should poll them explicitly rather than pay for them in every snapshot,
and on a mixed fleet (some series lacking `cnc_rdcommand`/`cnc_statinfo2`) that is also
fewer `EW_FUNC` warnings to sift.

### Partial failures — All Data

`All Data` reads every field independently, so one failing function degrades **only that field**
instead of blanking the whole snapshot:

```json
{
  "machine_state": { "mode": "MEMory", "run_state": "STaRt", "alarm": null, "...": "..." },
  "active_alarms": null,
  "errors": {
    "active_alarms": { "code": 6, "name": "EW_NOOPT",
                       "error": "cnc_rdalmmsg: CNC returned EW_NOOPT (6)" }
  },
  "timestamp": "2026-05-28T07:35:23.213Z"
}
```

Every payload also carries an **`errors` object**, keyed by the snapshot field that failed.
It is `{}` when everything was read, so a consumer can test `Object.keys(errors).length`
without special-casing absence. Each entry is:

| Key | Meaning |
|---|---|
| `code` | The CNC's status word (`6` = `EW_NOOPT`, `8` = `EW_HANDLE`, …). **Absent** when the failure was not a CNC status — a malformed reply or a socket fault has no code, and that must not be read as `0`. |
| `name` | The `EW_*` name for that code, for logs and UI. |
| `error` | The full message the reader raised, including the function name. |

The rules are otherwise unchanged:

- A field that could not be read is **`null`**, and the same reason still goes to the
  **Node-RED log** as a warning (`all: active_alarms could not be read — …`), so a flow that
  never looks at `errors` behaves exactly as before.
- `null` means **not read**; `[]` means **read cleanly, found nothing**; a number means the
  controller reported that number. The three are deliberately distinguishable.
- `axes_data` and `tool_life` are each **one field**: every sub-read they make is part of the
  same key, so a single failure degrades the whole block to `null`. On a machine without the
  tool-life option that is how `tool_life` reads.
- `tool_offsets` is one field too, and degrades the same way — on a machine without the
  tool-compensation option it is `null`.
- `active_alarms` is **`null` when the alarm read failed** and **`[]` when the controller
  answered but has no active alarms**.
- The three alarm fields are **three independent reads** (`cnc_rdalmmsg`, `cnc_alarm2`,
  `pmc_rdalmmsg`), so one can fail, or be empty, while the others are fine — a PMC fault does
  not blank the NC messages and vice versa.
- Only the other **Functions** (single-value polls) raise. If you want a failure to be visible
  as a node error rather than a degraded payload, poll `Alarm Messages` on its own.
- A round that runs past its wall-clock budget stops issuing reads; the fields it never
  reached are `null` with `errors[key] = { "error": "poll deadline exceeded" }` and **no
  `code`**, because that is not a CNC status. The budget is 30 s (`FANUC_POLL_DEADLINE_MS`
  overrides it), against a measured healthy round of about 1.4 s.

> **`errors` is additive.** It was added after the fields above and does not change any of
> them; a consumer written against the earlier shape keeps working. It exists because a
> remote MQTT consumer cannot read the Node-RED log, and `EW_NOOPT` ("option not fitted")
> and `EW_HANDLE` ("session lost") need completely different handling.

---

## Example Payload — All Data

```json
{
  "controller": {
    "cnc_type": "31",
    "mt_type": "M",
    "series": "G40A",
    "version": "37.0",
    "axes": 5,
    "max_axes": 32
  },
  "machine_state": {
    "mode": "MEMory",
    "run_state": "STaRt",
    "motion": "Moving",
    "mstb": "Inactive",
    "emergency": null,
    "alarm": null,
    "edit": "Inactive"
  },
  "active_program": {
    "running_program": "O8888",
    "main_program": "O8888",
    "running_comment": "DRIVING BAND TURNING",
    "main_comment": "DRIVING BAND TURNING"
  },
  "timers": {
    "power_on_time":       { "total_seconds": 810844,    "formatted": "225h 14m" },
    "auto_operation_time": { "total_seconds": 183989.237,"formatted": "51h 06m 29.237s" },
    "cutting_time":        { "total_seconds": 53594.237, "formatted": "14h 53m 14.237s" },
    "cycle_time":          { "total_seconds": 47.123,    "formatted": "0h 00m 47.123s" }
  },
  "part_count": {
    "required_parts": 500,
    "lifetime_total": 488584
  },
  "feedrate_spindle": {
    "actual_feedrate_mm_min": 24000,
    "actual_spindle_rpm": 101
  },
  "axes_data": {
    "absolute_position": { "ABS": [0, 0, 0] },
    "machine_position": { "REF": [0, 0, 0] },
    "relative_position": { "REL": [0, 0, 0] },
    "distance_to_go": { "DIST": [0, 0, 0] },
    "servo_load_percents": [12, 7, 31],
    "servo_axes": ["X", "Y", "Z"],
    "spindle_load_percents": [0],
    "spindle_names": ["S"],
    "servo_current_amps": [1.85, 0.42, 3.07]
  },
  "tool_life": {
    "group_count": 3,
    "max_group": 128,
    "max_tool": 24,
    "max_minute": 9999,
    "max_cycle": 9999,
    "using_group": 2,
    "next_group": 3,
    "selected_group": 2,
    "groups": [
      { "group": 1, "tool_count": 6, "life": 500, "counter": 412, "remaining": 88,
        "usage_percent": 82.4, "count_type": 0, "unit": "count", "in_use": false,
        "life_rest_raw": 0 }
    ],
    "most_used_group": 1
  },
  "tool_offsets": {
    "ofs_type": 0,
    "memory": "memory A",
    "use_no": 99,
    "unit": "mm",
    "unit_source": "parameter 5001 bit 0",
    "types": [
      { "type": 0, "label": "cutter radius wear" },
      { "type": 1, "label": "cutter radius geometry" },
      { "type": 2, "label": "tool length wear" },
      { "type": 3, "label": "tool length geometry" }
    ],
    "offsets": [
      { "number": 1, "values": {
          "0": { "label": "cutter radius wear",     "value": 0,       "raw": 0,      "dec": 3 },
          "1": { "label": "cutter radius geometry", "value": 0,       "raw": 0,      "dec": 3 },
          "2": { "label": "tool length wear",       "value": 0.08,    "raw": 80,     "dec": 3 },
          "3": { "label": "tool length geometry",   "value": 129.907, "raw": 129907, "dec": 3 } } }
    ]
  },
  "active_alarms": [],
  "alarm_status": { "status": 0, "bits": [] },
  "pmc_alarms": [],
  "system_software": {
    "software": [
      { "id": 257,  "series": "G40A", "edition": "60.0" },
      { "id": 513,  "series": "40A5", "edition": "34.0" }
    ],
    "count": 20
  },
  "pmc_title": {
    "mtb": "DMG MORI CO., LTD.",
    "machine": "NH DMU SERIES",
    "type": "F31iB PMC"
  },
  "errors": {},
  "timestamp": "2026-05-28T07:35:23.213Z"
}
```

With an alarm present, `active_alarms` fills in:

```json
  "active_alarms": [
    {
      "type": "Parameter switch on (SW)",
      "type_code": 0,
      "code": 100,
      "axis": 0,
      "text": "PARAMETER ENABLE SWITCH ON"
    }
  ],
  "alarm_status": {
    "status": 1,
    "bits": [ { "bit": 0, "label": "Parameter switch on (SW)" } ]
  },
  "pmc_alarms": [],
  "timestamp": "2026-05-28T07:35:23.213Z"
}
```

---

## Dynamic Override

You can override the configured function at runtime by setting properties on the incoming message:

| Property | Description | Example |
|----------|-------------|---------|
| `msg.function` | Override function | `"status_info"` |
| `msg.subtype` | Override axes sub-type | `"abs_pos"` |
| `msg.params` | Override parameter/macro numbers | `"6711,6712"` |

---

## run_state Values

| Value | Series 16/18/21/0i/30i | Series 15/15i |
|-------|------------------------|---------------|
| `****` | Reset / not in auto | — |
| `STOP` | Stopped in auto | Stopped |
| `HOLD` | Feed hold | Feed hold |
| `STaRt` | Auto running ✓ | Auto running |
| `MSTR` | Tool retract / MDI exec | M/S/T executing |

> **Note:** Series 16/18/21/0i/30i `run=0` means reset (not running), not STOP. Using the wrong table is a common source of misclassified machine states.

### motion and mstb Values

Both are enums, not booleans — collapsing them to a flag loses a state:

| Field | Value | Meaning |
|-------|-------|---------|
| `motion` | `Stopped` | `***` — no axis movement |
| | `Moving` | `MoTioN` |
| | `Dwelling` | `DWeLl` — a dwell is not movement |
| | `Waiting` | `Wait` (TT only) |
| `mstb` | `Inactive` | `***` — no M/S/T/B function |
| | `Finished` | `FIN` — the function has **finished**, not "is active" |

> `mstb = 1` means FIN, so it reads `Finished`. Labelling it "Active" inverts the meaning.

---

## Multi-Path Machines

On a CNC with more than one **path** (multi-path / loader-control systems), a FOCAS
Data-window read answers for the path the request selects. The **Path** field on the config
node chooses it (default `1`).

A single-path read is unchanged and carries `path` / `max_path` next to `timestamp`.

Set the Path field to **`all`** (or `msg.path = 0` / `"all"`) to read every path. The payload
is then split into machine-wide facts and per-path readings, so nothing whole-machine is
repeated once per path:

```json
{
  "meta": { "timestamp": "2026-12-07T05:37:12.274Z", "max_path": 2 },
  "device": {
    "controller": { "cnc_type": "31", "mt_type": "TT", "series": "G413", "version": "70.0", "max_axes": 32 },
    "machine_id": { "cncid": "3c7b5d01-…" },
    "pmc_title": { … }, "program_memory": { … }
  },
  "paths": [
    { "path": 1, "controller": { "axes": 5 },  "active_program": { "main_program": "O453" },  … },
    { "path": 2, "controller": { "axes": 7 },  "active_program": { "main_program": "O1453" }, … }
  ]
}
```

`meta` carries the two facts that describe the **snapshot**, not the machine: `timestamp`
(one instant for the whole poll — the paths are read in turn, but the payload is one sample,
so a per-path timestamp would invite a comparison that decides nothing) and `max_path` (the
path count). They appear once, in `meta`; neither `device` nor any `paths[]` entry repeats
them.

`device` holds only what is identical on every path **and** whole-machine by nature —
`cncid`, CNC type/series/version, PMC title, program-memory capacity. Note `axes` stays in
`paths[].controller`: it is 5 on one path and 7 on
the other.

Because "identical on both paths" is a hypothesis, the code checks it: `device` is compared
key by key across every path, and any key that disagrees is moved back into `paths[]` and
listed in `device_mismatch`. A mis-classification shows up as that field, never as one
silently-wrong copy.

The path count comes from the controller's **open-handshake reply** (byte `+22`), received on
every connect — no extra call is made. FOCAS carries the path in the request's `c2` command
word (`c2=1` for path 1, `c2=2` for path 2). See `docs/PROJECT_NOTE.md` § *Multi-path machines*.

## Multiple Machines

Create one **FANUC Controller** config node per machine, each with its own IP address. Wire separate polling chains independently:

```
[Inject 2s] → [fanuc-focas · Lathe 1] → [OPC UA out]
[Inject 2s] → [fanuc-focas · Lathe 2] → [OPC UA out]
```

---

## Requirements

- Node.js ≥ 14.0.0
- Node-RED ≥ 2.0.0
- FOCAS Ethernet option enabled on the controller
- Network access to the controller on its FOCAS port (default 8193)

No additional npm dependencies — uses only Node.js built-ins (`net`, `Buffer`).

---

## Verification
Everything the node reads is checked against the vendor library (`Fwlib64.dll`, loaded through
ctypes) or against captured wire bytes. The scripts are read-only; the measurements behind them
are in [`docs/PROJECT_NOTE.md`](docs/PROJECT_NOTE.md).

```bash
node tools/verify-decoders-offline.js            # no controller needed
node tools/verify-tier12-offline.js              # no controller needed
node tools/verify-node-toollife-offline.js       # no controller needed
node tools/verify-node-alarms-offline.js         # no controller needed
node tools/verify-node-queue-offline.js          # no controller needed — the per-device queue, the poll deadline, close
node tools/verify-focas-api.js <ip>              # every reader, with cross-checks
node tools/verify-axes-vs-sdk.js <ip>            # Axes Data vs the SDK, same second
node tools/verify-tool-vs-sdk.js <ip>            # tool_life / tool_offsets vs the SDK
node tools/verify-load.js <ip>                   # load-meter selector identity
node tools/verify-pipeline.js <ip>               # SPEC -> focas.js -> fanuc-focas.js
node tools/dump-payload.js <ip> [path|all]       # every payload written to logs/
node tools/time-all-data.js <ip> [path|all]      # one poll timed, per reader
```

`logs/` is gitignored; payload dumps and timing reports land there.

## Technical Notes

- **FOCAS is strictly sequential.** Each request must complete before the next is sent on the same TCP connection. This node correctly awaits each response before proceeding.
- **Connection per poll.** A new TCP connection is opened and cleanly closed for each poll cycle, matching the FOCAS session model.
- **The controller accepts only a few concurrent sessions** — 5 on the machine this was measured against. Each poll takes one, so polls that overlap are refused. The poll queue lives on the **config node**, so it serialises **per device**: a message that arrives while a poll is running waits its turn, nothing is dropped, and no second session is opened. Two nodes pointed at the *same* controller share that one queue and take turns — they no longer race for the slots, but their polls no longer run in parallel either, so one injection fanning out to both finishes them one after the other. Nodes pointing at *different* controllers are independent: 40 controllers means 40 queues and a wall-clock of the slowest device, not the sum. Size the inject interval against the sum of that one device's polls.
- **A poll has a wall-clock budget.** One round of `All Data` is 66 reads, and on a sick controller each of them can burn its own 5 s receive timeout — 330 s for one round, with the device's queue held the whole time (640 s for `pmc_read` and its 128-address cap). A round therefore stops after 30 s (`FANUC_POLL_DEADLINE_MS` overrides it): `All Data` leaves the unread fields `null` with `errors[key].error = "poll deadline exceeded"` and **no `code`**, since that is not a CNC status, while a looping single-value Function (`tool_life`, `axes_data: all`, `parameters`, `macro`, `pmc_read`, `work_zero_offsets`) raises the same reason instead of sending a half-read answer. The measured healthy round is 1378–1463 ms (see `tools/time-all-data.js`), so 30 s leaves roughly 20× headroom — including tool-life paging and a 3-path machine.
- **A poll is closed out, not left running.** On node stop/deploy the in-flight connection is destroyed immediately and any message still queued for that device is dropped rather than opening yet another session.
- **A refused session says so.** When every slot is in use the controller answers with frame type `0x0103` instead of the usual open response, and the node reports it as `Open refused by controller — every FOCAS session is in use`, with the raw bytes, rather than the generic "Open handshake failed" that made this look like a network fault.
- The FOCAS wire protocol is reverse-engineered from [`diohpix/pyfanuc`](https://github.com/diohpix/pyfanuc) with several bug fixes applied (valtype-2 unpack, readparam3 fallback guard, statinfo cnctype matching).
- Wire behaviour is cross-checked against the FANUC FOCAS2 SDK (`docs/FANUC_Focas_API/`) — per-function specs in `Document/SpecE/Misc/`, status codes in `Document/SpecE/ERRCODE.HTM`.
- The load-meter function codes and their record layout were read off the official library's own traffic: `tools/probe-dll-opcode.py` drives the 64-bit SDK over a local TCP proxy and decodes the frames the vendor DLL puts on the wire, while `tools/probe-funcsupport.js` prints the whole opcode support map for a controller without needing the DLL. Guessing an opcode is what made the load meters silently report `null` — see `tools/verify-node-load.js`.
- Opcodes are **per-series**, not universal: `cnc_diagnoss` (0x30) answers `EW_FUNC` on a controller that does not implement it, and `cnc_rdparam3` uses a different code on 16i than on 30i/0i-D. Where a function is optional, the node reports the `EW_*` status instead of degrading to `null`.
- **The wire is not the C struct, and the argument order is not the C signature.** `cnc_rdparam3` sends `(number, number, axis)` and answers 8-byte records with the attribute at +6; `cnc_rdprogdir` sends `(start, count, format)` and answers 72-byte records; `cnc_rdmacro`'s second argument is an end number. All of it was pinned against captured traffic on 2026-11-12 and is written up in [`docs/PROJECT_NOTE.md`](docs/PROJECT_NOTE.md). `node tools/verify-decoders-offline.js` guards every decoder with the captured bytes and needs no hardware.
- **PMC calls use a different status table.** `ERRCODE.HTM` gives the PMC Data Window its own codes — `1` is `EW_NOPMC`, `3` is `EW_RANGE`, `4` is `EW_TYPE` — so a PMC failure is reported with the PMC name rather than the CNC one.
- The tool-life function codes were read off the vendor library the same way — `0x48` `cnc_rdusegrpid`, `0x4a` `cnc_rdngrp`, `0x1c1` `cnc_rdgrpinfo4`, `0x1c4` `cnc_rdtlinfo`. The wire offsets were then pinned against a controller with the option on (see [`docs/PROJECT_NOTE.md`](docs/PROJECT_NOTE.md)). `tools/verify-node-toollife-offline.js` guards the decode, the record model and the paging loop with **no hardware** (36 checks); `tools/verify-node-toollife.js` checks it end to end against a real controller.
- FOCAS errors are surfaced, not swallowed: a request that the CNC rejects raises (e.g. `cnc_rdalmmsg: CNC returned EW_ATTRIB (4)`). An empty array from `readalarmcode()` therefore means *no alarms*, nothing else.
- Measured limits of the controllers this has been run against, and the changes deliberately put off for now, are kept in [`docs/PROJECT_NOTE.md`](docs/PROJECT_NOTE.md).
- **The tier-1/2 reads were captured the same way.** `python tools/probe-dll-opcode.py --stub --tier12` puts the vendor library's requests on the wire with no controller attached, which is how `cnc_rdcncid` = `0x0e8`, `cnc_rdcommand` = `0x97`, `cnc_gettimer` = `0x45` and `pmc_rdpmcrng` = `0x8001` (pair **2/1**) were read off. The response layouts were then pinned against the 31i at `10.192.232.189` with `tools/probe-tier12-layout.js`, `tools/probe-tier12-verify.js` and `tools/probe-pmc-byteorder.js`. `tools/verify-tier12-offline.js` guards every decoder with those captured bytes and needs no hardware; `tools/verify-node-tier12.js` checks the same reads end to end against a real controller.
- **The context, PMC-title and group-tool reads were captured on 2026-11-16** with a local proxy driving `Fwlib64.dll` against the 31i at `10.192.232.189`, `cnc_rdtofsinfo` (`0x0a`) run first as a control so a wrong capture could not masquerade as a result:
  `cnc_rdsyssoft3` = `0x01b8` (pair 1/1, args `(s_id, read_num, …)`),
  `pmc_rdpmctitle` = `0x800b` (pair **2/1**),
  `cnc_rd2tlifedata` = `0x004d` (pair 1/1).
  Each response layout was then pinned with a byte-pattern stub — the stub answers wire offset *i* with `i & 0xff` and the DLL's decoded struct is read back, so every field offset names its source byte instead of being inferred from one real sample. That is what showed `pmc_rdpmctitle` to be 256 bytes with 32-byte name fields (not the 380-byte C struct), and `cnc_rd2tlifedata` to be six widened longs rather than the C struct's two shorts plus four longs. Measurements are in [`docs/PROJECT_NOTE.md`](docs/PROJECT_NOTE.md).
- **Two reads were deliberately left out.** `cnc_rdexecprog` (`0x20`) has its opcode captured but its spec page says the execution pointer moves to the next block under single-block operation, and that has not been disproved on a machine that could be watched — so it is not implemented. `cnc_rdopmsg3` (`0xd0`) answered the `cnc_sysinfo` block on every call regardless of its arguments, which is the signature of a wrong opcode, so it has no decoder either. Both are written up in [`docs/PROJECT_NOTE.md`](docs/PROJECT_NOTE.md).

---

## License

MIT
