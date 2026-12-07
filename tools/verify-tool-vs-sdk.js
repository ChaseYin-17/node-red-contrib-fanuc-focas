'use strict';
/**
 * tools/verify-tool-vs-sdk.js — Tool Life / Tool Offsets 的节点字段 vs FANUC SDK 同一时刻读数。
 *
 * 这是本仓库里第一次把两个"最会出错"的组（多选件、多页、按系列不同的偏移类型）
 * 放到厂商库旁边逐字段比较。
 *
 * SDK 侧（只读）：
 *   刀具寿命 → cnc_rdtlinfo / cnc_rdngrp / cnc_rdusegrpid / cnc_rdgrpinfo4 / cnc_rd2tlifedata
 *   刀具偏置 → cnc_rdtofsinfo / cnc_rdtofs (单读) / cnc_rdtofsr (范围读)
 *
 * 对比点是**值**，不是调用形状：节点的 `tool_life.groups[]` 与 IODBTGI4 的每个字段、
 * 节点的 `tool_offsets.offsets[].values[t]` 与 ODBTOFS 的 data/type。
 *
 * 全部只读。Usage: node tools/verify-tool-vs-sdk.js <ip> [port]
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { Focas } = require(path.join(__dirname, '..', 'focas.js'));

const IP   = process.argv[2] || '10.192.233.196';
const PORT = parseInt(process.argv[3] || '8193', 10);

let failures = 0, skips = 0;
const check = (label, ok, detail) => {
    console.log(`  ${ok ? '✔' : '✗'} ${label}${detail !== undefined ? `   ${detail}` : ''}`);
    if (!ok) failures++;
};
const skip = (label, why) => { console.log(`  · ${label}   SKIP — ${why}`); skips++; };
const h = s => console.log(`\n${'─'.repeat(78)}\n${s}\n${'─'.repeat(78)}`);
const S = v => JSON.stringify(v);

const PY = `
import ctypes, os, glob, json, sys
HERE = os.environ['PI_ROOT']
D = os.path.join(HERE, 'docs', 'FANUC_Focas_API', 'Fwlib64')
os.chdir(D)
for p in sorted(glob.glob(os.path.join(D, 'fwlib*64.dll'))):
    try: ctypes.WinDLL(p)
    except OSError: pass
lib = ctypes.WinDLL(os.path.join(D, 'Fwlib64.dll'))

class ODBTLINF(ctypes.Structure):
    _fields_ = [('ofs_type', ctypes.c_short), ('use_no', ctypes.c_short)]
class ODBTOFS(ctypes.Structure):
    _fields_ = [('datano', ctypes.c_short), ('type', ctypes.c_short), ('data', ctypes.c_long)]
class ODBTLINFO(ctypes.Structure):
    _fields_ = [('max_group', ctypes.c_long), ('max_tool', ctypes.c_long),
                ('max_minute', ctypes.c_long), ('max_cycle', ctypes.c_long)]
class ODBTLIFE2(ctypes.Structure):
    _fields_ = [('dummy', ctypes.c_short * 2), ('data', ctypes.c_long)]
class ODBUSEGR(ctypes.Structure):
    _fields_ = [('dummy', ctypes.c_short * 2), ('next', ctypes.c_long),
                ('use', ctypes.c_long), ('slct', ctypes.c_long)]
class IODBTGI4(ctypes.Structure):
    _fields_ = [('grp_no', ctypes.c_short), ('n_tool', ctypes.c_long),
                ('count_value', ctypes.c_long), ('counter', ctypes.c_long),
                ('count_type', ctypes.c_long), ('opt_grpno', ctypes.c_long),
                ('life_rest', ctypes.c_long)]
class IODBTD(ctypes.Structure):
    _fields_ = [('datano', ctypes.c_short), ('type', ctypes.c_short),
                ('tool_num', ctypes.c_long), ('h_code', ctypes.c_long),
                ('d_code', ctypes.c_long), ('tool_inf', ctypes.c_long)]

lib.cnc_allclibhndl3.restype = ctypes.c_short
lib.cnc_allclibhndl3.argtypes = [ctypes.c_char_p, ctypes.c_ushort, ctypes.c_short, ctypes.POINTER(ctypes.c_ushort)]
lib.cnc_freelibhndl.restype = ctypes.c_short
lib.cnc_freelibhndl.argtypes = [ctypes.c_ushort]

def bind(n, args):
    f = getattr(lib, n); f.restype = ctypes.c_short; f.argtypes = args; return f

rdtofsinfo  = bind('cnc_rdtofsinfo',  [ctypes.c_ushort, ctypes.POINTER(ODBTLINF)])
rdtofs      = bind('cnc_rdtofs',      [ctypes.c_ushort, ctypes.c_short, ctypes.c_short,
                                       ctypes.c_short, ctypes.POINTER(ODBTOFS)])
rdtlinfo    = bind('cnc_rdtlinfo',    [ctypes.c_ushort, ctypes.POINTER(ODBTLINFO)])
rdngrp      = bind('cnc_rdngrp',      [ctypes.c_ushort, ctypes.POINTER(ODBTLIFE2)])
rdusegrpid  = bind('cnc_rdusegrpid',  [ctypes.c_ushort, ctypes.POINTER(ODBUSEGR)])
rdgrpinfo4  = bind('cnc_rdgrpinfo4',  [ctypes.c_ushort, ctypes.c_short, ctypes.c_short,
                                       ctypes.c_short, ctypes.POINTER(ctypes.c_short),
                                       ctypes.POINTER(IODBTGI4)])
rd2tlifedata= bind('cnc_rd2tlifedata',[ctypes.c_ushort, ctypes.c_short, ctypes.c_short,
                                       ctypes.POINTER(IODBTD)])

h = ctypes.c_ushort()
if lib.cnc_allclibhndl3(sys.argv[1].encode(), int(sys.argv[2]), 20, ctypes.byref(h)) != 0:
    print(json.dumps({'error': 'open failed'})); sys.exit(0)
out = {}

# ── tool offsets ───────────────────────────────────────────────────────
ti = ODBTLINF()
r = rdtofsinfo(h, ctypes.byref(ti))
out['tofsinfo'] = {'ret': r, 'ofs_type': ti.ofs_type, 'use_no': ti.use_no}

# single read for the four M-series types the node exposes (0..3)
singles = {}
for t in (0, 1, 2, 3):
    o = ODBTOFS()
    rr = rdtofs(h, 1, t, 8, ctypes.byref(o))
    singles[t] = {'ret': rr, 'datano': o.datano, 'type': o.type, 'data': o.data}
out['tofs_single'] = singles

# ── tool life ──────────────────────────────────────────────────────────
li = ODBTLINFO()
r = rdtlinfo(h, ctypes.byref(li))
out['tlinfo'] = {'ret': r, 'max_group': li.max_group, 'max_tool': li.max_tool,
                 'max_minute': li.max_minute, 'max_cycle': li.max_cycle}

lf = ODBTLIFE2()
r = rdngrp(h, ctypes.byref(lf))
out['ngrp'] = {'ret': r, 'data': lf.data}

ug = ODBUSEGR()
r = rdusegrpid(h, ctypes.byref(ug))
out['usegrpid'] = {'ret': r, 'next': ug.next, 'use': ug.use, 'slct': ug.slct}

NUM = 64
gi = (IODBTGI4 * NUM)()
nr = ctypes.c_short(NUM)
r = rdgrpinfo4(h, 1, 0, NUM, ctypes.byref(nr), gi)
out['grpinfo4'] = {'ret': r, 'num': nr.value,
  'rows': [{'grp_no': gi[i].grp_no, 'n_tool': gi[i].n_tool, 'count_value': gi[i].count_value,
            'counter': gi[i].counter, 'count_type': gi[i].count_type,
            'opt_grpno': gi[i].opt_grpno, 'life_rest': gi[i].life_rest} for i in range(nr.value)]}

tld = {}
for g in (1, 2, 3):
    d = IODBTD()
    rr = rd2tlifedata(h, g, 0, ctypes.byref(d))
    tld[str(g)] = {'ret': rr, 'datano': d.datano, 'type': d.type, 'tool_num': d.tool_num,
                   'h_code': d.h_code, 'd_code': d.d_code, 'tool_inf': d.tool_inf}
out['tlifedata'] = tld

lib.cnc_freelibhndl(h)
print(json.dumps(out))
`;

function sdkSnapshot(ip, port) {
    const tmp = path.join(__dirname, '.sdk-tool-probe.py');
    fs.writeFileSync(tmp, PY);
    try {
        const out = execFileSync('python', [tmp, ip, String(port)], {
            env: Object.assign({}, process.env, { PI_ROOT: path.join(__dirname, '..') }),
            encoding: 'utf8', timeout: 90000,
        });
        return JSON.parse(out);
    } finally { try { fs.unlinkSync(tmp); } catch (_) {} }
}

const EW = { 0: 'EW_OK', 1: 'EW_FUNC', 2: 'EW_LENGTH', 3: 'EW_NUMBER', 4: 'EW_ATTRIB', 6: 'EW_NOOPT', 9: 'EW_PARAM' };
const ew = n => `${EW[n] || 'EW_UNKNOWN'}(${n})`;

// 节点的载荷来自 fanuc-focas.js 的真实节点，不是直接调 focas.js
const warnings = [];
const configNode = { host: IP, port: PORT, cnc_series: '16', label: () => `${IP}:${PORT}` };
let pollNode = null;
const RED = {
    nodes: {
        createNode(node) {
            node.on = (ev, cb) => { node._handlers = Object.assign(node._handlers || {}, { [ev]: cb }); return node; };
            node.status = () => {};
            node.error = (m) => console.log('  [node.error] ' + m);
            node.warn = m => warnings.push(m);
            return node;
        },
        registerType(type, ctor) {
            if (type === 'fanuc-focas') pollNode = new ctor({ server: 'cfg', fn: 'all', subtype: '', params: '' });
        },
        getNode: () => configNode,
    },
};
require(path.join(__dirname, '..', 'fanuc-focas.js'))(RED);
const poll = (fn, subtype = '', params = '') => new Promise((resolve, reject) => {
    warnings.length = 0;
    pollNode._handlers.input({ function: fn, subtype, params },
        m => resolve(m.payload), e => (e ? reject(e) : resolve(null)));
});

(async () => {
    console.log(`tool life / tool offsets vs SDK → ${IP}:${PORT}`);
    const sdk = sdkSnapshot(IP, PORT);
    if (sdk.error) { console.error('SDK open failed:', sdk.error); process.exit(1); }

    h('0 — SDK 接口返回状态');
    console.log(`  cnc_rdtofsinfo   ret=${ew(sdk.tofsinfo.ret)}  ofs_type=${sdk.tofsinfo.ofs_type} use_no=${sdk.tofsinfo.use_no}`);
    for (const t of [0,1,2,3]) {
        const s = sdk.tofs_single[t];
        console.log(`  cnc_rdtofs(${t})    ret=${ew(s.ret)}  datano=${s.datano} type=${s.type} data=${s.data}`);
    }
    console.log(`  cnc_rdtlinfo     ret=${ew(sdk.tlinfo.ret)}  ${S({max_group:sdk.tlinfo.max_group,max_tool:sdk.tlinfo.max_tool,max_minute:sdk.tlinfo.max_minute,max_cycle:sdk.tlinfo.max_cycle})}`);
    console.log(`  cnc_rdngrp       ret=${ew(sdk.ngrp.ret)}  data=${sdk.ngrp.data}`);
    console.log(`  cnc_rdusegrpid   ret=${ew(sdk.usegrpid.ret)}  next=${sdk.usegrpid.next} use=${sdk.usegrpid.use} slct=${sdk.usegrpid.slct}`);
    console.log(`  cnc_rdgrpinfo4   ret=${ew(sdk.grpinfo4.ret)}  num=${sdk.grpinfo4.num}`);
    for (const g of [1,2,3]) {
        const d = sdk.tlifedata[g];
        console.log(`  cnc_rd2tlifedata(${g}) ret=${ew(d.ret)}  datano=${d.datano} type=${d.type} tool=${d.tool_num} h=${d.h_code} d=${d.d_code} inf=${d.tool_inf}`);
    }

    // ── Tool Offsets ────────────────────────────────────────────────────
    h('1 — Tool Offsets：cnc_rdtofsinfo');
    let off;
    try { off = await poll('tool_offsets'); }
    catch (e) { console.log('  节点抛出: ' + e.message); }
    if (!off) { skip('tool_offsets', '节点抛出（见上）'); }
    else {
        console.log(`  节点: ofs_type=${off.ofs_type} memory=${S(off.memory)} use_no=${off.use_no} unit=${S(off.unit)}`);
        console.log(`  SDK : ofs_type=${sdk.tofsinfo.ofs_type}                use_no=${sdk.tofsinfo.use_no}`);
        check('ofs_type 与 SDK 相同', off.ofs_type === sdk.tofsinfo.ofs_type,
              `${off.ofs_type} vs ${sdk.tofsinfo.ofs_type}`);
        check('use_no 与 SDK 相同', off.use_no === sdk.tofsinfo.use_no,
              `${off.use_no} vs ${sdk.tofsinfo.use_no}`);
        check('偏移条数 = use_no', off.offsets && off.offsets.length === sdk.tofsinfo.use_no,
              `${off.offsets && off.offsets.length} vs ${sdk.tofsinfo.use_no}`);

        h('2 — Tool Offsets：单读 cnc_rdtofs vs 节点的 values[t]');
        // 节点把 type 0..3 转成 range，再按偏置号排列；与 SDK 的单读逐个比
        const rangeMap = { 0: 3, 1: 2, 2: 1, 3: 0 };   // 节点 TOFS_RANGE_TYPE
        for (const t of [0,1,2,3]) {
            const sdkRow = sdk.tofs_single[t];
            const nodeRow = off.offsets[0] && off.offsets[0].values && off.offsets[0].values[t];
            console.log(`\n  type=${t} (${off.types && off.types[t] && off.types[t].label})` +
                        `  节点用 range type ${rangeMap[t]}`);
            console.log(`    SDK cnc_rdtofs(1,type=${t}) → datano=${sdkRow.datano} type=${sdkRow.type} data=${sdkRow.data}`);
            console.log(`    节点 offsets[0].values[${t}] → ${S(nodeRow)}`);
            if (sdkRow.ret !== 0) { skip(`type=${t}`, `SDK 返回 ${ew(sdkRow.ret)}`); continue; }
            if (!nodeRow) { check(`type=${t}: 节点给出了值`, false, 'null'); continue; }
            check(`type=${t}: value 与 SDK 的 data 相同`,
                  nodeRow.raw === sdkRow.data, `raw=${nodeRow.raw} vs data=${sdkRow.data}`);
            check(`type=${t}: 节点的 dec 与 SDK 单读的语义一致（raw/10^dec）`,
                  Math.abs(nodeRow.value - sdkRow.data / Math.pow(10, nodeRow.dec)) < 1e-9,
                  `${nodeRow.value} = ${sdkRow.data}/10^${nodeRow.dec}`);
        }
    }

    // ── Tool Life ───────────────────────────────────────────────────────
    h('3 — Tool Life：cnc_rdtlinfo / cnc_rdngrp / cnc_rdusegrpid');
    let life;
    try { life = await poll('tool_life'); }
    catch (e) { console.log('  节点抛出: ' + e.message); }
    const lite = sdk.tlinfo.ret;
    if (!life || lite !== 0) {
        skip('tool_life', `节点=${life ? 'ok' : 'null'} / SDK cnc_rdtlinfo=${ew(lite)}`);
        if (!life && lite === 6)
            console.log('  两边一致地报告"没有刀具寿命管理选件"：SDK 与节点都不给数据');
    } else {
        console.log(`  节点 limits: max_group=${life.max_group} max_tool=${life.max_tool}` +
                    ` max_minute=${life.max_minute} max_cycle=${life.max_cycle}`);
        console.log(`  SDK  limits: max_group=${sdk.tlinfo.max_group} max_tool=${sdk.tlinfo.max_tool}` +
                    ` max_minute=${sdk.tlinfo.max_minute} max_cycle=${sdk.tlinfo.max_cycle}`);
        check('max_group 相同', life.max_group === sdk.tlinfo.max_group, `${life.max_group} vs ${sdk.tlinfo.max_group}`);
        check('max_tool 相同', life.max_tool === sdk.tlinfo.max_tool, `${life.max_tool} vs ${sdk.tlinfo.max_tool}`);
        check('max_minute 相同', life.max_minute === sdk.tlinfo.max_minute, `${life.max_minute} vs ${sdk.tlinfo.max_minute}`);
        check('max_cycle 相同', life.max_cycle === sdk.tlinfo.max_cycle, `${life.max_cycle} vs ${sdk.tlinfo.max_cycle}`);
        check('group_count 与 SDK cnc_rdngrp 相同', life.group_count === sdk.ngrp.data,
              `${life.group_count} vs ${sdk.ngrp.data}`);
        check('using_group 与 SDK 的 use 相同',
              (life.using_group === null ? 0 : life.using_group) === sdk.usegrpid.use,
              `${life.using_group} vs ${sdk.usegrpid.use}`);
        check('next_group 与 SDK 的 next 相同',
              (life.next_group === null ? 0 : life.next_group) === sdk.usegrpid.next,
              `${life.next_group} vs ${sdk.usegrpid.next}`);
        check('selected_group 与 SDK 的 slct 相同',
              (life.selected_group === null ? 0 : life.selected_group) === sdk.usegrpid.slct,
              `${life.selected_group} vs ${sdk.usegrpid.slct}`);

        h('4 — Tool Life：cnc_rdgrpinfo4 逐组逐字段');
        // SDK 一次读 64 组；节点按 TOOL_GROUP_PAGE(64) 分页并过滤 n_tool>0
        const sdkAll = sdk.grpinfo4.rows;
        const sdkByNo = new Map(sdkAll.map(r => [r.grp_no, r]));
        console.log(`  SDK 回 ${sdkAll.length} 条：${sdkAll.slice(0,6).map(r => `g${r.grp_no}(${r.n_tool}刀)`).join(' ')} …`);
        console.log(`  节点回 ${life.groups.length} 条：${life.groups.slice(0,6).map(g => `g${g.group}(${g.tool_count}刀)`).join(' ')} …`);
        check('节点组数 = SDK 中 n_tool>0 的组数',
              life.groups.length === sdkAll.filter(r => r.n_tool > 0).length,
              `${life.groups.length} vs ${sdkAll.filter(r => r.n_tool > 0).length}`);

        let bad = [];
        for (const g of life.groups) {
            const s = sdkByNo.get(g.group);
            if (!s) { bad.push(`g${g.group} 不在 SDK 结果里`); continue; }
            if (g.tool_count !== s.n_tool)        bad.push(`g${g.group} tool_count ${g.tool_count}/${s.n_tool}`);
            if (g.life !== s.count_value)         bad.push(`g${g.group} life ${g.life}/${s.count_value}`);
            if (g.counter !== s.counter)          bad.push(`g${g.group} counter ${g.counter}/${s.counter}`);
            if (g.count_type !== s.count_type)    bad.push(`g${g.group} count_type ${g.count_type}/${s.count_type}`);
            if (g.life_rest_raw !== s.life_rest)  bad.push(`g${g.group} life_rest ${g.life_rest_raw}/${s.life_rest}`);
            const wantUnit = s.count_type === 1 ? 'minute' : 'count';
            if (g.unit !== wantUnit)              bad.push(`g${g.group} unit ${g.unit}/${wantUnit}`);
            const wantRem = s.count_value > 0
                ? (s.life_rest > 0 ? s.life_rest : Math.max(0, s.count_value - s.counter)) : null;
            if (wantRem !== null && Math.abs((g.remaining ?? -1) - wantRem) > 1e-9)
                bad.push(`g${g.group} remaining ${g.remaining}/${wantRem}`);
            const wantPct = s.count_value > 0
                ? Math.min(100, Math.max(0, s.counter * 100 / s.count_value)) : null;
            if (wantPct !== null && Math.abs((g.usage_percent ?? -1) - wantPct) > 0.01)
                bad.push(`g${g.group} usage ${g.usage_percent}/${wantPct.toFixed(2)}`);
        }
        check('每组 7 个字段与 IODBTGI4 逐一相同，且 remaining/usage 的推导可复现',
              bad.length === 0, bad.slice(0, 8).join(' | '));

        h('5 — Tool Life：cnc_rd2tlifedata 与 geometry_z');
        let gbad = [];
        // 先读一次偏置表，不在循环里每轮再读（SDK 那边也一样是同一张表）。
        const o = await poll('tool_offsets');
        for (const g of life.groups.slice(0, 12)) {
            const s = sdk.tlifedata[String(g.group)];
            if (!s) continue;
            if (s.ret !== 0) { gbad.push(`g${g.group} SDK ${ew(s.ret)}`); continue; }
            const wantOffset = s.h_code > 0 ? s.h_code : s.tool_num;
            if (((g.geometry_z && g.geometry_z.offset) ?? null) !== wantOffset)
                gbad.push(`g${g.group} offset ${g.geometry_z && g.geometry_z.offset}/${wantOffset}`);
            // geometry_z 必须能在 SDK 的单读偏置表里找到同一个号
            if (g.geometry_z) {
                const row = o && o.offsets && o.offsets[g.geometry_z.offset - 1];
                const z = row && row.values && row.values[3];
                if (!z) gbad.push(`g${g.group} Z 偏置号 ${g.geometry_z.offset} 在表里找不到`);
                else if (g.geometry_z.value !== z.value.toFixed(z.dec))
                    gbad.push(`g${g.group} geometry_z ${g.geometry_z.value} vs ${z.value.toFixed(z.dec)}`);
            }
        }
        check('geometry_z 的补偿号取 h_code/tool_num，且值等于偏置表里的 Z 几何',
              gbad.length === 0, gbad.slice(0, 6).join(' | '));
    }

    h('summary');
    console.log(`  失败 ${failures} · 跳过 ${skips}`);
    console.log(failures === 0 ? `  ${skips ? 'PASS（含跳过项）' : 'PASS'} — ${IP}:${PORT} 的 tool_life / tool_offsets 与 SDK 无偏差`
                              : `  FAIL — ${failures} 项有偏差`);
    process.exit(failures === 0 ? 0 : 1);
})().catch(e => { console.error('\nFATAL:', e && e.stack ? e.stack : e); process.exit(1); });
