'use strict';
let Focas, ALLAXIS, TOOL_GROUP_PAGE, PMC_AREAS, PMC_BYTE, PMC_WORD, PMC_LONG;
try {
    const m = require('./focas');
    Focas           = m.Focas;
    ALLAXIS         = m.ALLAXIS;
    TOOL_GROUP_PAGE = m.TOOL_GROUP_PAGE;
    PMC_AREAS       = m.PMC_AREAS;
    PMC_BYTE        = m.PMC_BYTE;
    PMC_WORD        = m.PMC_WORD;
    PMC_LONG        = m.PMC_LONG;
    if (typeof Focas !== 'function') {
        throw new Error(
            `focas.js exported Focas as '${typeof Focas}' (expected a class). ` +
            `Ensure focas.js is in the same directory as fanuc-focas.js.`
        );
    }
    // fnToolLife 按这个常量分页；旧版 focas.js 没有它，分页循环就会拿 undefined
    // 比较而永远结束不了。
    if (typeof TOOL_GROUP_PAGE !== 'number') {
        throw new Error(
            `focas.js exported TOOL_GROUP_PAGE as '${typeof TOOL_GROUP_PAGE}' (expected a number). ` +
            `focas.js and fanuc-focas.js are out of sync — update them together.`
        );
    }
    // alarm_status / pmc_alarms 两个字段会调用这些方法。没有这项检查的话，失败
    // 会变成轮询时的 "readalarmstatus2 is not a function"，每次轮询报一次，
    // 而不是加载时就报错并点名要更新的文件。
    for (const method of ['readalarmstatus2', 'readpmcalarm',
                          'readtofsinfo', 'readtofs', 'tofsTypeName',
                          // 一级/二级读
                          'readcncid', 'readzofsinfo', 'readzofs', 'readseqnum',
                          'readcommand', 'readproginfo', 'readpm_item',
                          'readblkcount', 'gettimer', 'statinfo2', 'readpmc',
                          // 软件 / PMC 标题 / 组刀具数据
                          'readsyssoft3', 'readpmctitle', 'read2tlifedata',
                          'readzofsall']) {
        if (typeof Focas.prototype[method] !== 'function') {
            throw new Error(
                `focas.js has no Focas.prototype.${method}. ` +
                `focas.js and fanuc-focas.js are out of sync — update them together.`
            );
        }
    }
    // readpmc 要用这些；旧版 focas.js 会把 undefined 当区域码传下去，
    // 控制器就会对每次读取都回 EW_RANGE。
    if (!PMC_AREAS || typeof PMC_AREAS.D !== 'number' || typeof PMC_BYTE !== 'number') {
        throw new Error(
            `focas.js did not export PMC_AREAS / PMC_BYTE. ` +
            `focas.js and fanuc-focas.js are out of sync — update them together.`
        );
    }
} catch (e) {
    throw new Error(`node-red-contrib-fanuc-focas: failed to load focas.js — ${e.message}`);
}


// ── 查表 ─────────────────────────────────────────────────────────────
const AUT_MODES = {
    0:'MDI', 1:'MEMory', 2:'****', 3:'EDIT', 4:'HaNDle',
    5:'JOG', 6:'Teach in JOG', 7:'Teach in HaNDle',
    8:'INC feed', 9:'REFerence', 10:'ReMoTe',
};
const RUN_MODES_16 = { 0:'****', 1:'STOP', 2:'HOLD', 3:'STaRt', 4:'MSTR' };
const RUN_MODES_15 = {
    0:'STOP', 1:'HOLD', 2:'STaRt', 3:'MSTR', 4:'ReSTaRt',
    5:'PRSR', 6:'NSRC', 7:'ReSTaRt*', 8:'ReSET', 13:'HPCC',
};
const EMG_STATES = { 0:null, 1:'EMERGENCY', 2:'RESET', 3:'WAIT' };
// motion 是 0 = ***、1 = MoTioN、2 = DWeLl、3 = WAIT。放在模块级，是为了让
// fnStatusInfo 与 fnStatusInfo2 用同一套名字 —— 同一个字段不能在这边叫
// `Moving`、在那边输出 `1`。
const MOTION = { 0: 'Stopped', 1: 'Moving', 2: 'Dwelling', 3: 'Waiting' };
const ALM_STATES = {
    0:null, 1:'ALARM', 2:'BATTERY LOW', 3:'FAN',
    4:'PS WARNING', 5:'FSSB WARNING', 6:'INSULATE WARNING',
    7:'ENCODER WARNING', 8:'PMC ALARM',
};
// cnc_rdalmmsg 的报警类别。`type` 是进入**按系列**枚举的一个索引，**不是**通用代码
// —— 同一个数字在不同系列上含义不同。同一套按系列编号也索引着 cnc_alarm/cnc_alarm2
// 的状态位掩码，这就是一张表能同时服务两者的原因（见 fnAlarmStatus）。
// FOCAS2 规格：docs/FANUC_Focas_API/Document/SpecE/Misc/cnc_rdalmmsg.xml
const ALM_TYPES_15I = {
    0:'Background P/S (BG)', 1:'Foreground P/S (PS)', 2:'Overheat alarm (OH)',
    3:'Sub-CPU error (SB)', 4:'Syncronized error (SN)', 5:'Parameter switch on (SW)',
    6:'Overtravel,External data (OT)', 7:'PMC error (PC)', 8:'External alarm message (1) (EX)',
    10:'Serious P/S (SR)', 12:'Servo alarm (SV)', 13:'I/O error (IO)',
    14:'Power off parameter set (PW)', 15:'System alarm (SY)', 16:'External alarm message (2) (EX)',
    17:'External alarm message (3) (EX)', 18:'External alarm message (4) (EX)',
    19:'Macro alarm (MC)', 20:'Spindle alarm (SP)',
};
const ALM_TYPES_16I = {
    0:'P/S100', 1:'P/S000', 2:'P/S101', 3:'P/S alarm except above', 4:'Overtravel alarm',
    5:'Overheat alarm', 6:'Servo alarm', 7:'System alarm', 8:'APC alarm', 9:'Spindle alarm',
    10:'P/S alarm(No.5000,..), Punchpress alarm', 11:'Laser alarm', 13:'Rigid tap alarm',
    15:'External alarm message',
};
const ALM_TYPES_30I = {
    0:'Parameter switch on (SW)', 1:'Power off parameter set (PW)', 2:'I/O error (IO)',
    3:'Foreground P/S (PS)', 4:'Overtravel,External data (OT)', 5:'Overheat alarm (OH)',
    6:'Servo alarm (SV)', 7:'Data I/O error (SR)', 8:'Macro alarm (MC)', 9:'Spindle alarm (SP)',
    10:'Other alarm (DS)', 11:'Alarm concerning Malfunction prevent functions (IE)',
    12:'Background P/S (BG)', 13:'Syncronized error (SN)', 14:'(reserved)',
    15:'External alarm message (EX)', 19:'PMC error (PC)',
};
const ALM_TYPE_ALL = -1;   // -1 = all type, valid on every series

// 选择适用于这台控制器的枚举 / 文本宽度。
//
// 由控制器自己报的 CNC 类型决定。cnc_series 只是流程配置时写入的值，而从其他机器
// 拷来的流程带着的是那台机器的系列 —— 让它说了算，会给每条报警贴错标签而
// type_code 不变，所以错表是无声的。只有在 cnc_type 什么都说不出来时，才参考它。
//
// 注意：cnc_type `' 0'` 覆盖整个 0i 系列，无法区分 0i-A/B/C（16i 枚举）与
// 0i-D/F（30i 枚举），系列选择器也表达不了。0i-D/F 今天常见得多，所以它是
// 默认值；原始数字代码会和标签一起报出来，这样猜错永远不会无声。
function almSeriesGroup(focas, cncSeries) {
    const t = String((focas.sysinfo && focas.sysinfo.cnctype) || '').trim();
    if (['30', '31', '32', '35'].includes(t))        return '30i';
    if (['16', '18', '21', 'PD', 'PH'].includes(t))  return '16i';   // incl. Power Mate i-D/H
    if (t === '15')                                  return '15i';
    if (t === 'PM' || t === '0')                     return '30i';   // PMi-A / 0i 系列
    // cnc_type 不可用 —— 旧固件或意外值：回退到配置值。
    return cncSeries === '15' ? '15i' : '16i';
}
const ALM_TYPES_BY_GROUP = { '15i': ALM_TYPES_15I, '16i': ALM_TYPES_16I, '30i': ALM_TYPES_30I };
const ALARM_MAX_MSGS = 10;   // 每次轮询读几条消息

// pmc_rdalmmsg 的分页。与 cnc_rdalmmsg 不同，这个调用会报告是否还有报警在等，
// 所以它用分页而不是截断 —— 但要封顶，因为一个一直回“还有”的控制器不能让循环跑飞。
const PMC_ALARM_PAGE      = 10;   // messages asked for per call
const PMC_ALARM_MAX_PAGES = 5;

// ── Helpers ───────────────────────────────────────────────────────────────────
function readParamVal(paramMap, key) {
    return (paramMap && paramMap[key]) ? paramMap[key].data[0] : null;
}

function buildTimer(minVal, msVal = null) {
    if (minVal === null || minVal === undefined)
        return { total_seconds: null, formatted: null };
    const ms       = (msVal !== null && msVal !== undefined) ? msVal : 0;
    const totalSec = minVal * 60 + ms / 1000;
    const h        = Math.floor(totalSec / 3600);
    const rem      = Math.floor(totalSec % 3600);
    const m        = Math.floor(rem / 60);
    const s        = Math.floor(rem % 60);
    const frac     = Math.round(totalSec * 1000) % 1000;
    const formatted = msVal !== null
        ? `${h}h ${String(m).padStart(2,'0')}m ${String(s).padStart(2,'0')}.${String(frac).padStart(3,'0')}s`
        : `${h}h ${String(m).padStart(2,'0')}m`;
    return { total_seconds: Math.round(totalSec * 1000) / 1000, formatted };
}

// ── 各功能实现 ────────────────────────────────────────────────────────

async function fnStatusInfo(focas, runModes) {
    const state = await focas.statinfo();
    if (!state) return null;
    // mstb 是 0 = "***"（其他）、1 = FIN —— 表示 M/S/T/B 功能已经 FINished（完成），
    // 不是“正在活动”。motion 是 0 = ***、1 = MoTioN、2 = DWeLl，所以暂停不是 "Moving"。
    // 这两个标签以前都被压缩成布尔值。规格：cnc_statinfo.xml。
    return {
        mode:      state.aut in AUT_MODES ? AUT_MODES[state.aut] : String(state.aut),
        run_state: state.run in runModes ? runModes[state.run] : String(state.run),
        motion:    MOTION[state.motion] ?? `UNKNOWN(${state.motion})`,
        mstb:      state.mstb === 1 ? 'Finished' : 'Inactive',
        emergency: (state.emegency in EMG_STATES) ? EMG_STATES[state.emegency] : `UNKNOWN(${state.emegency})`,
        alarm:     (state.alarm    in ALM_STATES) ? ALM_STATES[state.alarm]    : `ALARM(${state.alarm})`,
        edit:      state.edit   ? 'Active' : 'Inactive',
    };
}

async function fnSystemInfo(focas) {
    const si = focas.sysinfo;
    // `axes` 是**当前**受控轴数（ASCII，例如 "05"），不是 max_axis。
    // cnc_sysinfo.xml 两者都写了：max_axis 是这个 CNC 能控制的上限，axes 是现在
    // 控制多少个。把 max_axis 当成 `axes` 报，会在 5 轴机器上报 32。
    const cur = parseInt(String(si.axes || '').trim(), 10);
    return {
        cnc_type: si.cnctype.trim(),
        mt_type:  si.mttype.trim(),
        series:   si.series.trim(),
        version:  si.version.trim(),
        axes:     Number.isNaN(cur) ? null : cur,
        max_axes: si.maxaxis,
    };
}

async function fnTimers(focas) {
    // FOCAS 是严格串行的 —— 同一个 socket 上不能用 Promise.all
    const p6750 = await focas.readparam3(ALLAXIS, 6750);
    const p6751 = await focas.readparam3(ALLAXIS, 6751);
    const p6752 = await focas.readparam3(ALLAXIS, 6752);
    const p6753 = await focas.readparam3(ALLAXIS, 6753);
    const p6754 = await focas.readparam3(ALLAXIS, 6754);
    const p6757 = await focas.readparam3(ALLAXIS, 6757);
    const p6758 = await focas.readparam3(ALLAXIS, 6758);
    return {
        power_on_time:       buildTimer(readParamVal(p6750, 6750)),
        auto_operation_time: buildTimer(readParamVal(p6752, 6752), readParamVal(p6751, 6751)),
        cutting_time:        buildTimer(readParamVal(p6754, 6754), readParamVal(p6753, 6753)),
        cycle_time:          buildTimer(readParamVal(p6758, 6758), readParamVal(p6757, 6757)),
    };
}

async function fnProgramNumber(focas) {
    const prognum = await focas.readprognum();
    if (!prognum) return null;
    const runNum   = prognum.run;
    const mainNum  = prognum.main;
    const progList = await focas.listprog(Math.min(runNum, mainNum));
    const cmt = (n) => (progList && progList[n]) ? (progList[n].comment.trim() || null) : null;
    return {
        running_program:  `O${runNum}`,
        main_program:     `O${mainNum}`,
        running_comment:  cmt(runNum),
        main_comment:     cmt(mainNum),
    };
}

async function fnPartCount(focas) {
    const p6711 = await focas.readparam3(ALLAXIS, 6711);
    const p6712 = await focas.readparam3(ALLAXIS, 6712);
    return {
        required_parts:  readParamVal(p6711, 6711),
        lifetime_total:  readParamVal(p6712, 6712),
    };
}

// ── 刀具寿命 ─────────────────────────────────────────────────────────
// 每个刀具组一条记录，原始值与推导值并存。剩余寿命优先采用 CNC 自己的 rest 计数器
// （当它报了一个时）：在刀具寿命管理 B 下，那才是换刀判断实际使用的值，可能不同于
// life-counter。没有 B（或在 T 系列上）时，规格说 life_rest 永远是 0，于是就回退到
// life-counter。没有设定寿命（0）的组，remaining 与 usage 都给 null 而不是 0 ——
// “还剩 0”听起来像把已经用完的刀。
function makeToolGroup(g, usingGroup) {
    const life    = g.count_value;
    const counter = g.counter;
    return {
        group:         g.grp_no,
        tool_count:    g.n_tool,
        life,
        counter,
        remaining:     life > 0
            ? (g.life_rest > 0 ? g.life_rest : Math.max(0, life - counter))
            : null,
        usage_percent: life > 0 ? Math.min(100, Math.max(0, counter * 100 / life)) : null,
        count_type:    g.count_type,
        unit:          g.count_type === 1 ? 'minute' : 'count',
        in_use:        usingGroup === g.grp_no,
        life_rest_raw: g.life_rest,
    };
}

// 最接近需要换刀的组。除非某个组真的被用过，否则为 null：没设寿命的组 usage 是
// null，而设了寿命但从未用过的组停在 0% —— 把任一个叫成“最常用”都会指向一把刚装上
// 的刀。
function pickMostUsedGroup(groups) {
    let best = null;
    let bestUsage = 0;
    for (const g of groups) {
        if (g.usage_percent === null || g.usage_percent <= bestUsage) continue;
        bestUsage = g.usage_percent;
        best = g.group;
    }
    return best;
}

// 刀具寿命总览（cnc_rdgrpinfo4 + cnc_rdtlinfo + cnc_rdngrp + cnc_rdusegrpid）。
// 需要 CNC 的“刀具寿命管理”选件；没有它时，正是按组读取会抛出 EW_NOOPT。
// 限值和组数只是展示辅助，所以那里的失败回退成零，而不是把整个条目拖下水。
//
// 失败的子读取**不**写进载荷。它通过 `log` 记录，所以原因仍能从 Node-RED 日志
// 找回，但载荷里只装数据：这里的零意味着“控制器说零”，而需要知道选件是否装上的
// 调用方应该调 Tool Life 这个功能，它会抛异常。
async function fnToolLife(focas, log) {
    let info = { max_group: 0, max_tool: 0, max_minute: 0, max_cycle: 0 };
    let groupCount = 0;
    let use = { next: 0, use: 0, slct: 0 };

    try { info = await focas.readtlinfo(); }
    catch (e) { log('tool_life.readtlinfo', e); }
    try { groupCount = await focas.readngrp(); }
    catch (e) { log('tool_life.readngrp', e); }
    try { use = await focas.readusegrpid(); }
    catch (e) { log('tool_life.readusegrpid', e); }

    const usingGroup = use.use > 0 ? use.use : null;

    // 每次一页地读所有已登记组。控制器会拒绝单次大块的 cnc_rdgrpinfo4
    // （见 TOOL_GROUP_PAGE），而它的容量事先不知道，所以一个大块在部分机器上会失败、
    // 在另一些机器上会漏组。每个停止条件都有意义：空页或短页就是最后一页；
    // 达到报告的组数就结束；不推进 grpNo 的页说明控制器忽略了它（继续循环会永远
    // 重复同一页）；而跨过 max_group 会被回 EW_NUMBER。
    const raw = [];
    const maxGroup = info.max_group > 0 ? info.max_group : Infinity;
    for (let grpNo = 1; ;) {
        const page = await focas.readgrpinfo4(grpNo);
        if (page.length === 0) break;
        raw.push(...page);
        if (page.length < TOOL_GROUP_PAGE) break;
        if (groupCount > 0 && raw.length >= groupCount) break;
        const last = page[page.length - 1].grp_no;
        if (last + 1 <= grpNo || last + 1 > maxGroup) break;
        grpNo = last + 1;
    }

    const groups = raw
        .filter(g => g.n_tool > 0)          // 没有刀具的组没有寿命可报
        .map(g => makeToolGroup(g, usingGroup));

    await attachGeometryZ(focas, groups, log);

    return {
        group_count:     groupCount,
        max_group:       info.max_group,
        max_tool:        info.max_tool,
        max_minute:      info.max_minute,
        max_cycle:       info.max_cycle,
        using_group:     usingGroup,
        next_group:      use.next > 0 ? use.next : null,
        selected_group:  use.slct > 0 ? use.slct : null,
        groups,
        most_used_group: pickMostUsedGroup(groups),
    };
}

// ── GeometryZ：每组的 Z 几何偏置，换刀信号 ─────────────────────────────
// 平台**只**凭这个值变化推断发生了换刀，所以解不出 Z 的组必须保持 null ——
// "0" 会被读成一个真实的零偏置，而把 null 当零会每次轮询都凭空造出一次换刀。
//
// 两次读取，按这个顺序：
//   1. cnc_rd2tlifedata  → 组的当前刀，给出 h_code（长度偏置号）
//   2. cnc_rdtofsr       → 偏置表，给出那个号的 Z 几何值
//
// h_code 优先于 tool_num，因为它才是机器实际采用的号；在这台控制器上组 1 两者都
// 读到 1，但它们是不同字段，只有 h_code 是补偿号。h_code 为 0 时改用 tool_num
// 匹配，这是回退路径，与 collector 的做法一致。
//
// 两次读取都是尽力而为：没有刀具寿命选件，或偏置表不可读时，各组就保持
// GeometryZ 为 null。
async function attachGeometryZ(focas, groups, log) {
    if (!groups.length) return;

    // 偏置表只读一次，由所有组共享。它的类型标签按机型不同
    // （M 系列是刀具长度，T 系列是 Z），所以 Z 那一列是按标签解析的，
    // 而不是靠一个写死的下标。
    let offsets = null;
    try { offsets = await fnToolOffsets(focas); }
    catch (e) { log('tool_life.tool_offsets_for_geometry', e); }
    if (!offsets) return;

    const byNumber = new Map();
    for (const entry of offsets.offsets) byNumber.set(entry.number, entry);

    // Z 列是按**标签**解析的，不是按固定的类型下标：M 系列叫它
    // "tool length geometry"，T 系列叫 "Z geometry"，而两者的类型编号不同。
    const zType = (offsets.types || []).find(t => Z_GEOMETRY_LABELS.has(t.label));
    if (!zType) return;               // 这台机器根本没有 Z 几何列

    for (const group of groups) {
        let tool = null;
        try { tool = await focas.read2tlifedata(group.group, 0); }
        catch (e) {
            // EW_NUMBER 是没有当前刀的组的正常应答；其余会被记录。
            // 无论哪种情况，这个组的 GeometryZ 都保持 null。
            if (!/EW_NUMBER/.test(String(e && e.message || e)))
                log(`tool_life.rd2tlifedata(${group.group})`, e);
        }
        if (!tool) continue;

        const number = tool.h_code > 0 ? tool.h_code : tool.tool_num;
        if (number <= 0) continue;

        const entry = byNumber.get(number);
        if (!entry) continue;
        const value = entry.values[zType.type];
        if (!value || value.raw === null || value.raw === undefined) continue;

        group.geometry_z = value.value.toFixed(value.dec);
        group.geometry_z_offset = number;
    }
}

// 携带 Z（刀具长度）几何补偿的标签，按机型不同。M 系列："tool length geometry"。
// T 系列："Z geometry"。30i 铣削-车削复合机两者都报，而 Z 是车削那个。
const Z_GEOMETRY_LABELS = new Set(['tool length geometry', 'Z geometry']);

async function fnAlarmMessages(focas, cncSeries) {
    const group = almSeriesGroup(focas, cncSeries);
    const types = ALM_TYPES_BY_GROUP[group];
    // cnc_rdalmmsg 在每个系列上把一条消息限在 32 个字符 —— 规格这么写，并指出
    // 30i 系列要用 cnc_rdalmmsg2。向这个调用要 64 从来就不被支持：它的 C 签名里没有
    // 文本长度参数，所以一个忽略多余字的控制器会回 32，而每条记录都会被按错步长切。
    // 这里的 32 显式传进去，是为了让意图可见。
    const alarms = await focas.readalarmcode(ALM_TYPE_ALL, 1, ALARM_MAX_MSGS, 32);

    return (alarms || []).map(a => ({
        type:      a.alarmtype in types ? types[a.alarmtype] : String(a.alarmtype),
        type_code: a.alarmtype,
        code:      a.alarmcode,
        axis:      a.axis,
        text:      a.text,
    }));
}

// ── 报警状态字（cnc_alarm2） ────────────────────────────────────────────
// 与 cnc_rdalmmsg 列出的**同一套报警类别**，但以位掩码而不是列表的形式：
// 状态字的第 N 位，就是 cnc_rdalmmsg 以 `type` N 报告的那个条件。按系列的表完全
// 对得上（15i 的 bit #07 是 PMC 错误、#08 是外部报警消息；30i 把 EX 放在 #15、
// PMC 错误放在 #19），所以上面那张表可以直接复用，而不是写两遍。
// SpecE/Misc/cnc_alarm.xml 与 cnc_rdalmmsg.xml。
//
// 通过 cnc_alarm2 读，不是 cnc_alarm。本节点只走 FOCAS2/Ethernet，而 SDK 的支持矩阵
// 把 16 位的 cnc_alarm 在 16i/18i/21i 上标为 Ethernet 不支持（"X"）；它也装不下
// 30i 系列用的高位。改用更宽的那个调用零成本 —— 库对两者发出的请求逐字节相同，
// 只是结构宽度不同。
//
// 状态字可以置位而 active_alarms 里没有任何东西对应它：状态位是一种条件，
// 不一定被控制器变成一条消息。
async function fnAlarmStatus(focas, cncSeries) {
    const types = ALM_TYPES_BY_GROUP[almSeriesGroup(focas, cncSeries)];
    const st    = await focas.readalarmstatus2();
    return {
        status: st.status,
        bits:   st.bits.map(bit => ({ bit, label: types[bit] ?? String(bit) })),
    };
}

// ── PMC 报警（pmc_rdalmmsg） ─────────────────────────────────────────────
// PMC 自己的 ERxx/WNxx 消息 —— ROM 校验、I/O 分配错误、梯图尺寸错误。
// 这些是 PMC 本身出毛病，**不是**梯图的外部（EX）消息：后者以 CNC 报警的形式到
// 达、住在 active_alarms 里，所以这里是单独一个字段而不是并进去。
async function fnPmcAlarms(focas) {
    const out = [];
    let sNumber = 1;                    // s_number 从 1 开始
    for (let page = 0; page < PMC_ALARM_MAX_PAGES; page++) {
        const r = await focas.readpmcalarm(sNumber, PMC_ALARM_PAGE);
        for (const a of r.alarms) out.push({ message: a.message });
        // 除非确实还有可问的，否则停下；一个什么都没读到却报“还有”的回包会让
        // sNumber 原地踏步，在同一页上死循环。
        if (!r.more || r.read_num <= 0) break;
        sNumber += r.read_num;
    }
    return out;
}

// ── 刀具偏置（只读） ──────────────────────────────────────────────────
// 补偿表：机器有多少个偏置，以及它们的值。用 cnc_rdtofsinfo + cnc_rdtofsr 读；
// 那些看起来很接近的 0x2c/0x2d/0x2e 是别的函数，对任何参数都回同样的字节。
//
// 只有读。这里故意没有写路径：写 opcode 一旦错了会改变机器的偏置，
// 而且这些写调用都没有可靠依据。
//
// 用范围形式，因为它比逐个偏移调用快得多：396 次单读耗时 5.5 s，而四次范围读
// 163 ms。但它的 `type` 编号**不是**单读形式那一套：range type = 3 - single type，
// 所以这里是按实际关系把规格枚举（单读形式遵循的那个）映射上去的，而不是假设。
const TOFS_MAX_OFFSETS = 999;   // 规格列出的最大表；use_no 不对时会被夹紧

// 单读类型（规格枚举）→ range 类型：single 0↔range 3、1↔2、2↔1、3↔0。
const TOFS_RANGE_TYPE = { 0: 3, 1: 2, 2: 1, 3: 0 };

async function fnToolOffsets(focas) {
    const info = await focas.readtofsinfo();
    // M 系列有这四种类型：刀尖半径与刀具长度，各分磨损和几何。
    // T 系列在同样的编号下是 X/Z/刀尖 R，所以标签来自控制器的 mt_type，
    // 经 tofsTypeName() 取得。
    const TYPES = [0, 1, 2, 3];
    const count = Math.min(Math.max(0, info.use_no | 0), TOFS_MAX_OFFSETS);

    // 每种类型一次范围读，然后转置成每个偏置号一条。
    const byType = {};
    for (const t of TYPES) {
        const rangeType = TOFS_RANGE_TYPE[t];
        byType[t] = rangeType === undefined
            ? []
            : await focas.readtofsr(1, count, rangeType);
    }

    const offsets = [];
    for (let i = 0; i < count; i++) {
        const entry = { number: i + 1, values: {} };
        for (const t of TYPES) {
            const r = byType[t][i];
            entry.values[t] = r
                ? { label: focas.tofsTypeName(t), value: r.value, raw: r.raw, dec: r.dec }
                : null;
        }
        offsets.push(entry);
    }

    return {
        ofs_type: info.ofs_type,
        memory:   info.memory,
        use_no:   info.use_no,
        // 单位来自参数 5001 的 bit 0（输入单位：0 = 公制，1 = 英寸），来源与
        // collector 读刀具偏置表时用的那个相同。在这里读而不是交给调用方，
        // 是为了每个用到 Tool Offsets 的消费者都拿得到：一个没有单位的
        // 原始值 129965 无法当作长度展示。
        //
        // 尽力而为。控制器不答这个参数时 unit 留空，并在 `unit_source` 里说明原因，
        // 而不是默认报 "mm" —— 错的单位比不知道单位更糟。`unit_source` 是 README
        // 承诺过的字段，所以它不能在没读到时声称读到了。
        ...await readLengthUnit(focas),
        types:    TYPES.map(t => ({ type: t, label: focas.tofsTypeName(t) })),
        offsets,
    };
}

// 参数 5001 的 bit 0 是输入单位：0 = 公制（mm），1 = 英寸（inch）。
// 返回 { unit, unit_source }。
//
// 两个失败路径在 unit_source 里写法不同，但含义是一一对应的：
//   unreadable   = 这次读取根本没拿到应答（传输/会话失败，地址等），
//                  readparam3 不会为“控制器拒绝”抛异常，它返回 null。
//   value absent = 控制器应答了，但回包里没有 5001 的值。
// 两者都不是“这台机器没有 5001”的可靠证据——拒绝和空应答在 focas.js 里落成同一个
// null，所以这里只陈述看到什么，不猜测为什么。
async function readLengthUnit(focas) {
    let p;
    try {
        p = await focas.readparam3(ALLAXIS, 5001);
    } catch (e) {
        return { unit: '', unit_source: `parameter 5001 unreadable: ${(e && e.message) || e}` };
    }
    const rec = p && p[5001];
    const raw = rec && rec.data && rec.data[0];
    if (raw === null || raw === undefined)
        return { unit: '', unit_source: 'parameter 5001 read, value absent' };
    // dec 非 0 就表示这是个 real 参数，值已经被解码器乘过 10^-dec，低位 bit 的含义不再确定。
    // 只看解码后的数值会漏：prm 6500 / dec 2 解码成 65（整数，&1 = 1），会把公制报成英寸。
    // 所以 dec 必须从记录里带过来，而不是靠“值是不是整数”来猜。
    // 没有可读的 bit 时走“未知”，绝不默认 mm。
    if (rec.dec)
        return { unit: '', unit_source: `parameter 5001 read, dec ${rec.dec} — bit 0 not readable` };
    // 兜底：dec 缺失（旧回包或非 real 分支）而值仍不是整数时，同样不下结论。
    const v = Number(raw);
    if (!Number.isInteger(v))
        return { unit: '', unit_source: `parameter 5001 read, scaled value ${v} — bit 0 not readable` };
    return { unit: (v & 1) ? 'inch' : 'mm', unit_source: 'parameter 5001 bit 0' };
}

async function fnAxesData(focas, axisType) {
    // 每个子类型都交给 focas.js 里对应的读取器；位置类的就是 readaxes() 接收的 `what` 位掩码。
    switch (axisType) {
        case 'feedrate':
            return { actual_feedrate_mm_min: await focas.readactfeed() };
        case 'spindle_speed':
            return { actual_spindle_rpm: await focas.readactspindlespeed() };
        case 'spindle_load': {
            // 每个主轴一个值；标量给第一个主轴，这样已有流程不用改，数组里装剩下的。
            const loads = await focas.readspmeter();
            return {
                spindle_load_percent:  loads.length ? loads[0] : null,
                spindle_load_percents: loads,
                spindle_load_names:    await focas.readspindlenames(loads.length),
            };
        }
        case 'servo_load': {
            const loads = await focas.readsvmeter();
            return {
                servo_load_percent: loads,
                servo_load_axes:    await focas.readaxisnames(loads.length),
            };
        }
        case 'servo_current': {
            // 与负载表同一个 opcode，只是用这个选择器让控制器以安培回。
            // 与百分比数组一样按量值报告，所以一个发电制动的轴在这里也读正数。
            const amps = await focas.readservocurrent();
            return {
                servo_load_current_amps: amps,
                servo_load_axes:         await focas.readaxisnames(amps.length),
            };
        }
        case 'abs_pos':
            return { absolute_position: await focas.readaxes(1) };
        case 'rel_pos':
            return { relative_position: await focas.readaxes(2) };
        case 'dist_to_go':
            return { distance_to_go: await focas.readaxes(16) };
        case 'machine_pos':
            return { machine_position: await focas.readaxes(4) };
        default:
            return null;
    }
}

// All Data 携带的全部轴读数，一块、按这个顺序 —— 伺服类读数排在一起，
// feedrate / spindle speed 不在里面，因为它们已经有自己的
// feedrate_spindle 字段了。
const AXES_SUBTYPES_ALL = [
    'abs_pos', 'machine_pos', 'rel_pos', 'dist_to_go',
    'servo_load', 'servo_current', 'spindle_load',
];

async function fnAxesDataAll(focas) {
    const out = {};
    for (const subtype of AXES_SUBTYPES_ALL) {
        Object.assign(out, (await fnAxesData(focas, subtype)) || {});
    }
    return out;
}

async function fnParameters(focas, paramNums) {
    // paramNums 是逗号分隔的参数号字符串
    const nums = String(paramNums).split(',').map(s => parseInt(s.trim())).filter(n => !isNaN(n));
    const result = {};
    for (const n of nums) {
        const r = await focas.readparam3(ALLAXIS, n);
        if (r && r[n]) result[n] = r[n].data[0];
    }
    return result;
}

async function fnMacro(focas, macroNums) {
    const nums = String(macroNums).split(',').map(s => parseInt(s.trim())).filter(n => !isNaN(n));
    const result = {};
    for (const n of nums) {
        const r = await focas.readmacro(n);
        if (r && r[n] !== undefined) result[n] = r[n];
    }
    return result;
}

// ── 一级/二级读 ─────────────────────────────────────────────────────────
// 下面每个函数都只读，且没有一个会暂停 CNC 侧的历史采样。
//
// 系列支持**不**统一。摘自每个函数的 SpecE <support> 表
// （O = 两者都行，E = 仅 Ethernet，H = 仅 HSSB，X = 不能使用）—— 本节点走
// Ethernet，所以 H 和 X 都意味着“这台机器上没有”：
//
//   cnc_rdcncid     仅 0i-D/F、 30i
//   cnc_statinfo2   仅 0i-D/F、 30i
//   cnc_rdpm_item   16i-B 及以后
//   cnc_rdcommand   15i、0i-D/F、30i（**不是** 16i/18i/21i —— 那些要 cnc_modal）
//   其余            15i 及以后，但在非 i 系列上仅 HSSB
//
// 那里的失败是 EW_FUNC (1) 或 EW_NODLL (-15)，意思是“这个系列没有它”，不是故障。
// 这就是为什么它们**不**在 All Data 的必选路径里。

// 机器的稳定标识。这是这里唯一一个能在软件升级后存活的标识，所以多机部署应该以它
// 为键，而不是以 cnc_sysinfo 的 series/version —— 同型号的每台机器都一样。
async function fnMachineId(focas) {
    const id = await focas.readcncid();
    return { cncid: id.hex, cncid_values: id.values };
}

// 系统软件列表 —— 每个软件 id 的系列/版本。这是低频读取（平台 30 分钟要一次）：
// 控制器大约报 20 条，而两次轮询之间几乎不会变。
async function fnSystemSoftware(focas) {
    const list = await focas.readsyssoft3();
    return {
        software: list.map(s => ({ id: s.id, series: s.series, edition: s.edition })),
        count: list.length,
    };
}

// PMC 标题：机床厂名、型号，以及 NC/PMC 类型串。与软件列表一样，它实际上是静态的
// —— 正是它让平台的设备行显示 "DMG MORI / NH DMU SERIES"，而不是一个光秃秃的机器 id。
async function fnPmcTitle(focas) {
    return await focas.readpmctitle();
}

// 工件零点偏移：先数量，然后每个偏移每个轴一个值。轴数来自控制器，
// 永远不用配置的最大值。
async function fnWorkZeroOffsets(focas, maxAxis) {
    const info = await focas.readzofsinfo();
    // cnc_rdzofsinfo 报的是可用偏置的**数量**，而规格把它们编号为 0..use_no-1：
    // 0 是外部零点，1..6 是 G54..G59，7.. 是 G54.1Pn。第 use_no-1 号有应答，
    // 而 use_no 号是 EW_NUMBER。所以循环是 0..use_no-1 —— 从 1 开始会丢掉外部偏置，
    // 而跑到 use_no 会请求一个不存在的号。
    const useNo = Math.max(0, info.use_no | 0);
    const axes = Math.max(1, maxAxis | 0);

    const offsets = [];
    for (let n = 0; n < useNo; n++) {
        const entry = { number: n, values: {} };

        // 先试 ALL_AXIS：每个偏移一次往返，而不是每个轴一次（大表上是几十倍差距）。
        // 拒绝 ALL_AXIS 的控制器回答 null，于是落到下面的逐轴路径，所以这只是纯粹的提速。
        //
        // 这里的**抛异常**不是拒绝 —— 是本文件里的故障，把它吞掉会把提速静默地变成
        // 一条 21 秒的路径，而且仍然返回正确答案。所以要传播出去，让 bug 浮出水面，
        // 而不是每次轮询都付代价。
        const all = await focas.readzofsall(n);

        if (all && all.length >= axes) {
            for (let a = 1; a <= axes; a++) {
                const r = all[a - 1];
                entry.values[a] = r
                    ? { value: r.value, raw: r.raw, dec: r.dec, unit: r.unit }
                    : null;
            }
            offsets.push(entry);
            continue;
        }

        for (let a = 1; a <= axes; a++) {
            try {
                const r = await focas.readzofs(n, a);
                entry.values[a] = { value: r.value, raw: r.raw, dec: r.dec, unit: r.unit };
            } catch (e) {
                // 表里没有的轴会回 EW_ATTRIB；这是表的属性，不是读取失败。
                entry.values[a] = null;
            }
        }
        offsets.push(entry);
    }
    return { use_no: info.use_no, axis_count: axes, offsets };
}

// 正在执行的那段的顺序号。没有 N 号的程序会让它停在最后一个见到的值，
// 所以它只是个进度提示，不是精确位置。
async function fnSequenceNumber(focas) {
    return { sequence_number: await focas.readseqnum() };
}

// 模态与指令的 F/S/T/B。`present` 来自 flag 的 0x0800 位，它就是区分
// “没有指令”和“指令值为零”的依据。
async function fnCommand(focas, which) {
    const type = which === 'commanded' ? -2 : -1;
    const records = await focas.readcommand(type, 1);
    const out = {};
    for (const r of records) {
        if (!r.present) continue;
        // M 码带编号（M1..M5）；其他不带。
        const key = r.number ? `${r.address}${r.number}` : r.address;
        out[key] = { value: r.value, raw: r.raw, dec: r.dec, address: r.address, number: r.number };
    }
    return { block: which === 'commanded' ? 'commanded' : 'modal', commands: out };
}

// 程序内存：已登记/可用程序数，以及已用/未用内存。
async function fnProgramMemory(focas) {
    const p = await focas.readproginfo();
    const total = p.used_mem + p.unused_mem;
    return {
        registered_programs: p.registered,
        available_programs:  p.available,
        used_memory:         p.used_mem,
        unused_memory:       p.unused_mem,
        // 百分比需要分母；总计为 0 时给 null，不是 0 %。
        used_percent: total > 0 ? Math.round(p.used_mem * 1000 / total) / 10 : null,
    };
}

// CNC 的维护项目。`total`/`remain` 的单位由 `type` 选择，而接口不返回那个单位，
// 所以保留原始数字。
async function fnMaintenance(focas) {
    const items = await focas.readpm_item(1, 10);
    return {
        items: items.map((it, i) => ({
            index:  i + 1,
            name:   it.name || null,
            type:   it.type,
            total:  it.total,
            remain: it.remain,
            stat:   it.stat,
            // 百分比需要分母；总计为 0 时给 null，不是 0 %。
            remain_percent: it.total > 0
                ? Math.round(it.remain * 1000 / it.total) / 10
                : null,
        })),
    };
}

// 段计数器。需要程序重启选件；没有它时控制器回 EW_NOOPT (6)，那是“没装”，不是故障。
async function fnBlockCount(focas) {
    return { block_count: await focas.readblkcount() };
}

// CNC 日历。一次调用能回日期和时间两半；focas.js 读两次，是因为会话的第一次调用
// 尾部可能带着旧字节。
async function fnCalendar(focas) {
    const t = await focas.gettimer();
    const pad = (v, n = 2) => String(v).padStart(n, '0');
    return {
        year: t.year, month: t.month, day: t.day,
        hour: t.hour, minute: t.minute, second: t.second,
        date: `${pad(t.year, 4)}-${pad(t.month)}-${pad(t.day)}`,
        time: `${pad(t.hour)}:${pad(t.minute)}:${pad(t.second)}`,
        // CNC 时钟不带时区。不要把它标成 UTC 或本地。
        iso_like: `${pad(t.year, 4)}-${pad(t.month)}-${pad(t.day)}T` +
                  `${pad(t.hour)}:${pad(t.minute)}:${pad(t.second)}`,
    };
}

// 扩展的运行状态。只有 0i-D/F 和 30i 有；其他机器上是 EW_FUNC。
//
// cnc_statinfo 也报的那些字段，用的是 fnStatusInfo 的**同一套表**，所以一个流程
// 读哪个函数拿到的字符串都一样。这里返回原始枚举会导致同一个字段在这边叫
// `MEMory`、在那边输出 `1`，对把它们接起来的人就是个坑。
// cnc_statinfo 没有的那些字段（warning、o3d_check、ext_option、restart）是原始的：
// 它们的枚举按系列不同，这里不做解释。
async function fnStatusInfo2(focas, runModes) {
    const s = await focas.statinfo2();
    return {
        handle_retrace: s.hdck,
        tm_mode:        s.tmmode,
        mode:           s.aut in AUT_MODES ? AUT_MODES[s.aut] : String(s.aut),
        run_state:      s.run in runModes ? runModes[s.run] : String(s.run),
        motion:         MOTION[s.motion] ?? `UNKNOWN(${s.motion})`,
        mstb:           s.mstb === 1 ? 'Finished' : 'Inactive',
        emergency:      (s.emergency in EMG_STATES) ? EMG_STATES[s.emergency]
                                                    : `UNKNOWN(${s.emergency})`,
        alarm:          (s.alarm in ALM_STATES) ? ALM_STATES[s.alarm] : `ALARM(${s.alarm})`,
        edit:           s.edit ? 'Active' : 'Inactive',
        // 不在 cnc_statinfo 里；原样返回，因为枚举是按系列的。
        warning:        s.warning,
        o3d_check:      s.o3dchk,
        ext_option:     s.ext_opt,
        restart:        s.restart,
    };
}

// ── PMC 数据窗口 ───────────────────────────────────────────────────────
// 这是这里唯一一个能读到机床厂家信号、而不是 FANUC 自己数据的读操作：
// 门锁互锁、卡盘、循环完成、计数器，以及梯图暴露出来的任何东西。
// 地址映射是机床厂家的，所以这里不对它做任何解释。
//
// `params` 是逗号分隔的规格列表，每项是 `<area><address>[:<type>]`：
//
//     R0.0        R0 的某一位
//     R0          把 R0 当一个字节
//     D100:word   D100 当 16 位字
//     D100:long   D100 当 32 位 long
//     K0.0        K0 的某一位
//
// bit 规格读的是“装着这一位的那个字节”并在本地做掩码，因为线上每个位回一个字节，
// 调用方不该被要求知道这件事。
// PMC 的数据类型**枚举**（FwSymbol.h：byte 0、word 1、long 2）不是该类型的
// 字节**宽度**（1、2、4）。把两者分开很重要：在本该传宽度的地方传枚举，会请求
// 一个 1 字节的范围，而控制器就回 1 个字节。
const PMC_TYPE_NAMES = { byte: PMC_BYTE, word: PMC_WORD, long: PMC_LONG };
const PMC_TYPE_WIDTH = { byte: 1, word: 2, long: 4 };

function parsePmcSpec(spec) {
    const m = /^([A-Za-z])\s*(\d+)(?:\.(\d+))?(?::(byte|word|long))?$/.exec(String(spec).trim());
    if (!m) return null;
    const area = m[1].toUpperCase();
    if (PMC_AREAS[area] === undefined) return null;
    const address = parseInt(m[2], 10);
    const bit = m[3] === undefined ? null : parseInt(m[3], 10);
    if (bit !== null && (bit < 0 || bit > 7)) return null;
    // bit 规格读“装着这一位的字节”；其他默认按字节。
    const typeName = m[4] || 'byte';
    return { spec: String(spec).trim(), area, address, bit, typeName };
}

async function fnPmcRead(focas, params) {
    const specs = String(params || '').split(',').map(s => s.trim()).filter(Boolean);
    if (specs.length === 0) {
        throw new Error('PMC read: params is empty — give at least one address, e.g. "R0.0,D100:word"');
    }
    if (specs.length > 128) {
        throw new Error(`PMC read: ${specs.length} addresses requested, the limit is 128`);
    }

    const parsed = specs.map(parsePmcSpec);
    const bad = specs.filter((s, i) => parsed[i] === null);
    if (bad.length) {
        throw new Error(
            `PMC read: cannot parse ${bad.map(s => JSON.stringify(s)).join(', ')} — ` +
            `expected <area><address>[:byte|word|long] or <area><address>.<bit>, ` +
            `areas ${Object.keys(PMC_AREAS).join('/')}`
        );
    }

    const values = [];
    for (const p of parsed) {
        // 请求类型的字节**宽度**，不是它的枚举值。
        const width = PMC_TYPE_WIDTH[p.typeName];
        const end = p.address + width - 1;
        const raw = await focas.readpmc(p.area, p.address, end, PMC_BYTE);

        if (p.bit !== null) {
            const byte = raw[0];
            values.push({
                spec: p.spec, area: p.area, address: p.address, bit: p.bit,
                value: (byte >> p.bit) & 1,
                byte,
            });
        } else {
            // readpmc 是按字节请求的；在这里拼出更宽的值，这样只有一套字节序
            // 规则（每个 2 字节字内部小端），而不是三套。见 focas.js 的 decodePmcBytes。
            let value;
            if (width === 1) value = raw[0];
            else if (width === 2) value = raw[0] | (raw[1] << 8);
            else value = (raw[0] | (raw[1] << 8) | (raw[2] << 16) | (raw[3] << 24)) >>> 0;
            values.push({
                spec: p.spec, area: p.area, address: p.address, bit: null,
                type: p.typeName, value,
                hex: '0x' + value.toString(16).padStart(width * 2, '0'),
            });
        }
    }
    return { values };
}

// ── 全量读取（旧行为） ────────────────────────────────────────────────
async function fnAll(focas, runModes, cncSeries, log) {
    // 每个字段独立读取：一个函数失败只把那个字段降级成 null，而不是把整个快照抹掉。
    //
    // 失败的字段是 `null`，原因**同时**经 `log` 进 Node-RED 日志、并写进载荷的
    // `errors`，以字段名为键：
    //
    //     errors: { active_alarms: { code: 6, name: 'EW_NOOPT', error: '…' } }
    //
    // 错误通道是叠加上去的：`null` 仍表示“没读到”，`[]` 表示“读得干净、什么都没找到”，
    // 数字表示控制器报的就是这个数。忽略 `errors` 的消费者行为与以前完全一样；
    // 读它的消费者能区分 EW_NOOPT（“没装这个选件”）与 EW_HANDLE（“会话丢了”），
    // 而这正是单靠日志送给远程 MQTT 消费者送不到的东西。
    //
    // `code` 是 CNC 的状态字，当失败**不是** CNC 状态（畸形回包、socket 故障）时它是
    // 缺席的 —— 消费者不能把缺失的 code 读成 0。
    const errors = {};
    const read = async (key, fn) => {
        try { return await fn(); }
        catch (e) { log(key, e); errors[key] = describeReadError(e); return null; }
    };

    const status  = await read('machine_state',      () => fnStatusInfo(focas, runModes));
    const sysinfo = await read('controller',         () => fnSystemInfo(focas));
    const timers  = await read('timers',             () => fnTimers(focas));
    const program = await read('active_program',     () => fnProgramNumber(focas));
    const parts   = await read('part_count',         () => fnPartCount(focas));
    const alarms  = await read('active_alarms',      () => fnAlarmMessages(focas, cncSeries));
    const almstat = await read('alarm_status',       () => fnAlarmStatus(focas, cncSeries));
    const pmcalm  = await read('pmc_alarms',         () => fnPmcAlarms(focas));
    const feed    = await read('actual_feedrate_mm_min', () => focas.readactfeed());
    const spindle = await read('actual_spindle_rpm',     () => focas.readactspindlespeed());
    const axes    = await read('axes_data',          () => fnAxesDataAll(focas));
    const tlife   = await read('tool_life',          () => fnToolLife(focas, log));
    const tofs    = await read('tool_offsets',       () => fnToolOffsets(focas));

    // ── 一级/二级字段 ──────────────────────────────────────────────────────
    // 它们进 All Data，是因为每一个都是单次轻量读取，且在没这个函数的系列上
    // 各自降级成 null。
    //
    // 在较旧的机器上它们**不是**免费的：cnc_rdcncid 和 cnc_statinfo2 仅 0i-D/F、30i，
    // cnc_rdpm_item 从 16i-B 开始，而 cnc_rdcommand 在 16i/18i/21i 上不存在。
    // 在那些机器上，各自花一次往返并回 EW_FUNC。要轮询混合机队的流程应该改用
    // 单独的函数。
    const machineId = await read('machine_id',       () => fnMachineId(focas));
    const seqnum    = await read('sequence_number',  () => fnSequenceNumber(focas));
    const modal     = await read('modal_commands',   () => fnCommand(focas, 'modal'));
    const progmem   = await read('program_memory',   () => fnProgramMemory(focas));
    const maint     = await read('maintenance',      () => fnMaintenance(focas));
    const blkcount  = await read('block_count',      () => fnBlockCount(focas));
    const calendar  = await read('calendar',         () => fnCalendar(focas));
    const status2   = await read('machine_state_ext', () => fnStatusInfo2(focas, runModes));

    // 运行环境信息。两者实际上都是静态的，各只需一次往返，所以应该放进快照：
    // 平台反正 30 分钟读一次这个话题。它们与 `controller` 分开保留，因为
    // `controller` 是 cnc_sysinfo，说的是这个 CNC 是什么，而这两个说的是它被
    // 装在哪台机器上。
    const software  = await read('system_software',  () => fnSystemSoftware(focas));
    const pmcTitle  = await read('pmc_title',        () => fnPmcTitle(focas));

    return {
        controller:       sysinfo,
        machine_id:       machineId,
        machine_state:    status,
        machine_state_ext: status2,
        active_program:   program,
        sequence_number:  seqnum,
        modal_commands:   modal,
        program_memory:   progmem,
        maintenance:      maint,
        block_count:      blkcount,
        calendar:         calendar,
        system_software:  software,
        pmc_title:        pmcTitle,
        timers,
        part_count:       parts,
        feedrate_spindle: { actual_feedrate_mm_min: feed, actual_spindle_rpm: spindle },
        axes_data:        axes,
        tool_life:        tlife,
        tool_offsets:     tofs,
        active_alarms:    alarms,
        alarm_status:     almstat,
        pmc_alarms:       pmcalm,
        // 只装真正失败的字段。空对象意味着每个字段都读到了 —— 这就是一个全清
        // `errors: {}` 想表达的东西，而不需要消费者去测“是不是缺席”。
        errors,
    };
}

// 把读取器的异常变成消费者能处理的 { code, name, error }。
//
// 读取器抛的是普通 Error，消息由 reqErr() 构建：
//     "cnc_rdalmmsg: CNC returned EW_NOOPT (6)"
//     "cnc_rdgrpinfo4: unexpected reply frame 0x2103"
// 所以状态字只能从文本里恢复 —— 这就是为什么在“每个失败字段都会经过的”这唯一
// 一个地方解析它。
function describeReadError(e) {
    const message = String((e && e.message) || e || '');
    const m = /CNC returned (EW_[A-Z0-9_]+) \((-?\d+)\)/.exec(message);
    return m
        ? { code: parseInt(m[2], 10), name: m[1], error: message }
        : { error: message };
}

// ── 主调度 ──────────────────────────────────────────────────────────────
// `log(key, err)` 收到字段读不出来的原因。对 `all` 来说，同样的信息也在载荷的
// `errors` 里；单函数读会抛异常，所以调用方直接看到错误对象。
async function collect(ip, port, cnc_series, fn, subtype, params, log = () => {}) {
    const focas    = new Focas(ip, port);
    const runModes = cnc_series === '15' ? RUN_MODES_15 : RUN_MODES_16;

    let result;
    try {
        // 放在 try 里：被拒的连接也必须走到 disconnect()，否则 socket 就那么
        // 待着，占着控制器的一个会话槽。
        await focas.connect();
        switch (fn) {
            case 'status_info':    result = await fnStatusInfo(focas, runModes);   break;
            case 'system_info':    result = await fnSystemInfo(focas);             break;
            case 'timers':         result = await fnTimers(focas);                 break;
            case 'program_number': result = await fnProgramNumber(focas);          break;
            case 'part_count':     result = await fnPartCount(focas);              break;
            case 'tool_life':      result = await fnToolLife(focas, log);          break;
            case 'tool_offsets':   result = await fnToolOffsets(focas);            break;
            case 'alarm_messages': result = await fnAlarmMessages(focas, cnc_series); break;
            case 'alarm_status':   result = await fnAlarmStatus(focas, cnc_series);   break;
            case 'pmc_alarms':     result = await fnPmcAlarms(focas);                 break;
            case 'axes_data':      result = await fnAxesData(focas, subtype);      break;
            case 'parameters':     result = await fnParameters(focas, params);     break;
            case 'macro':          result = await fnMacro(focas, params);          break;
            // ── tier-1/2 reads ────────────────────────────────────────────────
            case 'machine_id':     result = await fnMachineId(focas);              break;
            case 'work_zero_offsets':
                result = await fnWorkZeroOffsets(focas, parseInt(focas.sysinfo.axes, 10) || 1);
                break;
            case 'sequence_number': result = await fnSequenceNumber(focas);        break;
            case 'command':        result = await fnCommand(focas, subtype);       break;
            case 'program_memory': result = await fnProgramMemory(focas);          break;
            case 'maintenance':    result = await fnMaintenance(focas);            break;
            case 'block_count':    result = await fnBlockCount(focas);             break;
            case 'calendar':       result = await fnCalendar(focas);               break;
            case 'system_software': result = await fnSystemSoftware(focas);        break;
            case 'pmc_title':      result = await fnPmcTitle(focas);               break;
            case 'status_info2':   result = await fnStatusInfo2(focas, runModes); break;
            case 'pmc_read':       result = await fnPmcRead(focas, params);        break;
            case 'all':
            default:               result = await fnAll(focas, runModes, cnc_series, log); break;
        }
        // 对列表形状的结果做对象展开会把它变成 {"0":..,"1":..}，
        // 所以 alarm_messages 保留数组，把时间戳作为属性挂上去。
        const timestamp = new Date().toISOString();
        result = Array.isArray(result)
            ? Object.assign(result, { timestamp })
            : { ...result, timestamp };
    } finally {
        await focas.disconnect();
    }
    return result;
}

// ── Node-RED 注册 ────────────────────────────────────────────────────
module.exports = function(RED) {

    function FanucConfigNode(config) {
        RED.nodes.createNode(this, config);
        this.host       = config.host       || '192.168.0.100';
        this.port       = parseInt(config.port) || 8193;
        this.cnc_series = config.cnc_series || '16';
    }
    RED.nodes.registerType('fanuc-config', FanucConfigNode);

    function FanucFocasNode(config) {
        RED.nodes.createNode(this, config);
        const node   = this;
        const server = RED.nodes.getNode(config.server);

        if (!server) {
            node.error('No FANUC config node selected');
            return;
        }

        // 轮询在节点内串行化。每次轮询占一个 FOCAS 会话，而控制器一次只允许几个，
        // 所以两条消息并发处理 —— 一次比轮询快的 inject，或多个节点接到一个 inject
        // —— 会让后面的被拒绝。排队会在 inject 堆积时带来延迟，但从不丢消息，
        // 也从不开启第二个会话。
        let queue = Promise.resolve();

        async function poll(msg, send, done) {
            // 允许通过 msg 覆盖 function/subtype/params
            const fn      = msg.function  || config.fn      || 'all';
            const subtype = msg.subtype   || config.subtype || 'feedrate';
            const params  = msg.params    || config.params  || '';

            // 读不出来的字段在载荷里变成 null，原因则进 Node-RED 日志。
            // 这里的 log 是原因唯一的去处之一 —— 没有它，一个 null 就无法与
            // “控制器什么都没说”区分开。
            // （同一个原因也会写进 All Data 载荷的 `errors`；单函数读则直接抛异常。）
            const log = (key, err) => {
                node.warn(`${fn}: ${key} could not be read — ${err && err.message || err}`);
            };

            node.status({ fill:'blue', shape:'dot', text: fn });
            try {
                msg.payload = await collect(server.host, server.port, server.cnc_series,
                                            fn, subtype, params, log);
                node.status({ fill:'green', shape:'dot', text:'ok' });
                send(msg);
                done();
            } catch (err) {
                node.status({ fill:'red', shape:'ring', text: err.message });
                node.error(err.message, msg);
                done(err);
            }
        }

        node.on('input', function(msg, send, done) {
            // poll() 通过 done() 报告且不会 reject，所以调用链不会断；
            // catch 只是防它 try 之外出故障的兵。
            queue = queue.then(() => poll(msg, send, done), () => poll(msg, send, done))
                         .catch(() => {});
        });

        node.on('close', () => node.status({}));
    }
    RED.nodes.registerType('fanuc-focas', FanucFocasNode);
};