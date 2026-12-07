'use strict';
/**
 * tools/verify-pipeline.js — 一次、只读地走完 SPEC → focas.js → fanuc-focas.js 全链路。
 *
 * 目的不是再验一遍解码器（verify-focas-api.js 做那个），而是记录**上层**怎么把
 * FOCAS 的原始读数变成节点载荷：哪一次调用被哪个字段用到、失败怎么降级、errors 怎么长出来。
 *
 * 安全约束（现场是生产机）：
 *   - 每个功能都是一次 `collect()`，也就是一条 TCP 连接、一轮读，没有轮询循环；
 *   - 功能之间串行、间隔 200 ms，不重试；
 *   - 任何一次请求超时/畸形帧都中止整轮，因为 focas.js 届时已销毁 socket；
 *   - 全部是读函数，没有一个写/复位/清空/模式切换。
 *
 * Usage: node tools/verify-pipeline.js [ip] [port]
 */
const path = require('path');
const GAP = 200;
let failures = 0;
const check = (label, ok, detail) => {
    console.log(`${ok ? '  ✔' : '  ✗'} ${label}${detail !== undefined ? `   ${detail}` : ''}`);
    if (!ok) failures++;
};
const h = s => console.log(`\n${'═'.repeat(78)}\n${s}\n${'═'.repeat(78)}`);
const sleep = ms => new Promise(r => setTimeout(r, ms));

const IP   = process.argv[2] || '10.192.233.196';
const PORT = parseInt(process.argv[3] || '8193', 10);

// ── 把 focas.js 的每次调用记下来：这就是 SPEC 落在线上的一层 ────────────────
const { Focas } = require(path.join(__dirname, '..', 'focas.js'));
const calls = [];          // { method, args, ms, ok, shape }
const readers = [
    'statinfo', 'readprognum', 'listprog', 'readparam3', 'readactfeed', 'readactspindlespeed',
    'readalarmcode', 'readalarmstatus', 'readalarmstatus2', 'readpmcalarm', 'readaxes',
    'readmacro', 'readaxiscount', 'readsvmeter', 'readspmeter', 'readtofsinfo', 'readtofs',
    'readtofsr', 'readtlinfo', 'readngrp', 'readusegrpid', 'readgrpinfo4', 'readcncid',
    'readzofsinfo', 'readzofs', 'readzofsall', 'readseqnum', 'readcommand', 'readproginfo',
    'readpm_item', 'readblkcount', 'gettimer', 'statinfo2', 'readpmc', 'readsyssoft3',
    'readpmctitle', 'read2tlifedata', 'readaxisnames', 'readspindlenames',
];
for (const name of readers) {
    const orig = Focas.prototype[name];
    if (typeof orig !== 'function') continue;
    Focas.prototype[name] = async function (...args) {
        const t0 = Date.now();
        try {
            const r = await orig.apply(this, args);
            const shape = Array.isArray(r) ? `array[${r.length}]`
                        : r === null ? 'null'
                        : r === undefined ? 'undefined'
                        : typeof r === 'object' ? `object{${Object.keys(r).slice(0, 6).join(',')}${Object.keys(r).length > 6 ? ',…' : ''}}`
                        : `${typeof r} ${r}`;
            calls.push({ method: name, args: args.filter(a => a !== undefined), ms: Date.now() - t0, ok: true, shape });
            return r;
        } catch (e) {
            calls.push({ method: name, args: args.filter(a => a !== undefined), ms: Date.now() - t0,
                         ok: false, shape: (e && e.message || String(e)).slice(0, 90) });
            throw e;
        }
    };
}

// ── 最小 Node-RED 宿主，驱动**真的** poll 节点 ──────────────────────────
const warnings = [];
const configNode = { host: IP, port: PORT, cnc_series: '16', label: () => `${IP}:${PORT}` };
let pollNode = null;
const RED = {
    nodes: {
        createNode(node) {
            node.on     = (ev, cb) => { node._handlers = Object.assign(node._handlers || {}, { [ev]: cb }); return node; };
            node.status = () => {};
            node.error  = () => {};
            node.warn   = m => warnings.push(m);
            return node;
        },
        registerType(type, ctor) {
            if (type === 'fanuc-focas')
                pollNode = new ctor({ server: 'cfg', fn: 'all', subtype: '', params: '' });
        },
        getNode: () => configNode,
    },
};
require(path.join(__dirname, '..', 'fanuc-focas.js'))(RED);

const poll = (fn, subtype = '', params = '') => new Promise((resolve, reject) => {
    warnings.length = 0;
    pollNode._handlers.input({ function: fn, subtype, params },
        m => resolve(m.payload),
        e => (e ? reject(e) : resolve(null)));
});

const SKIP = /EW_NOOPT|EW_FUNC|EW_NUMBER|EW_ATTRIB|EW_NODLL|EW_PROT|EW_MODE|EW_PARAM/;

(async () => {
    console.log(`pipeline walk → ${IP}:${PORT}`);
    const t00 = Date.now();

    h('1 — SPEC → focas.js → fanuc-focas.js: system_info（连接即握手）');
    calls.length = 0;
    let r = await poll('system_info');
    for (const c of calls) console.log(`  focas.${c.method}(${c.args.join(',')}) → ${c.shape}  ${c.ms}ms`);
    check('cnc_sysinfo 解出 cnctype / series / maxaxis',
          r && /^\s*\d+\s*$/.test(String(r.cnc_type || r.cnctype || '')) ,
          JSON.stringify(r && { cnc_type: r.cnc_type, series: r.series, max_axis: r.max_axes }));
    console.log(`  payload: ${JSON.stringify(r)}`);

    await sleep(GAP);

    h('2 — All Data（一轮读全部字段，这是节点的主路径）');
    calls.length = 0;
    const t0 = Date.now();
    r = await poll('all');
    const elapsed = Date.now() - t0;
    console.log(`  ${calls.length} 次 FOCAS 调用，${elapsed} ms，${warnings.length} 条告警`);
    const errKeys = Object.keys(r.errors || {});
    console.log(`  errors: ${errKeys.length ? JSON.stringify(r.errors) : '(空)'}`);
    check('All Data 每个字段都在（不是 undefined）',
          ['controller', 'machine_state', 'machine_id', 'calendar', 'axes_data', 'tool_life']
              .every(k => r[k] !== undefined),
          Object.keys(r).length + ' 个键');
    check('errors 是加性字段，与字段同处一层', 'errors' in r && typeof r.errors === 'object',
          JSON.stringify(errKeys));
    check('一次干净的轮询没有告警', warnings.length === 0, warnings.slice(0, 2).join(' | '));
    console.log('\n  字段 → 用到的 focas 方法:');
    const byMethod = {};
    for (const c of calls) (byMethod[c.method] = byMethod[c.method] || []).push(c);
    for (const [m, list] of Object.entries(byMethod))
        console.log(`    ${m.padEnd(22)} ${list.length}×   ${list[0].shape.slice(0, 70)}`);

    await sleep(GAP);

    h('3 — 单值函数：tool_offsets（含参数 5001 单位判定）');
    calls.length = 0;
    r = await poll('tool_offsets');
    for (const c of calls.slice(0, 4)) console.log(`  focas.${c.method}(${c.args.join(',')}) → ${c.shape}`);
    console.log(`  …共 ${calls.length} 次调用`);
    console.log(`  ofs_type=${r.ofs_type} memory=${r.memory} use_no=${r.use_no} unit=${JSON.stringify(r.unit)}`);
    console.log(`  unit_source=${JSON.stringify(r.unit_source)}`);
    check('偏置表形状来自 cnc_rdtofsinfo', r.ofs_type !== undefined && r.use_no > 0,
          `${r.memory}, ${r.use_no} offsets`);
    check('单位只有三种可能：mm / inch / ""',
          ['mm', 'inch', ''].includes(r.unit), `unit=${JSON.stringify(r.unit)} from ${r.unit_source}`);
    check('第一个偏置带 label 与 dec', r.offsets && r.offsets[0] && r.offsets[0].values &&
          Object.keys(r.offsets[0].values).length === 4,
          JSON.stringify(r.offsets && r.offsets[0]).slice(0, 140));

    await sleep(GAP);

    h('4 — work_zero_offsets（ALL_AXIS 批读 + 逐轴回退）');
    calls.length = 0;
    r = await poll('work_zero_offsets');
    const zall = calls.filter(c => c.method === 'readzofsall').length;
    const zone = calls.filter(c => c.method === 'readzofs').length;
    console.log(`  readzofsall ${zall}×, readzofs(逐轴) ${zone}×`);
    console.log(`  use_no=${r.use_no}  offsets=${r.offsets.length}  轴数=${r.axis_count}`);
    check('ALL_AXIS 路径生效（逐轴调用远少于偏移×轴）', zall > 0 && zone === 0,
          `all=${zall}, per-axis=${zone}`);
    check('偏移编号从 0 起（0 是外部零点）', r.offsets[0] && r.offsets[0].number === 0,
          `first number=${r.offsets && r.offsets[0] && r.offsets[0].number}`);
    // `values` 是**以轴号为键的对象**（1..axes），不是数组 —— 数组长度永远是
    // axes+1，所以测的是键的集合而不是长度。
    check('每条偏移的轴键恰好是 1..axis_count',
          r.offsets.every(o => {
              const keys = Object.keys(o.values).map(Number).sort((a, b) => a - b);
              return keys.length === r.axis_count && keys[0] === 1 && keys[keys.length - 1] === r.axis_count;
          }),
          `axes=${r.axis_count}, keys of offset 0 = ${JSON.stringify(Object.keys(r.offsets[0].values))}`);

    await sleep(GAP);

    h('5 — tool_life（cnc_rdtlinfo + rdngrp + rdusegrpid + rdgrpinfo4 分页）');
    calls.length = 0;
    r = await poll('tool_life');
    for (const c of calls) console.log(`  focas.${c.method}(${c.args.join(',')}) → ${c.shape}`);
    console.log(`  group_count=${r.group_count} max_group=${r.max_group} using=${r.using_group}` +
                ` next=${r.next_group} selected=${r.selected_group} most_used=${r.most_used_group}`);
    check('组上限与组数来自 cnc_rdtlinfo / cnc_rdngrp',
          r.max_group > 0 && r.group_count > 0 && r.group_count <= r.max_group,
          `group_count=${r.group_count} <= max_group=${r.max_group}`);
    // geometry_z 是一条 `{ offset, value, raw, dec }` 记录（value 是按 dec 的定长字符串），
    // 或者整个 null。null 绝不能被当成 0：一个解不出 Z 的组不能凭空造出一次换刀。
    check('geometry_z 是 {offset,value,raw,dec} 记录或 null',
          r.groups.every(g => g.geometry_z === null ||
              (typeof g.geometry_z === 'object' &&
               typeof g.geometry_z.value === 'string' && /^-?\d+(\.\d+)?$/.test(g.geometry_z.value) &&
               typeof g.geometry_z.raw === 'number' &&
               typeof g.geometry_z.dec === 'number' &&
               typeof g.geometry_z.offset === 'number')),
          JSON.stringify(r.groups.slice(0, 4).map(g => [g.group, g.geometry_z])));
    check('轮询的第一页是 grp_no 1', r.groups[0] && r.groups[0].group === 1,
          `groups=${r.groups.length}`);
    check('usage_percent 是 0..100 或 null', r.groups.every(g =>
          g.usage_percent === null || (g.usage_percent >= 0 && g.usage_percent <= 100)),
          JSON.stringify(r.groups.slice(0, 3).map(g => [g.group, g.usage_percent])));

    await sleep(GAP);

    h('6 — pmc_read（PMC 数据窗口：2/1 命令对 + 字节宽度）');
    calls.length = 0;
    // 语法是 `<area><address>[:byte|word|long]` 或 `<area><address>.<bit>` —— 不是范围。
    r = await poll('pmc_read', '', 'D100:word,D102:byte,R0.0');
    for (const c of calls) console.log(`  focas.${c.method}(${c.args.join(',')}) → ${c.shape}`);
    console.log(`  payload: ${JSON.stringify(r).slice(0, 200)}`);
    check('每个地址一个值对象，bit 规格与 word 规格都解出', r && Array.isArray(r.values) && r.values.length === 3,
          JSON.stringify(r && r.values));
    if (r && r.values) for (const v of r.values)
        console.log(`    ${v.spec.padEnd(10)} ${v.bit !== null ? `bit${v.bit}=${v.value} (byte 0x${v.byte.toString(16)})` : `${v.type}=${v.value} (${v.hex})`}`);

    await sleep(GAP);

    h('7 — 失败降级：一个不被支持的功能不该把轮询打死');
    calls.length = 0;
    try {
        r = await poll('parameters', '', '1320');
        console.log(`  parameters(1320) → ${JSON.stringify(r).slice(0, 160)}`);
        check('单值函数返回参数值而不是抛异常', r && Object.keys(r).length > 0, JSON.stringify(r));
    } catch (e) {
        const msg = e && e.message || String(e);
        if (SKIP.test(msg)) {
            console.log(`  · 该机不支持此参数：${msg.replace(/\s+/g, ' ')}`);
        } else {
            check('parameters 抛出的是可识别的错误', false, msg);
        }
    }

    h('summary');
    console.log(`  总耗时 ${Date.now() - t00} ms，failures=${failures}`);
    console.log(failures === 0 ? '  PASS — SPEC → focas.js → fanuc-focas.js 全链路一致'
                              : `  FAIL — ${failures} 项`);
    process.exit(failures === 0 ? 0 : 1);
})().catch(e => { console.error('\nFATAL:', e && e.stack ? e.stack : e); process.exit(1); });
