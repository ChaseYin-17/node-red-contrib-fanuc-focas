# FOCAS1/FOCAS2 API guide

A neutral reference for the FANUC CNC/PMC **Data window** library (`FWLIB32.dll` /
`FWLIB64.dll`): what it is, how you call it, what each status code means, and what differs
per controller series.

This document **states API facts only**. It does not record what this repository measured
on a real machine, what it implemented, or what to avoid — those live beside it:

| Document | Holds |
|---|---|
| **`FOCAS_API_GUIDE.md`** (this file) | the API: connection, structures, enums, `EW_*`, function families, availability |
| **`PROJECT_NOTE.md`** | what this repository measured, captured, implemented and deliberately left out |
| **`NOTE.md`** | pitfalls: official warnings plus integration traps, each with its evidence |

**Where the facts come from.** The vendor SDK at `docs/FANUC_Focas_API/` (gitignored,
proprietary). Paths below are relative to it:

| Path | Contents |
|---|---|
| `Document/SpecE/OVERVIEW.HTM`, `GENERAL.HTM` | library families, calling convention, alignment, series differences |
| `Document/SpecE/ERRCODE.HTM` | the `EW_*` status table, CNC and PMC |
| `Document/SpecE/HANDLE.HTM` | handle lifetime and validity |
| `Document/SpecE/HSSB.HTM`, `LOG.HTM`, `PROTECT.HTM`, `Unsolic.htm` | transport, logging, data protection, unsolicited messaging |
| `Document/SpecE/<Chapter>/<func>.xml` | one page per function (734 XML pages across 19 chapters) |
| `Document/SpecE/All/flist_All.xml` | the function index with the per-series support matrix |
| `Fwlib64/30i/Fwlib64.h` | the C structures and `#define` enums |

The wire protocol is **not** in any of these — the SDK documents the C API, never the bytes
on the socket. `PROJECT_NOTE.md` records the measured frame format and every response
layout this repository depends on.

---

## 1. What the library is

A client library that gives a PC program read/write access to CNC and PMC memory over
Ethernet (TCP/IP) or HSSB:

- controlled axes and spindles: absolute/relative/machine position, remaining distance, feed
- CNC programs: directory, upload, download, verification, search, delete, DNC, MDI
- CNC file data: tool offsets, work zero offsets, parameters, settings, custom macro
  variables, P-code macros, pitch error compensation
- tool life management, tool management, tool geometry size
- history: operation history, alarm history
- servo and spindle data, waveform diagnosis
- PMC: G/F/Y/X/A/R/T/K/C/D/E/Z addresses, PMC alarms, PMC title
- Data Server / DNC1 / DNC2 / OSI-Ethernet, PUNCH PRESS, LASER, WIRE CUT, PROFIBUS-DP

Three properties matter before you write any code:

1. **The C API is documented; the wire is not.** `cnc_rdprogdir(...)` is declared in the
   header; its byte layout on the socket is not. And the layout is usually **not** the C
   struct (see §6.2).
2. **Function codes (opcodes) are not in the header.** They are compiled into the DLL. The
   only faithful source is the DLL's own traffic.
3. **FOCAS1 and FOCAS2 are library generations, not a protocol flag.** FOCAS1 covers
   0i-A/B/C, 15, 15i, 16/18/21, 16i/18i/21i, Power Mate i (32-bit only). FOCAS2 adds
   30i/31i/32i/35i, 0i-D/F, PMi-A (32- and 64-bit).

### 1.1 Library files

32-bit:

| File | Purpose |
|---|---|
| `FWLIB32.DLL` | CNC/PMC Data window control library |
| `FWLIBE1.DLL` | TCP/IP processing library |
| `FWLIB150.DLL` / `FWLIB15i.DLL` / `FWLIB160.DLL` / `FWLIB16W.DLL` | HSSB per series (15-B / 15i / 16-18-21 / 16i-18i-W) |
| `FWLIB0i.DLL` / `FWLIB0iB.DLL` / `FWLIB0iD.DLL` / `FWLIBPM.DLL` / `FWLIBPMi.DLL` | HSSB per series (0i-A / 0i-B / 0i-D / Power Mate / PMi) |
| `FWLIB30i.DLL` / `FWLIBNCG.DLL` / `FWLIB0DN.DLL` | HSSB for 30i/31i/32i/35i, 0i-F, PMi-A / NCGuide(31i…) / NCGuide(0i-D) |
| `FWLIB32.LIB`, `FWLIB32.H`, `FWLIB32.BAS` | import library, C header, VB header |

64-bit: `FWLIB64.DLL`, `FWLIBE64.DLL`, `FWLIB0iD64.DLL`, `FWLIB30i64.DLL`, `FWLIBNCG64.DLL`,
`FWLIB0DN64.DLL`, `FWLIB64.LIB`, `FWLIB64.H`.

The TCP/IP library (FWLIBE1 / FWLIBE64) serves 0i-B/C/D/F, 16i/18i/21i, 15i, Power Mate i-D/H,
Power Motion i-A, 30i/31i/32i/35i and NCGuide. The per-series header files can be used for
both HSSB and TCP/IP; the TCP/IP header is common to all models once the right constant is
defined.

### 1.2 Calling convention

32-bit functions follow the Win32 convention (callable from Visual C++ and Visual Basic 6).
64-bit functions follow the x64 convention (Visual C++). The library is explicitly
multi-thread capable and serialises access to the single system resource (CNC/PMC memory)
itself — that is the *library's* internal locking, not a licence to interleave requests on
your own socket (see `NOTE.md` §2).

### 1.3 Structure alignment

The library is built with **4-byte structure alignment** (`#pragma pack(4)` in
`FWLIB32.H`/`FWLIB64.H`). Consequences:

- A `short` followed by a `long` has a 2-byte gap, and each structure's size is rounded up
  to a multiple of 4.
- `sizeof()` and `offsetof()` are therefore trustworthy; sizes computed from the
  *operator's* manual are not.
- If you redefine a structure that crosses the API boundary, you must also apply
  `pragma pack(4)` (or `/Zp4`) or the layout will differ.

---

## 2. Connection and handle model

### 2.1 Allocating a handle

Ethernet: `cnc_allclibhndl3(ipaddr, port, timeout, &handle)`.

```c
FWLIBAPI short WINAPI cnc_allclibhndl3(const char *ipaddr, unsigned short port,
                                       long timeout, unsigned short *FlibHndl);
```

- `ipaddr` — the CNC's IP address or host name (`"192.168.0.1"`, `"CNC-1.FACTORY"`).
- `port` — the port configured on the CNC for FOCAS1/Ethernet or FOCAS2/Ethernet. **8193**
  is the value every SDK example uses.
- `timeout` — **seconds**. `0` disables the timeout and the library waits forever; never
  pass 0 from an unattended client. The right value depends on the network: ~10 s on a fast
  link, 60 s or more when a slow phone line is in the path.
- `FlibHndl` — out parameter, the handle you pass to every subsequent call.

HSSB uses `cnc_allclibhndl` / `cnc_allclibhndl2` instead; they take no IP or port.

`cnc_settimeout(handle, seconds)` changes the timeout after allocation. `cnc_freelibhndl`
releases it.

### 2.2 Handle rules

- **A handle belongs to the thread that allocated it.** Passing the number to another
  thread does not make it usable there.
- **One TCP connection per process per CNC.** Allocate several handles for the same IP and
  the library still creates a single connection; if it dies, every handle to that CNC dies
  with it. The reason given is board resource economy.
- **A handle that is never freed leaks its management memory.** Repeat it often enough and
  handle allocation starts failing (`EW_HANDLE`).
- **`cnc_freelibhndl` is idempotent except on `EW_HANDLE`** — any *other* return means the
  handle was already free, so calling it again is wrong.
- A process that exits without freeing handles leaves that memory allocated.

### 2.3 CNC power-off behaviour

**HSSB:** after power-off the handle becomes invalid; calls answer `EW_HSSB`, and
`EW_HANDLE` after the CNC comes back up. The handle must be freed and re-allocated.

**Ethernet:** the socket goes **half-open** — the library cannot see the disconnection
because no TCP reset arrives. After the next call times out (at the `cnc_allclibhndl3`
timeout), **all** handles to that CNC become invalid and subsequent calls answer
`EW_SOCKET`. Free them and re-allocate once the CNC is up.

While a function is executing and the CNC loses power, the result is undefined in both
transports.

If `cnc_allclibhndl3` is called with the power off it answers `EW_SOCKET`. A special case:
if a handle already exists and the connection went half-open, a new `cnc_allclibhndl3` can
answer `EW_OK` because it tries to reuse the existing connection.

### 2.4 Session limits

The number of clients that can talk to one CNC at the same time is fixed by the interface
type (`GENERAL.HTM` / *Communication with Ethernet Board*):

| Interface | Concurrent clients | Concurrent PCs |
|---|---:|---:|
| Fast Ethernet Board | 20 | 20 |
| Ethernet Board | 10 (3 with the 6561/03 or 6561/04 board) | 10 |
| Embedded Ethernet | **5** | 1 (recommended) |

Notes that follow from the same section:

- **Embedded Ethernet runs on the CNC CPU.** It is lower priority than automatic operation
  and axis processing, so a cutting machine answers slowly, and heavy polling degrades
  screen display, the C-language executor and the macro executor. The spec therefore advises
  against building a DNC-operation application or a CNC screen display on it.
- Broadcast-heavy networks also cost Embedded Ethernet performance.
- The Ethernet Board is not supported on 30i/31i/32i-A/B, 0i-D, 0i-F or PMi-A, so the
  "3 clients with 6561/03 or 6561/04" figure applies only to 16i/18i/21i and Power Mate i.

### 2.5 HSSB versus Ethernet

Same API surface, different transport, with real behavioural differences
(`GENERAL.HTM` / *Difference of the HSSB version and the Ethernet version*):

- **Ethernet adds four status codes**: `EW_SOCKET`, `EW_PROTOCOL`, `EW_ALARM`, `EW_STOP`.
- **Ethernet replaces the program-transfer family**: `cnc_dwnstart` / `cnc_download` /
  `cnc_dwnend` → `cnc_dwnstart3` / `cnc_download3` / `cnc_dwnend3`; likewise
  `cnc_upstart*` and `cnc_dnc*`.
- **Not available over Ethernet at all**: Data Server / DNC1 / DNC2 / OSI-Ethernet
  functions, servo learning data, the ladder message translation (`pmc_rdmsg` /
  `pmc_wrmsg`), the NC BOOT/IPL functions (SRAM backup/restore, system software exchange),
  and the loader board 5th path (except on 30i).
- Using both the HSSB and the Ethernet libraries at once requires specific editions:
  `A02B-0207-K730` Edition 1.6+ (32-bit) or `A02B-0207-K737` Edition 3.8+ (64-bit).

---

## 3. Data model

### 3.1 Axis counts: `MAX_AXIS` and `ALL_AXES`

`MAX_AXIS` is a **compile-time constant** you must select with a `-D` option when including
the header; it is not a runtime value.

| System | `-D` option | `MAX_AXIS` |
|---|---|---:|
| FS16/18/21, 0i-B, 0i-C, 16i/18i-W, Power Mate i (8 axes) | *(none)* | 8 |
| FS0i-D (32 axes) | `FS0IDD` | 32 |
| FS30i/31i/32i/35i, 0i-F, PMi-A (32 axes) | `FS30D` | 32 |
| FS15-B/15i multi-axis (24 axes) | `M_AXIS2` | 24 |
| FS15-B multi-axis (15 axes) | `M_AXIS1` | 15 |
| FS15-B (10 axes) | `FS15BD` | 10 |
| FS15i (10 axes) | `FS15D` | 10 |
| FS0i-A (4 axes) | `FS0ID` | 4 |
| Power Mate (6 axes) | `PMD` | 6 |

For FS15 you must pick `FS15BD` (15-B) or `FS15D` (15i) by the series.

`ALL_AXES` is `-1`. **Two different "all axes" semantics exist**
(`GENERAL.HTM` / *Difference of the function specifications (Series 15…)*):

- **Series 16/18/21/0, Power Mate** — the buffer you must allocate is sized for the
  *current controlled axes*.
- **Series 15i** — the buffer is sized for the *maximum controlled axes*.

Functions affected include `cnc_absolute`, `cnc_machine`, `cnc_relative`, `cnc_distance`,
`cnc_skip`, `cnc_srvdelay`, `cnc_accdecdly`, `cnc_wrrelpos`, `cnc_prstwkcd`, `cnc_rdzofs`,
`cnc_wrzofs`, `cnc_rdparam`, `cnc_wrparam`, `cnc_rdset`, `cnc_wrset`, `cnc_diagnoss`.

`cnc_sysinfo` distinguishes the two counts explicitly: `ODBSYS.max_axis` is the *maximum*
(and is a `short`), `ODBSYS.axes` is the *current* count as ASCII. On Series 15 both
`max_axis[0]` and `max_axis[1]` being `'\0'` means **10 axes**, not 0.

### 3.2 FS30i advanced versus traditional mode

`cnc_setlibopt(LIB_MODE, …)` switches the FOCAS2 library between two modes. Default is
**advanced**.

| Item | Advanced | Traditional |
|---|---|---|
| Max controlled axes | 32 | 8 |
| Max controlled spindles | 8 | 4 |
| Read/write of all-axis data | buffer always `MAX_AXIS` | buffer = current axis count (like FS16i) |
| Real parameter/diagnosis | 8 bytes, signed | converted to a 4-byte integer |
| Alarm status | 32 bits | 16 bits |

Traditional mode cannot be used when the machine has more than 8 current axes or more than
4 spindles.

In traditional mode a real value is converted to two-word integer with the minimum setting
unit as the first digit (`1.230` → `data = 1230`, decimals = 3).

Traditional-mode alarm mapping: when an alarm sits in the upper word (bits 16–31) of the
32-bit `cnc_alarm2` status, bit 14 of the 16-bit `cnc_alarm` status is set to signal "others";
passing `14` as the alarm type to `cnc_rdalminfo` retrieves all of them. In advanced mode
bit 14 is reserved.

### 3.3 Program and tool number digit width

Series 15i is always 8-digit for both program numbers and tool numbers. Series 16/18 and
16i/18i can be 4- or 8-digit; the choice is a **library build** switch (`-D ONO8D`), not a
runtime argument. The 8-digit build works against a 4-digit CNC; the reverse answers
`EW_FUNC`.

Series 15i also replaces several 4-digit tool-life calls with 8-digit variants
(`cnc_rdgrpid2`, `cnc_rd1tlifedat2`, `cnc_wr1tlifedat2`, …) and does not support the
4-digit ones.

### 3.4 Per-series structure differences

Several structures have more than one definition and the CNC's series decides which:

| Function | Note |
|---|---|
| `cnc_sysinfo` | Series 15 uses `dummy`, `char max_axis[2]`; all others use `short addinfo`, `short max_axis` |
| `cnc_statinfo` | 15/15i: `dummy[2] aut manual run edit motion mstb emergency write labelskip alarm warning battery`; 16/18/21/16i/18i/21i/0i/30i/PMi-A: `hdck tmmode aut run motion mstb emergency alarm edit` (mode folded into one `aut`, 14 bytes) |
| `cnc_statinfo2` | `ODBST2`: `hdck tmmode aut run motion mstb emergency alarm edit warning o3dchk ext_opt restart` |
| `cnc_rdalminfo` | different structures between 15i and others (15i multi-axis, 24 axes, only) |
| `cnc_rdopmsg` / `cnc_rdopmsg3` | `OPMSG3`: `datano type char_num data[256]` |
| `cnc_rdopnlsgnl` / `cnc_wropnlsgnl` | different between 15i and others |
| `iodbpmc` | `PMCMEMD` changes `datano_s`/`datano_e` from `short` to `unsigned short` on 30i/31i/32i/35i-B and PMi-A |

Alarm status has three distinct bit tables — see §4.2.

### 3.5 Access protection

`PROTECT.HTM` — Ethernet only, 16i/18i/21i, 0i-B/0i-C and Power Mate i. Protected data:

- F-ROM user files: ladder program, C-language executor, macro executor, order-made macro,
  PMC C language, maintenance information, embedded macro
- the whole S-RAM image
- NC programs
- P-code macro variables
- NC parameters
- PMC parameters (R, T, K, C, D)

A read or write of protected data answers `EW_PASSWD (17)`. This is a policy answer, not a
fault.

---

## 4. Per-series enums

The series is identified by `cnc_sysinfo`'s `cnc_type`, **not** by whatever a user typed into
a configuration form.

### 4.1 `cnc_rdalmmsg` / `cnc_rdalminfo` alarm `type` index

`-1` means "all types" on every series. The index means different things per series:

**Series 15i**

| # | Meaning | # | Meaning |
|---:|---|---:|---|
| 0 | Background P/S (BG) | 11 | (not used) |
| 1 | Foreground P/S (PS) | 12 | Servo alarm (SV) |
| 2 | Overheat alarm (OH) | 13 | I/O error (IO) |
| 3 | Sub-CPU error (SB) | 14 | Power off parameter set (PW) |
| 4 | Synchronized error (SN) | 15 | System alarm (SY) |
| 5 | Parameter switch on (SW) | 16 | External alarm message (2) (EX) |
| 6 | Overtravel, external data (OT) | 17 | External alarm message (3) (EX) |
| 7 | PMC error (PC) | 18 | External alarm message (4) (EX) |
| 8 | External alarm message (1) (EX) | 19 | Macro alarm (MC) |
| 9 | (not used) | 20 | Spindle alarm (SP) |
| 10 | Serious P/S (SR) | | |

**Series 16i/18i/21i, 0i-A/B/C, Power Mate i (Ethernet only)**

| # | Meaning | # | Meaning |
|---:|---|---:|---|
| 0 | P/S100 | 8 | APC alarm |
| 1 | P/S000 | 9 | Spindle alarm |
| 2 | P/S101 | 10 | P/S alarm (No. 5000…), Punch press alarm |
| 3 | P/S alarm except above | 11 | Laser alarm |
| 4 | Overtravel alarm | 12 | (not used) |
| 5 | Overheat alarm | 13 | Rigid tap alarm |
| 6 | Servo alarm | 14 | (not used) |
| 7 | System alarm | 15 | External alarm message |

**Series 30i, 0i-D/F, PMi-A**

| # | Meaning | # | Meaning |
|---:|---|---:|---|
| 0 | Parameter switch on (SW) | 11 | Malfunction-prevent function (IE) |
| 1 | Power off parameter set (PW) | 12 | Background P/S (BG) |
| 2 | I/O error (IO) | 13 | Synchronized error (SN) |
| 3 | Foreground P/S (PS) | 14 | (reserved) |
| 4 | Overtravel, external data (OT) | 15 | External alarm message (EX) |
| 5 | Overheat alarm (OH) | 16–18 | (reserved) |
| 6 | Servo alarm (SV) | 19 | PMC error (PC) |
| 7 | Data I/O error (SR) | 20–31 | (not used) |
| 8 | Macro alarm (MC) | | |
| 9 | Spindle alarm (SP) | | |
| 10 | Other alarm (DS) | | |

### 4.2 `cnc_alarm` / `cnc_alarm2` status bits

Both calls put the **same request** on the wire (see `PROJECT_NOTE.md`); only the bit width
differs (16 vs 32).

**Series 15i**

| Bit | Meaning | Bit | Meaning |
|---:|---|---:|---|
| 0 | Background P/S (BG) | 11 | (not used) |
| 1 | Foreground P/S (PS) | 12 | Servo alarm (SV) |
| 2–3 | (not used) | 13 | I/O error (IO) |
| 4 | Synchronized error (SN) | 14 | Power off parameter set (PW) |
| 5 | Parameter switch on (SW) | 15 | System alarm (SY) |
| 6 | Overtravel, external data (OT) | 16 | External alarm message (2) |
| 7 | PMC error (PC) | 17 | External alarm message (3) |
| 8 | External alarm message (1) | 18 | External alarm message (4) |
| 9 | (not used) | 19 | Macro alarm (MC) |
| 10 | Serious P/S (SR) | 20 | Spindle alarm (SP) |
| | | 21–31 | (not used) |

**Series 16i/18i/21i, 0i-A/B/C, Power Mate i (Ethernet only)**

| Bit | Meaning | Bit | Meaning |
|---:|---|---:|---|
| 0 | P/S100 | 8 | APC alarm |
| 1 | P/S000 | 9 | Spindle alarm |
| 2 | P/S101 | 10 | P/S alarm (No. 5000…), Punch press alarm |
| 3 | P/S alarm except above | 11 | Laser alarm |
| 4 | Overtravel alarm | 12 | (not used) |
| 5 | Overheat alarm | 13 | Rigid tap alarm |
| 6 | Servo alarm | 14 | (not used) |
| 7 | System alarm | 15 | External alarm message |
| | | 16–31 | (not used) |

**Series 30i, 0i-D/F, PMi-A**

| Bit | Meaning | Bit | Meaning |
|---:|---|---:|---|
| 0 | Parameter switch on (SW) | 11 | Malfunction-prevent function (IE) |
| 1 | Power off parameter set (PW) | 12 | Background P/S (BG) |
| 2 | I/O error (IO) | 13 | Synchronized error (SN) |
| 3 | Foreground P/S (PS) | 14 | (reserved) |
| 4 | Overtravel, external data (OT) | 15 | External alarm message (EX) |
| 5 | Overheat alarm (OH) | 16–18 | (reserved) |
| 6 | Servo alarm (SV) | 19 | PMC error (PC) |
| 7 | Data I/O error (SR) | 20–31 | (not used) |
| 8 | Macro alarm (MC) | | |
| 9 | Spindle alarm (SP) | | |
| 10 | Other alarm (DS) | | |

A word carrying only an alarm in bits 16–31 reads as *nothing* through the 16-bit
`cnc_alarm` (except in traditional mode, where bit 14 flags "others" — §3.2). That is the
reason the 30i family needs the 32-bit call.

### 4.3 `cnc_statinfo` mode and run codes

**`aut`** — automatic/manual selection.

15/15i: `0` none, `1` MDI, `2` TAPE (15) / DNC (15i), `3` MEMory, `4` EDIT, `5` TeacH IN.

16/18/21/16i/18i/21i/0i/30i/PMi-A: `0` MDI, `1` MEMory, `2` none, `3` EDIT, `4` HaNDle,
`5` JOG, `6` Teach in JOG, `7` Teach in HaNDle, `8` INC·feed, `9` REFerence, `10` ReMoTe,
`11` TEST.

**`run`** — automatic-operation status.

15/15i: `0` STOP, `1` HOLD, `2` STaRT, `3` MSTR, `4` ReSTaRt (not blinking), `5` PRSR,
`6` NSRC, `7` ReSTaRt (blinking), `8` ReSET.

16/18/21/16i/18i/21i/0i/30i/PMi-A: `0` **reset**, `1` STOP, `2` HOLD, `3` STaRT, `4` MSTR.

`cnc_statinfo2` uses the same numbering as the 16i family for `run` and adds
`hdck` (0 invalid, 1 manual handle re-trace, 2 backward-movement prohibition, 3
direction-change prohibition), `tmmode` (0 T, 1 M), and extended `alarm` codes
(0 others, 1 alarm, 2 battery low, 3 fan, 4 PS warning, 5 FSsB warning, 6 leakage warning,
7 encoder warning, 8 PMC alarm).

**Other `ODBST` members** (16i family): `motion` 0 none / 1 MoTioN / 2 DWeLl;
`mstb` 0 others / 1 FIN; `emergency` 0 no / 1 EMerGency; `edit` a program-editing state
(0 not editing, 1 EDIT, 2 SeaRCH, 3 VeRiFY, 4 CONDense, 5 READ, 6 PuNCH). `cnc_statinfo2`'s
`edit` is a much longer code list including output/input/compare/restart/HPCC states.

---

## 5. Return status

Every function returns `short`. `EW_OK (0)` is success; anything else is a status code.
The complete set from `ERRCODE.HTM` and `Fwlib64.h`:

| Code | Name | Meaning |
|---:|---|---|
| -17 | `EW_PROTOCOL` | protocol error (Ethernet only) |
| -16 | `EW_SOCKET` | socket error (Ethernet only) |
| -15 | `EW_NODLL` | no DLL exists for this CNC series |
| -14 | `EW_INIERR` | API library initialisation file error |
| -13 | `EW_ITLOW` | intelligent terminal low-temperature alarm |
| -12 | `EW_ITHIGHT` | intelligent terminal high-temperature alarm |
| -11 | `EW_BUS` | bus error (HSSB only) |
| -10 | `EW_SYSTEM2` | system error (2) |
| -9 | `EW_HSSB` | HSSB communication error (HSSB only) |
| -8 | `EW_HANDLE` | handle number error |
| -7 | `EW_VERSION` | CNC/PMC and library version mismatch |
| -6 | `EW_UNEXP` | abnormal library state |
| -5 | `EW_SYSTEM` | system error (HSSB only) |
| -4 | `EW_PARITY` | shared RAM parity error (HSSB only) |
| -3 | `EW_MMCSYS` | FANUC drivers not installed (HSSB only) |
| -2 | `EW_RESET` | RESET or STOP was pressed |
| -1 | `EW_BUSY` | busy |
| 0 | `EW_OK` | normal termination |
| 1 | `EW_FUNC` | function not executed or not available |
| 2 | `EW_LENGTH` | data block length / data-count error |
| 3 | `EW_NUMBER` | data number error |
| 4 | `EW_ATTRIB` | data attribute error |
| 5 | `EW_DATA` | data error |
| 6 | `EW_NOOPT` | no option |
| 7 | `EW_PROT` | write protected |
| 8 | `EW_OVRFLOW` | memory overflow |
| 9 | `EW_PARAM` | CNC parameter error |
| 10 | `EW_BUFFER` | buffer empty / full |
| 11 | `EW_PATH` | path number error |
| 12 | `EW_MODE` | CNC mode error |
| 13 | `EW_REJECT` | CNC execution rejection |
| 14 | `EW_DTSRVR` | data server error |
| 15 | `EW_ALARM` | an alarm is active |
| 16 | `EW_STOP` | CNC is stopped or in emergency |
| 17 | `EW_PASSWD` | data protected by the CNC data-protection function |
| 18 | `EW_PMC` | error generated by PMC |
| 19 | `EW_PMCHANDLE` | PMC handle error |
| 20 | `EW_RD_OVWSTP` | overwrite stop in program read |
| 21 | `EW_RD_RSTFIN` | reset interrupt in program read |

### 5.1 The PMC codes reuse the same numbers

The PMC Data Window has its own table, and three numbers mean something different there:

| Code | CNC meaning | PMC meaning |
|---:|---|---|
| 1 | `EW_FUNC` | `EW_NOPMC` — the PMC does not exist |
| 3 | `EW_NUMBER` | `EW_RANGE` — address range error |
| 4 | `EW_ATTRIB` | `EW_TYPE` — address type / data type error |

`EW_OK (0)`, `EW_LENGTH (2)`, `EW_DATA (5)`, `EW_NOOPT (6)`, `EW_BUFFER (10)`, `EW_PASSWD
(17)` and the negative transport codes keep their meaning.

`EW_DATA (5)` additionally means "the specified program cannot be found" for delete,
search and upload-start.

### 5.2 Detail error codes

`cnc_getdtailerr` (CNC) and `pmc_getdtailerr` (PMC) fill

```c
typedef struct odberr { short err_no; short err_dtno; } ODBERR;
```

after a call, and are the way to resolve `EW_SOCKET` and `EW_PROTOCOL`:

**Socket (`err_no`)**: 1 socket-API error (the Windows `WSAGetLastError` value is in
`err_dtno`), 2 connect, 3 send, 4 recv, 5 select, 6 setsockopt, 7 gethostbyname, 8 send
timeout, 9 recv timeout, 10 Winsock error in another process, 11 EOF detected.

**Where (`err_dtno`)** for send timeout: 1 at sending the request, 2 at sending download
data. For recv timeout: 1 at receiving the request header, 2 at receiving request data,
3 at cancelling upload data, 4 at receiving upload data, 5 at starting or finishing the
communication. For EOF: 1 at the send API, 2 at the recv API.

**Protocol (`err_no`)**: 1 send data larger than the maximum transfer unit, 2 illegal
send size, 3 zero packets received, 4 bad packet-header marker, 5 bad packet-type flag,
6 bad direction flag, 7 illegal received data size, 8 communication error in the Ethernet
board (board error code in `err_dtno`).

---

## 6. Structures and wire behaviour

### 6.1 Where structures are defined

`Fwlib64.h` (or `Fwlib32.h`) declares the C structures, the `EW_*` enums and `MAX_AXIS`.
The per-function pages in `Document/SpecE/<Chapter>/` repeat each structure inline and
document every member's value enum. Both are the authority for **field meaning**; neither
is the authority for **wire layout**.

### 6.2 The wire is not the C struct

This is a property of the protocol, not of any one function. On the wire the FOCAS layer
commonly:

- **widens `short` fields to 4-byte longs**,
- **drops "not used"/`dummy` fields entirely**,
- **omits a structure's leading header** when the request already carried it,
- and **pads** some char arrays wider than their declaration.

Concrete examples documented in the SDK itself and measured in `PROJECT_NOTE.md`:

| Structure | Header says | Wire |
|---|---|---|
| `ODBALMMSG` | `long; short; short; short; short; char[32]` = 44 | four `i32` header, then text (`16 + textlen`) |
| `IODBTD` (`cnc_rd2tlifedata`) | 2 shorts + 4 longs = 20 | six longs = 24 |
| `ODBPMCTITLE` | 10 char arrays | 256 bytes, not 380 |
| `ODBUSEGR` | `datano, type, next, use, slct` | three longs — the first two dropped |
| `ODBNC` (`cnc_rdproginfo`) | 2 shorts + 2 longs | four longs |
| `IODBTGI4` | `short grp_no` + 6 longs | 7 longs, `grp_no` widened |

The only reliable method is to compare with captured traffic — preferably a **byte-pattern
stub** where the controller answers wire byte *i* with `i & 0xff` and the real DLL decodes
it, so every field's width and offset is read off directly. One real sample is never
enough; a shifted decode still looks plausible.

### 6.3 String fields carry no terminator

`cnc_sysinfo`, `cnc_rdprogdir` and several others explicitly state that a `'\0'` is **not**
appended. Fixed-width fields must be trimmed by their declared length.

### 6.4 Character encoding of message text

`cnc_rdalmmsg`'s `alm_msg` is ASCII for English, Shift-JIS for Japanese, and — on
30i/0i-D/F/PMi-A only — GB2312, Code Page 949 (Korean), Code Page 1251 (Cyrillic) or
Code Page 1254 (Turkish) depending on the CNC language setting. On older CNCs only English
and Japanese can be acquired correctly, and Korean cannot be acquired over FOCAS2/Ethernet
except on 30i-B, 0i-D/F and PMi-A.

---

## 7. Function families

`All/flist_All.xml` lists **728 functions** in 19 chapters:

| Chapter | Functions |
|---|---:|
| library handle, node | 10 |
| controlled axis / spindle | 40 |
| CNC program | 105 |
| CNC file data | 87 |
| tool life management | 42 |
| tool management data | 23 |
| tool geometry size | 2 |
| history data | 25 |
| servo / spindle | 31 |
| waveform diagnosis | 8 |
| PUNCH PRESS | 17 |
| LASER | 44 |
| WIRE CUT | 3 |
| Data Server / DNC1 / DNC2 / OSI-Ethernet | 117 |
| servo learning data | 7 |
| unsolicited messaging | 8 |
| PMC | 31 |
| PROFIBUS-DP | 40 |
| others (status, alarms, operator messages, diagnostics) | 88 |

### 7.1 Handle and session functions

| Function | Purpose |
|---|---|
| `cnc_allclibhndl` / `cnc_allclibhndl2` | HSSB handle allocation |
| `cnc_allclibhndl3` | Ethernet handle allocation |
| `cnc_freelibhndl` | release |
| `cnc_settimeout` | change the timeout (seconds, 0 = infinite) |
| `cnc_getdtailerr` / `pmc_getdtailerr` | detail error after a failed call |
| `cnc_setlibopt` / `cnc_getlibopt` | `LIB_MODE(0)` advanced/traditional; `MOVE_RDPRGPTR(1)` whether `cnc_rdpdf_line` moves the execution pointer |
| `cnc_rdnodenum` / `cnc_rdnodeinfo` / `cnc_setdefnode` | multi-node selection |

### 7.2 Identity, status and alarms

| Function | Structure | Notes |
|---|---|---|
| `cnc_sysinfo` | `ODBSYS` | series, version, M/T, max and current axis count; no NUL terminators |
| `cnc_statinfo` | `ODBST` | per-series structure (§3.4) |
| `cnc_statinfo2` | `ODBST2` | 0i-D/F and 30i-A/B only |
| `cnc_rdcncid` | `unsigned long[4]` | CNC ID, 16 bytes |
| `cnc_rdaxisname` / `cnc_rdspdlname` | `ODBAXISNAME` / `ODBSPDLNAME` | axis and spindle names |
| `cnc_gettimer` | `IODBTIMER` | one call per `type` (0 date, 1 time) |
| `cnc_alarm` / `cnc_alarm2` | `ODBALM` | same request, 16 vs 32 bits |
| `cnc_rdalmmsg` / `cnc_rdalmmsg2` | `ODBALMMSG` / `ODBALMMSG2` | 32-char and 64-char text |
| `cnc_rdalminfo` | `ALMINFO` | includes the axis name |
| `cnc_rdalmhistry` / `cnc_rdalmhisno` | `ODBAHIS` | alarm history |
| `cnc_rdophistry` / `cnc_rdophisno` | `ODBHIS` | operation history |
| `cnc_stopophis` | — | **stops** history sampling; see `NOTE.md` §4 |

`cnc_rdalmmsg` is capped at 32 characters and has no text-length argument in its C
signature; `cnc_rdalmmsg2` is the 64-character variant for 30i/0i-D/F/PMi-A.

`alarm`'s bit meanings differ three ways (§4.2). `cnc_rdalmmsg`'s `type` index differs three
ways (§4.1).

### 7.3 Programs

| Function | Notes |
|---|---|
| `cnc_rdprogdir` | `type` 0 bare `Oxxxx` list, 1 `%LF O(nnnn)(COMMENT) … %`, 2 adds character counts. Comment body ≤48 chars (50 with parentheses); only the first 48 stored; no comment is `()`. Empty range answers only `%`. Uses `ONO8D` for 8-digit numbers |
| `cnc_rdprogdir2` / `cnc_rdprogdir3` | later forms; `3` is the one with paging over a long range |
| `cnc_rdproginfo` | `type` 0 binary (`length` 12), 1 ASCII (`length` 31) |
| `cnc_rdseqnum` | `ODBSEQ` — sequence number of the executing block |
| `cnc_rdblkcount` | block counter; needs the **program-restarting** option |
| `cnc_rdexecprog` | executing program text; **moves the pointer** under single-block (see `NOTE.md` §3) |
| `cnc_rdopmsg` / `cnc_rdopmsg3` | operator messages |
| `cnc_dwnstart3` / `cnc_download3` / `cnc_dwnend3` | download over Ethernet |
| `cnc_upstart3` / `cnc_upload3` / `cnc_upend3` | upload over Ethernet |

### 7.4 Offsets, parameters, macros

| Function | Structure | Notes |
|---|---|---|
| `cnc_rdtofs` / `cnc_rdtofsr` / `cnc_wrtofs` / `cnc_wrtofsr` | `ODBTOFS` / `IODBTO` | single and range form; the `type` enum differs per series and between the two forms |
| `cnc_rdtofsinfo` | `ODBTLINF` | offset memory type and count |
| `cnc_rdzofs` / `cnc_rdzofsr` / `cnc_wrzofs` | `IODBZOFS` | work zero offsets; numbered `0..use_no-1` |
| `cnc_rdzofsinfo` | `short *` | number of work zero offsets |
| `cnc_rdparam` / `cnc_rdparam3` / `cnc_rdparar` / `cnc_wrparam` | `IODBPSD` | parameter; type enum per series |
| `cnc_rdparainfo` / `cnc_rdpainfo` | `ODBPARAIF` / `ODBPAINFO` | parameter type information |
| `cnc_rdmacro` / `cnc_rdmacror` | `ODBM` | custom macro; vacant = `mcr_val 0, dec_val -1` |
| `cnc_rdset` / `cnc_rdsetr` / `cnc_wrset` | `IODBPSD` | settings |
| `cnc_diagnoss` / `cnc_diagnosr` | `ODBDGN` | diagnosis |

`cnc_rdtofs`'s **unit is not fixed**: it comes from parameters — `6007#0`/`6004#0`/`6002#0-1`
on Series 15/15i, `1004#0-1` on 16/18/21/16i/18i/21i/0i-A/B/C, `5042#0-3` on 0i-D/F, PMi-A
and 30i. The raw integer therefore means different millimetres on different machines.
`cnc_rdzofs`' decimals come from `cnc_getfigure`; the unit from `1004`/`1013`/`1009`/`1012`
per series.

`cnc_rdmacro`'s two data formats:

- **decimal form** `M × 10^-E`: `mcr_val` = M (4-byte signed, ±999999999), `dec_val` = E
  (2-byte signed, −128..127). `mcr_val` always carries nine digits, so 12.345 reads
  `mcr_val = 123450000`, `dec_val = 7`.
- **binary form** `M × 2^-E`: `mcr_val` = M (unlimited), `dec_val` = E (−128..127).

Undefined ("vacant") is `mcr_val = 0`, `dec_val = -1` in both forms.

### 7.5 Load meters, servo and spindle

| Function | Structure | Notes |
|---|---|---|
| `cnc_rdsvmeter` | `ODBSVLOAD[*]` → `LOADELM` | servo load meter, signed, `dec` applies |
| `cnc_rdspmeter` | `ODBSPLOAD[*]` → 2 × `LOADELM` | `type` 0 load %, 1 motor speed rpm, −1 both |
| `cnc_rdaxisdata` | `ODBAXDT` | `cls` 1 position, 2 servo, 3 spindle, 4 selected spindle, 5 speed; up to **4** data kinds per call (`EW_ATTRIB` beyond) |
| `cnc_actf` / `cnc_acts` | `ODBACT` | actual feed / spindle speed, 8-byte value record |
| `cnc_rdspmaxrpm` / `cnc_rdspload` / `cnc_rdspgear` | `ODBSPLOAD` | spindle max rpm, load, gear — reached through `cnc_rdspmeter`'s opcode |

`LOADELM`: `data(long) dec(short) unit(short) name(char) suff1 suff2 reserve`. `name` is
`'S'` for spindles; `suff1` is the spindle number (Series 15i uses parameters 5845/5846);
`suff2` is `'1'` main / `'2'` sub only when spindle switching exists, otherwise `'\0'`.
Series 15 stores `suff2` but it is invalid for the name. The unit is `0` = % and `1` = rpm
on `cnc_rdspmeter`; `cnc_rdsvmeter` reports `0` always.

Values are **signed** — a regenerating axis reads negative. Loads are not clamped to 100 %.

### 7.6 Tool life and tool management

| Function | Structure | Notes |
|---|---|---|
| `cnc_rdtlinfo` | `ODBTLINFO` | `max_group, max_tool, max_minute, max_cycle` |
| `cnc_rdngrp` | `ODBTLIFE2` | group count |
| `cnc_rdusegrpid` | `ODBUSEGR` | `next, use, slct` |
| `cnc_rdgrpinfo4` | `IODBTGI4` | per-group life; `direction` 0 ascending / 1 descending |
| `cnc_rd2tlifedata` | `IODBTD` | group + use-order → tool number, H, D, tool information |
| `cnc_rdpm_item` | `IODBPMAINTE` | maintenance items, 1..10; total/remain in **hours** on 16i/18i/21i, **minutes** on 30i/0i-D/F/PMi-A |
| `cnc_rdgrpid` / `cnc_rdgrpid2` / `cnc_rd1tlifedata` / `cnc_wr1tlifedata` | — | 4-digit forms, replaced by 8-digit variants on 15i |

Tool-life management is a **separate CNC option**. Without it every one of these answers
`EW_NOOPT (6)`. `cnc_rdgrpinfo4` answers `EW_NUMBER (3)` for a group number outside the
range, and `EW_LENGTH (2)` when `num_to_read` ≤ 0.

### 7.7 PMC

| Function | Structure | Notes |
|---|---|---|
| `pmc_rdpmcrng` | `IODBPMC` | `adr_type` selects the address area, `data_type` the width |
| `pmc_wrpmcrng` | `IODBPMC` | write |
| `pmc_rdpmctitle` | `ODBPMCTITLE` | builder, machine, NC/PMC type, program no./edition, drawing, dates, designer |
| `pmc_rdalmmsg` | `ODBPMCALM` | PMC alarm messages, 128-char strings |
| `pmc_rdpmcinfo` | — | PMC information |

`adr_type`: 0 G, 1 F, 2 Y, 3 X, 4 A (message), 5 R, 6 T, 7 K, 8 C, 9 D, 10 M, 11 N,
12 E (extended relay), 13 Z (system relay — 30i multi-PMC only).

`data_type`: `0` byte, `1` word, `2` long (`FwSymbol.h`: `PMC_BYTE` / `PMC_WORD` /
`PMC_LONG`).

`length` formula — `N` = number of elements:

```
data_type 0 (byte):  length = 8 + N
data_type 1 (word):  length = 8 + N × 2
data_type 2 (long):  length = 8 + N × 4
```

Referenceable address ranges are per PMC model (NA/NB/NB2, SA1/SB3..SB7, 30i PMC /
PMC-L / DSC PMC / PMC Memory-A/B/C). The full tables are in
`Document/SpecE/Pmc/pmc_rdpmcrng.xml`.

`pmc_rdalmmsg`'s `exist` out-parameter: `-1` no alarm, `0` all requested alarms read,
`1` more remain — call again with `s_number = s_number + read_num`.

`pmc_rdpmctitle` answers `EW_REJECT` while the PMC is editing the title; retry.
PMC alarm text comes from `fwpmcalm.ini` except on 30i/0i-D/F/PMi-A, which carry their own.

### 7.8 Software version and programme directory details

| Function | Notes |
|---|---|
| `cnc_rdsyssoft` / `cnc_rdsyssoft2` / `cnc_rdsyssoft3` | system software series/version per `soft_id`. `cnc_rdsyssoft3` takes `(s_id, read_num, …)`, valid `read_num` 1..40, paginate with `s_id = last+1`; `all_num` is the **count of entries**, not the highest id |

`cnc_rdsyssoft3`'s `soft_id` space (30i/31i/32i-A, 0i-D) includes `0101H` CNC basic software,
`0102H`–`0105H` option software, `0111H`–`0122H` language display ROMs, `0151H` BOOT,
`0201H`–`0204H` PMC system software, `0211H`+ PMC ladder. The page lists the full set.

---

## 8. Options, parameters and modes

Every function page ends with four sections beyond its arguments, plus the support matrix.
Read all of them before adding a call:

- **Return** — the codes this function can actually produce.
- **CNC option** — the licence required.
- **CNC parameter** — parameters that must be set for it to work.
- **CNC mode** — CNC states in which it is legal.
- **Available CNC** — the per-series `O`/`E`/`H`/`X` table.

### 8.1 The standard option boilerplate

Nearly every read carries this text:

> The extended driver/library function is necessary. The Ethernet function and the extended
> driver/library function are necessary. However, in case of Series 16i/18i/21i-B,
> 0i-B/C/D/F, Series 30i and PMi-A, the required CNC option is as follows: when Embedded
> Ethernet is used, above two optional functions are not required; when Ethernet board is
> used, only Ethernet function is required.

Read as: the "extended driver/library" licence is what most reads need, and on newer
series with Embedded Ethernet it collapses to just the Ethernet function.

### 8.2 The availability matrix

Each function page ends with a per-series table keyed by `m` (machining), `t` (turning),
`lc` (loader), `p`, `l`, `w`, `pw`.

| Cell | Meaning |
|---|---|
| `O` | both Ethernet and HSSB |
| `E` | Ethernet only |
| `H` | HSSB only |
| `X` | cannot be used |
| `-` | none |

`All/flist_All.xml` carries the same matrix in `<h*>` / `<e*>` elements for all 728
functions — the cheapest way to check a candidate call before writing a decoder.

### 8.3 Parameter- and mode-gated calls

Notable gates:

| Call / family | Gate |
|---|---|
| `cnc_rdseqnum` | Series 15 (HSSB) needs `7613#0=1`; 30i/31i/32i, 0i-D/F, PMi-A behaviour depends on `9000#0` |
| `cnc_actf` and neighbours | Series 15 needs `7613#0=1` and `7613#1=1`. `#0=1,#1=0,#2=1` answers **no error with invalid data** |
| `cnc_rdblkcount` | program-restarting option |
| `cnc_rdzofsinfo` | work-zero-offset option (`EW_NOOPT` on 16/18/21, 16i/18i/21i, 0i, 30i) |
| `tools life family` | tool-life management option |
| `cnc_rdmacro` | custom macro option |
| `cnc_rdexecprog` | 0i-D needs `13104#2=1` for the analysed string |
| `statinfo2` | 0i-D/F, 30i-A/B only; `EW_FUNC` elsewhere |

### 8.4 Folder and file names (FS30i, 0i-D/F, PMi-A)

Programs live in **non-volatile memory**. A folder is written with a **trailing slash**;
without one the string is treated as a file:

```
//Drive Name/Folder 1/…/Folder n/File Name
//CNC_MEM/USER/PATH1/          → folder USER/PATH1 in CNC memory
//DATA_SV/NCDATA/MACHINE1/PART1.PRG → file in the data server
```

Drive names come from `cnc_rdpdf_drive`. Repeated registration/deletion of programs is
expensive; `cnc_saveprog_start` / `cnc_saveprog_end` suppress the save during bulk work.
This does not apply to 0i-D, where CNC memory has no folder concept.

---

## 9. Unsolicited messaging

`Unsolic.htm` — the CNC pushes a message to the PC on instruction of the ladder program or
NC program, so no polling is needed. Arbitrary PMC data, or macro variables / NC program
(30i/31i/32i/35i, 0i-D/F, PMi-A only), can be transmitted.

Supported transport: Fast Ethernet and Embedded Ethernet, on 16i/18i/21i, 0i-B/C/D/F,
Power Mate i and 30i/31i/32i/35i, PMi-A. Not on the Ethernet board.

Requirements: CNC control software at or above a per-series build number, the Fast
Ethernet firmware, the net-control application software, and on the PC `UMsgServ.exe` plus
`Fwlib32.dll`/`Fwlibe1.dll`. Default server port **8196**; the CNC needs the PC's IP, the
same TCP+UDP port, a control parameter (PMC address or macro number) and a transmission
parameter. `cnc_wrunsolicprm` / `cnc_wrunsolicprm2` write it; the setting is stored in CNC
S-RAM. Control signals: `REQ` raised by the ladder to request transmission, `COM` raised by
the communication board when it starts.

The message is delivered as a **Windows window message** internally, so the spec states
that a Visual C++ application is required.

---

## 10. Logging

`LOG.HTM` — the library writes its own communication log; it is the first thing to read
when `EW_PROTOCOL` or `EW_SOCKET` keeps appearing.

| DLL | Log file |
|---|---|
| Ethernet (`Fwlibe1.dll`) | `Fwlibeth.log` |
| `Fwlib15i.dll` | `FS150i.log` |
| `Fwlib160.dll` | `Fwlib160.log` |
| `Fwlib0i.dll` | `Fwlib0i.log` |
| `Fwlib0iB.dll` | `Fwlib0iB.log` |
| `FwlibPMi.dll` | `FwlibPMi.log` |

Log files live in the `Fwlib` folder of the Windows directory (or `\FANUC\Fwlib` under
Vista+). Ethernet log levels: `0` off, `1` (default) TCP/IP init and all errors, `2` all
TCP/IP events, `3` all communication data. HSSB levels: `0` off, `1` non-normal returns,
`3` level 1 plus function input. Set with `LOGLEVEL.EXE`; a change applies to all logs and
needs the application restarted. `FWLOG.EXE` displays them.

---

## 11. Quick reference

```
Port (Ethernet, SDK examples)         8193
Timeout unit                          seconds; 0 = wait forever (avoid)
Handle                                 per-thread; one TCP connection per process per CNC
Concurrent sessions                    5 embedded / 10 Ethernet board / 20 Fast Ethernet
Structure alignment                   #pragma pack(4)
MAX_AXIS                              8 default; 32 (FS30D/FS0IDD); 24/15/10 (FS15); 4 (FS0i-A); 6 (PM)
ALL_AXES                              -1
Program number for the all-program directory read   datano_s=1, datano_e=9999
Program number width                  4 or 8 digits, chosen at build time (ONO8D)
Alarm type "all"                      -1
PMC alarm "no alarm" / "all read" / "more"   exist = -1 / 0 / 1
cnc_rdaxisdata max data kinds per call  4
cnc_rdsyssoft3 read_num               1..40, paginate with s_id = last + 1
Unsolicited messaging port            8196 (TCP and UDP)
```

Status codes that are not "success" but are also not faults: `EW_NOOPT (6)` (this option
is not fitted), `EW_PASSWD (17)` (this data is protected), `EW_BUSY (-1)` / `EW_BUFFER (10)`
(the CNC has not finished — retry).
