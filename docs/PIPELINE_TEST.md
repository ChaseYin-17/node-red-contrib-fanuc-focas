# SPEC → `focas.js` → `fanuc-focas.js` 全流程记录

一次实机运行的全链路记录：从 FANUC SDK 规格页（SPEC）出发，经 `focas.js` 的线协议
解码，到 `fanuc-focas.js` 的节点载荷。目标不是再验一遍解码器（那由
`tools/verify-focas-api.js` 做），而是说明**上层怎么把原始读数变成载荷**：
每一次调用被哪个字段用到、失败怎么降级、`errors` 怎么长出来。

| 项目 | 值 |
|---|---|
| 机器 | `10.192.233.196:8193` |
| 机型 | 31i（`cnc_type="31"`, `series="G40A"`, `version="50.0"`, `mt_type="M"`） |
| 轴 | 实控 **5** 轴，`maxaxis=32`（位置块按 32 分配，槽 5..31 是未定义残留） |
| 日期 | 2026-12-04 |
| 工具 | `node tools/verify-pipeline.js 10.192.233.196 8193` |
| 结果 | **全部断言通过，0 告警**（耗时为优化前的快照，后来的优化见 PROJECT_NOTE 的 *All Data timing* 一节） |
| 运行约束 | 每个功能一次 `collect()`（一条 TCP 连接、一轮读）；功能间 200 ms；不重试；**全部只读** |

安全前提：脚本只调用读函数（`cnc_sysinfo`、`statinfo`、`rdprgnum`、`rdprogdir`、
`rdparam3`、`rdactf`、`rdacts`、`rdalmmsg`、`alarm`、`pmc_rdalmmsg`、`rddynamic2`、
`rdmacro`、`rdaxisnum`/`rdaxisname`/`rdspdlname`、`rdsvmeter`、`rdspmeter`、`rdtofsinfo`、
`rdtofs`/`rdtofsr`、`rdtlinfo`、`rdngrp`、`rdusegrpid`、`rdgrpinfo4`、`rd2tlifedata`、
`rdcncid`、`rdzofsinfo`/`rdzofs`、`rdseqnum`、`rdcommand`、`rdproginfo`、`rdpm_item`、
`rdblkcount`、`gettimer`、`statinfo2`、`pmc_rdpmcrng`、`rdsyssoft3`、`rdpmctitle`）。
没有一个写、复位、清空、释放或模式切换。

---

## 0. 三层的分工

```
Document/SpecE/*.xml          C 结构、枚举、参数语义、EW_* 状态表
        │
        │  ← 这一步**不可推导**：线上不是 C 结构
        │     （short 放宽成 long、dummy 丢掉、参数顺序不同、记录宽度不同）
        ▼
抓包 + 字节桩   tools/probe-dll-*.py、tools/probe-layout-stub.py
        │
        ▼
focas.js                      一个 opcode + c1/c2 + 参数顺序 → 一个解码后的值
        │
        │  节点层只做「组合 + 降级 + 贴标签」，不碰字节
        ▼
fanuc-focas.js                一个功能 → 一个载荷字段（null 或值），失败进 errors
```

**SPEC 只回答“这个数是什么意思”，从不回答“它在线上的哪个偏移”。** 后者的唯一来源
是厂商 DLL 的流量与字节桩。因此本文档的每一行都是「SPEC 说了什么 → 抓包钉了什么 →
节点吐出了什么」。

---

## 1. 连接即握手（`collect()` 里的第一步）

```
collect(ip, port, series, fn, ...)
  └─ await focas.connect()
       ├─ encap(0x0101, FRAME_DST)          开帧
       ├─ decap → ftype 必须是 0x0102       0x0103 = 所有会话槽占满（不是网络故障）
       └─ _getsysinfo()  cnc_sysinfo (0x18)
```

`cnc_sysinfo` 回 **18 字节**，解出 7 个字段。这次实测：

```json
{"cnc_type":"31","mt_type":"M","series":"G40A","version":"50.0",
 "axes":5,"max_axes":32,"timestamp":"2026-12-04T03:02:31.581Z"}
```

节点层的处理（`fnSystemInfo`）：

| SPEC | 线上 | 载荷 |
|---|---|---|
| `max_axis` = 最大控制轴数 | i16 @ +2 | `max_axes: 32` |
| `cnc_type` | 2 字节 ASCII @ +4 | `cnc_type: "31"` |
| `mt_type` | 2 字节 ASCII @ +6（含前导空格） | `mt_type: "M"`（已 trim） |
| `series` / `version` | 4 字节 ASCII @ +8 / +12 | `"G40A"` / `"50.0"` |
| `axes` = 实际轴数 | 2 字节 ASCII @ +16 | `axes: 5`（转成数字） |

**`axes` 与 `max_axes` 不是一回事**：前者是实控轴数，后者是块分配上限。这个区别是
后面位置数组长度的唯一依据。

---

## 2. All Data：一轮 66 次调用

这是节点的主路径（`fn=all`）。在这台机上：

```
66 次 FOCAS 调用，1566 ms，0 条告警，24 个载荷键
（优化前是 79 次 / 2005 ms；`cnc_rdparam3` 合并成区间读、轴数按连接缓存、
`geometry_z` 复用偏置表之后降到这个数）
```

每个字段通过 `read(key, fn)` 独立读取 —— 一个失败只让**那个字段**变成 `null`，原因
同时进 Node-RED 日志和载荷的 `errors`。这个设计在本次运行里表现为：`errors` 是空对象，
没有任何告警。

### 2.1 每次调用落在哪个字段

| SPEC 函数 | opcode | 次数 | `focas.js` 返回的形态 | 节点字段 |
|---|---|---|---|---|
| `cnc_statinfo` | `0x19` | 1 | `{aut,run,motion,mstb,emegency,alarm,edit}` | `machine_state` |
| `cnc_rdparam3` | `0x8d` | **3**（区间读） | `{6750…6758:{type,data[]},…}` | `timers`, `part_count` |
| `cnc_rdprgnum` | `0x1c` | 1 | `{run,main}` | `active_program` |
| `cnc_rdprogdir` | `0x06` | 1 | `{"904":{comment},…}` | `active_program` 的注释 |
| `cnc_rdalmmsg` | `0x23` | 1 | `[]` | `active_alarms` |
| `cnc_alarm2` | `0x1a` | 1 | `{status,bits}` | `alarm_status` |
| `pmc_rdalmmsg` | `0x8010` | 1 | `{alarms,read_num,exist,more}` | `pmc_alarms` |
| `cnc_rdactfeed` | `0x24` | 1 | `number 381` | `actual_feedrate_mm_min` |
| `cnc_rdactspdspeed` | `0x25` | 1 | `number 1800` | `actual_spindle_rpm` |
| `cnc_rdaxisnum` | `0xa4` | 7 | `number 5` | 各数组的边界 |
| `cnc_rddynamic2` | `0x26` | 4 | `{ABS:[5]}` | `axes_data` |
| `cnc_rdsvmeter` | `0x56` | 2 | `[5]`（% 与 A 各一次） | `servo_load_percents`, `servo_current_amps` |
| `cnc_rdaxisname` | `0x89` | 1 | `[5]`（按连接缓存） | `servo_axes` |
| `cnc_rdspmeter` | `0x40` | 1 | `[1]` | `spindle_load_percents` |
| `cnc_rdspdlname` | `0x8a` | 1 | `[1]` | `spindle_names` |
| `cnc_rdtlinfo` | `0x1c4` | 1 | `{max_group,max_tool,max_minute,max_cycle}` | `tool_life` |
| `cnc_rdngrp` | `0x4a` | 1 | `number 19` | `tool_life.group_count` |
| `cnc_rdusegrpid` | `0x48` | 1 | `{next,use,slct}` | `using_group` 等 |
| `cnc_rdgrpinfo4` | `0x1c1` | 1 | `[19]`（一页） | `tool_life.groups` |
| `cnc_rdtofsinfo` | `0x0a` | 2 | `{ofs_type,memory,use_no}` | `tool_offsets`, `tool_life` 的 Z |
| `cnc_rdtofsr` | `0x08` | 8 | `[99]`（4 种类型 × 2 处） | `tool_offsets.offsets` |
| `cnc_rd2tlifedata` | `0x004d` | 19 | `{grp_no,use_no,tool_num,h_code,…}` | `tool_life.groups[].geometry_z` |
| `cnc_rdcncid` | `0x0e8` | 1 | `{hex,values}` | `machine_id` |
| `cnc_rdseqnum` | `0x1d` | 1 | `number 20` | `sequence_number` |
| `cnc_rdcommand` | `0x97` | 1 | `[14]` | `modal_commands` |
| `cnc_rdproginfo` | `0x07` | 1 | `{registered,available,used_mem,unused_mem}` | `program_memory` |
| `cnc_rdpm_item` | `0xbe` | 1 | `[10]` | `maintenance` |
| `cnc_rdblkcount` | `0x35` | 1 | `number 1486` | `block_count` |
| `cnc_gettimer` | `0x45` | 1 | `{year,month,day,hour,minute,second}` | `calendar` |
| `cnc_statinfo2` | `0x0e2`+`0x0e1` | 1 | `{hdck,tmmode,aut,run,…}` | `machine_state_ext` |
| `cnc_rdsyssoft3` | `0x01b8` | 1 | `[20]` | `system_software` |
| `pmc_rdpmctitle` | `0x800b` | 1 | `{mtb,machine,type,date,…}` | `pmc_title` |

### 2.2 值得单说的三次放大

**`cnc_rdparam3` 3 次（优化后）**：`fnTimers` 用**一次区间读**拿 6750–6758，
`fnPartCount` 用一次区间读拿 6711–6712，`tool_life` 的 geometryZ 路径再读一次 5001（单位）。
优化前是 11 次 —— 每个参数各一次往返，见 PROJECT_NOTE 的 *All Data timing*。
**区间读是后来才用上的。** `cnc_rdparam3` 的第二个参数是**结束号**，`(6750, 6758)` 一次
回 9 条定长记录（实测 2376 字节）。早先以为一次只答一个号、于是逐个读，实测证明那个假设
是错的。

**`cnc_rdtofsr` 4 次**：`fnToolOffsets` 读 4 种类型（每种 99 条）。这就是
`tool_offsets` 有 99 个条目、每个 4 个类型的来源。`attachGeometryZ` 原来为了拿 Z 几何值
又把这些表读一遍，后来改成复用已缓存的 `tool_offsets`，所以不再有第二批。

**`cnc_rd2tlifedata` 19 次**：每一组一次，**这是协议下限**。实测第二个参数非 0 会被
`0x2103` + `EW_PROTOCOL` 拒绝，`cnc_rdgrpinfo4` 的 `IODBTGI4` 又不含 `h_code`，所以
"组 → 偏置号"这个映射只能逐组问。`geometry_z` 就是从这里拿到 `h_code`，再去偏置表里
查同一个号的 Z 值。

---

## 3. 单值函数：`tool_offsets` 的单位判定

```
focas.readtofsinfo()      → {ofs_type:0, memory:"memory A", use_no:99}
focas.readtofsr(1,99,3)   → [99]   (range type 3 = single type 0 = cutter radius wear)
focas.readtofsr(1,99,2)   → [99]   (cutter radius geometry)
focas.readtofsr(1,99,1)   → [99]   (tool length wear)
focas.readtofsr(1,99,0)   → [99]   (tool length geometry)
focas.readparam3(-1,5001) → {5001:{type:0,data:[64,…]}}
```

载荷：

```json
{"ofs_type":0,"memory":"memory A","use_no":99,
 "unit":"mm","unit_source":"parameter 5001 bit 0"}
```

**这是全链路里唯一一次「SPEC 语义 + 抓包布局 + 节点判定」三者都要对才能成立的字段。**

- `cnc_rdtofsinfo` 线上是 **四个 i16**，不是两个 i32。按 i32 读会得到 `ofs_type=99`，
  那个值不在 SPEC 的枚举里（合法值 0/1/2/10）—— 所以形状可自证。
- 单位不在 `cnc_rdtofsinfo` 里。SPEC 没有这个字段，节点改用参数 5001 的 bit 0
  （0 = 公制，1 = 英寸）。实测 5001 读回 `64`（`attr=0`，`dec` 缺失），`64 & 1 = 0`
  → `mm`。
- `readLengthUnit` 的防御在别处：若 5001 是 `attr=4`（real），`dec` 非 0 时 bit 0 已经
  被 `10^-dec` 乘掉，它返回 `unit:""` 而不是猜 `mm`。本次未触发。

偏置记录本身是 `value(i32) | unit(i16) | dec(i16)`，无头部。第一个偏置：

```json
{"number":1,"values":{
  "0":{"label":"cutter radius wear","value":-0.015,"raw":-15,"dec":3},
  "1":{"label":"cutter radius geometry","value":0, …}, …}}
```

`dec=3` 直接来自记录的 `+6`。**这一条正是本轮修复过的路径**：`dec` 曾按 i32 从 `+4`
读，把 `format(i16)` 与 `dec(i16)` 拼成 `655363`，于是所有 real 参数解成 `0`
（一个看起来合理的零）。详见 `docs/PROJECT_NOTE.md`。

---

## 4. `work_zero_offsets`：307 次批读，0 次逐轴

```
readzofsall 307×

use_no=307  offsets=307  axis_count=5
first offset number = 0   keys of values = ["1","2","3","4","5"]
```

**这里最能说明 `focas.js` 的提速路径确实生效**：如果 `ALL_AXIS` 被拒绝，节点会退到
逐轴路径，那就是 307 × 5 = 1535 次往返。实测 `readzofsall` 307 次、`readzofs` **0 次**，
说明这条机器接受 `axis=-1`，307 次往返拿到全部。

两个容易踩的点，都在这次运行里被证实：

1. **编号从 0 起。** SPEC 说 `cnc_rdzofsinfo` 报的是**数量**，编号是 `0..use_no-1`。
   0 是外部零点，1..6 是 G54..G59。从 1 起会丢掉外部零点；跑到 `use_no` 会回
   `EW_NUMBER`。实测第一条是 `number: 0`。
2. **`values` 是以轴号为键的对象**（`"1".."5"`），不是数组。所以检查必须比较键集合，
   不能比较 `length`（数组化会把长度变成 `axes+1`）。

`ALL_AXIS` 回 **256 字节 = 32 × 8**，前 5 条是真的，后面的零填充由节点的 `axes` 截断，
而不是由载荷长度。

---

## 5. `tool_life`：4 个 SPEC 调用 + 19 次分组读

```
readtlinfo()      → {max_group:256,max_tool:4,max_minute:100000,max_cycle:99999999}
readngrp()        → 19
readusegrpid()    → {next:0,use:3,slct:3}
readgrpinfo4(1)   → [19]      ← 一页就够（上限是 103，见 TOOL_GROUP_PAGE）
read2tlifedata(1..17,22,23) → 19 次，每组一次
```

载荷：

```
group_count=19  max_group=256  using=3  next=null  selected=3  most_used=2
geometry_z: [[1,{offset:1,value:"130.372",raw:130372,dec:3}],[2,{offset:2,value:"138.048",raw:138048,dec:3}],…]
usage_percent: [[1,41.87],[2,42.08],[3,2.35]]
```

**`geometry_z` 是 `{ offset, value, raw, dec }` 记录**，不是裸数字也不是裸字符串。
`value` 是按 `dec` 的定长字符串（`130.372`）——给换刀信号做字符串比较时，定长才有意义；
`offset` 是这条读数从哪个补偿号来（原本是单独的 `geometry_z_offset`）；`raw`/`dec` 留着
重算，不必回头再查偏置表。而 `null` 必须保持 `null`：平台只凭这个值变化推断换刀，
把 `null` 当 `0` 会**每轮都凭空造一次换刀**。

`most_used_group=2` 来自 `pickMostUsedGroup`，它读的是 `usage_percent`；一个设了寿命但
从未用过的组停在 0%，不会被评为“最常用”。

`next=null` 是因为控制器报 `next=0`，节点把 0 转成 `null`（0 不是合法组号）。

---

## 6. `pmc_read`：语法方括号，不是范围

```
readpmc(D,100,101,0) → array[2]
readpmc(D,102,102,0) → array[1]
readpmc(R,0,0,0)     → array[1]

D100:word  word=1314 (0x0522)
D102:byte  byte=3 (0x03)
R0.0       bit0=0 (byte 0x0)
```

节点的 `params` 语法是 `<area><address>[:byte|word|long]` 或 `<area><address>.<bit>`，
**不是 `D100-103` 这样的范围**（那样会被 `parsePmcSpec` 拒绝并抛错）。

`pmc_rdpmcrng` 的命令对是 **2/1**，参数是 `(s, e, adr_type, data_type, 0)` ——
`length` 从不上线。节点**总是按字节宽度读**（`PMC_BYTE`），在
`fanuc-focas.js` 里拼出更宽的值：

```
word = raw[0] | (raw[1] << 8)                 // 每个 2 字节字内部小端
long = raw[0] | raw[1]<<8 | raw[2]<<16 | raw[3]<<24
```

只有一套字节序规则，而不是三套。`D100:word = 0x0522` 与 `D100/D101` 按字节是
`0x22/0x05` 自洽 —— 这正是小端方向。

---

## 7. 失败降级：什么会进 `errors`，什么会抛

`All Data` 与单值函数走两条不同的失败路径：

| 路径 | 行为 | 消费者看到 |
|---|---|---|
| `All Data` 里某个字段失败 | `read(key,fn)` 捕获 → 该字段 `null` + `errors[key]` + 日志告警 | `null`（不是 `0`、不是 `[]`） |
| 单值函数失败 | 直接抛，不降级 | `node.error` + `done(err)` |
| 功能/选件不存在 | `EW_NOOPT`/`EW_FUNC`/`EW_NUMBER`/`EW_ATTRIB` 是**机器的属性**，不是故障 | 同上的形式，但 `errors[key].code` 点名原因 |

`errors` 的每一项是 `{ code, name, error }`，**`code` 在失败不是 CNC 状态时缺席**
（畸形回包、socket 故障）—— 消费者不能把缺席读成 `0`，因为 `0` 是 `EW_OK`。

`describeReadError()` 从 `reqErr()` 造出的消息
（`"cnc_rdalmmsg: CNC returned EW_NOOPT (6)"`）里解析出名称与代码，而不是让 reader 抛出
带码的错误 —— 那是所有失败字段唯一共同的经过点。

本次运行的实例：`parameters(1320)` 返回 `{"1320":1}`，没有走任何降级路径（正常读取）。
`pmc_read` 的第一次尝试用了错误语法 `D100-103`，得到的是**明确抛错**而不是 `null`
—— 这正是设计意图：语法错误不该被静默降级。

---

## 8. 这次运行确认了什么，没确认什么

### 确认（全部 16 项断言，0 告警）

| 判定 | 依据 |
|---|---|
| 三层形状一致 | `cnc_sysinfo` 的 `axes=5` / `max_axes=32` 一路贯穿到位置数组长度、`work_zero_offsets.axis_count` |
| `errors` 是加性字段 | 干净轮询下 `errors` 存在但是空对象，字段一个不少 |
| 一次干净轮询无告警 | `node.warn` 调用计数为 0 |
| 单位判定成立 | `unit="mm"` 来自 `parameter 5001 bit 0`，`64 & 1 = 0` |
| ALL_AXIS 提速生效 | `readzofsall` 307 次 / `readzofs` 0 次 |
| 偏移编号从 0 起 | 第一条是 `number: 0` |
| 轴键集合正确 | `["1","2","3","4","5"]`，不是长度 |
| 组上限与组数 | `19 <= max_group 256`，来自 `rdngrp` 与 `rdtlinfo` |
| `geometry_z` 类型 | `{offset,value,raw,dec}` 记录，`null` 语义未被破坏 |
| 分页从第 1 页起 | `groups[0].group === 1` |
| `usage_percent` 域 | 全部在 `0..100` |
| PMC 宽值拼装 | `D100:word = 0x0522`，与字节读自洽 |
| 单值函数不降级 | `parameters` 返回值而非抛 `null` |

### 没确认

- **`EW_NOOPT` / `EW_FUNC` 的真实降级表现**：这台机没有未装的选件，一次都没走到。
  `errors[key].code` 的形状只有离线夹具证据。
- **报警内容布局**：`readalarmcode` 回 `[]`、`pmc_rdalmmsg` 回 `read_num=0`，
  步长校验在空表上不会执行。
- **`readzofsall` 被拒后的逐轴回退**：这台机接受 `ALL_AXIS`，回退路径未触发。
- **`cnc_rdparam3` 的多记录块**：节点只用 `last === first`，那条 stride 未构造。
- **15i 系列分支**、**16/21i 的 `cnc_rdcommand`**、**`rdsyssoft3` 多页**：都是单机覆盖不到的
  分支，仍只靠离线夹具。

---

## 9. 复现方式

```bash
# 全链路（本文档的来源）
node tools/verify-pipeline.js 10.192.233.196 8193

# 解码器层（每个 reader 的值与交叉校验）
node tools/verify-focas-api.js 10.192.233.196 8193

# 无需硬件
node tools/verify-decoders-offline.js
node tools/verify-tier12-offline.js
node tools/verify-node-alarms-offline.js
node tools/verify-node-toollife-offline.js
```

两个在线脚本都是一次、串行、不重试、**全只读**。`verify-pipeline.js` 会把每次
`Focas` 调用（方法、参数、返回形态、耗时）打印出来 —— 这就是「SPEC → `focas.js` →
`fanuc-focas.js`」的接线图，也是本文档第 2 节那张表的来源。
