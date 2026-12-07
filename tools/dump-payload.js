'use strict';
/**
 * tools/dump-payload.js — 把 fanuc-focas.js 的每个功能输出成 JSON，写到 logs/ 下。
 *
 * 这不是验值的脚本（那些是 verify-*），这是**抓样本**：用真实的 poll 节点、真实的
 * 连接，把每个功能的一次输出原样落盘，供对比/回归/交接用。
 *
 * 每个功能一条连接、串行、间隔 200 ms、不重试、全部只读。断开与下一次连接之间留出
 * 时间，避免占住控制器的会话槽。
 *
 * 输出：
 *   logs/<ip>-payloads-<timestamp>.json   每个功能一份载荷（含 path / max_path）
 *   logs/<ip>-payloads-<timestamp>.log    过程中的告警与失败原因
 *
 * Usage: node tools/dump-payload.js <ip> [port] [path|all]
 */
const fs = require('fs');
const path = require('path');

const IP   = process.argv[2] || '10.192.233.196';
const PORT = parseInt(process.argv[3] || '8193', 10);
// 第 4 个参数是路径：数字，或 `all`（遍历控制器报的每一路径）。默认 1。
const PATH = process.argv[4] || '1';
const GAP  = 200;

const LOG_DIR = path.join(__dirname, '..', 'logs');
fs.mkdirSync(LOG_DIR, { recursive: true });

// ── 最小 Node-RED 宿主，驱动真的 poll 节点 ──────────────────────────────
const warnings = [];
const errors = [];
const configNode = { host: IP, port: PORT, path: PATH, cnc_series: '16', label: () => `${IP}:${PORT}` };
let pollNode = null;
const RED = {
    nodes: {
        createNode(node) {
            node.on     = (ev, cb) => { node._handlers = Object.assign(node._handlers || {}, { [ev]: cb }); return node; };
            node.status = () => {};
            node.error  = m => errors.push(String(m));
            node.warn   = m => warnings.push(String(m));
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
    warnings.length = 0; errors.length = 0;
    pollNode._handlers.input({ function: fn, subtype, params },
        m => resolve(m.payload), e => (e ? reject(e) : resolve(null)));
});
const sleep = ms => new Promise(r => setTimeout(r, ms));

// 每个功能一次。subtype/params 是那些需要它们的。
const CASES = [
    ['all',                  '', ''],
    ['system_info',          '', ''],
    ['status_info',          '', ''],
    ['status_info2',         '', ''],
    ['program_number',       '', ''],
    ['part_count',           '', ''],
    ['timers',               '', ''],
    ['calendar',             '', ''],
    ['machine_id',           '', ''],
    ['sequence_number',      '', ''],
    ['command',              'modal', ''],
    ['command',              'commanded', ''],
    ['program_memory',       '', ''],
    ['maintenance',          '', ''],
    ['block_count',          '', ''],
    ['alarm_messages',       '', ''],
    ['alarm_status',         '', ''],
    ['pmc_alarms',           '', ''],
    ['tool_life',            '', ''],
    ['tool_offsets',         '', ''],
    ['work_zero_offsets',    '', ''],
    ['system_software',      '', ''],
    ['pmc_title',            '', ''],
    ['parameters',           '', '1320,1825,1020,5001'],
    ['macro',                '', '100,101,102'],
    ['axes_data',            'abs_pos', ''],
    ['axes_data',            'machine_pos', ''],
    ['axes_data',            'rel_pos', ''],
    ['axes_data',            'dist_to_go', ''],
    ['axes_data',            'feedrate', ''],
    ['axes_data',            'spindle_speed', ''],
    ['axes_data',            'servo_load', ''],
    ['axes_data',            'servo_current', ''],
    ['axes_data',            'spindle_load', ''],
    ['pmc_read',             '', 'D100:word,R0.0,K10:word'],
];

(async () => {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const tag   = PATH === 'all' ? 'allpaths' : `path${PATH}`;
    const base  = path.join(LOG_DIR, `${IP.replace(/\./g, '_')}-${tag}-${stamp}`);
    const jsonPath = `${base}.json`;
    const logPath  = `${base}.log`;

    const logLines = [];
    const emit = s => { console.log(s); logLines.push(s); };

    emit(`# fanuc-focas payload dump`);
    emit(`# target   ${IP}:${PORT}`);
    emit(`# path     ${PATH}`);
    emit(`# started  ${new Date().toISOString()}`);
    emit(`# cases    ${CASES.length}`);
    emit('');

    const out = { target: `${IP}:${PORT}`, path: PATH, started_at: new Date().toISOString(),
                  port: PORT, cases: {} };

    for (const [fn, subtype, params] of CASES) {
        const label = [fn, subtype, params].filter(Boolean).join(' ');
        emit(`\n===== ${label} =====`);
        let payload = null, failure = null;
        try {
            payload = await poll(fn, subtype, params);
        } catch (e) {
            failure = (e && e.message) || String(e);
        }
        const entry = {
            function: fn,
            subtype: subtype || null,
            params: params || null,
            ok: failure === null,
            warnings: warnings.slice(),
            errors: errors.slice(),
        };
        if (failure) { entry.failure = failure; emit(`  FAILED: ${failure}`); }
        else {
            entry.payload = payload;
            emit(`  ok   ${summarize(payload)}`);
            // payload 里的 errors 对象是"哪些字段降级了"，单独列出来方便看
            if (payload && typeof payload === 'object' && !Array.isArray(payload) && payload.errors) {
                const keys = Object.keys(payload.errors);
                emit(`  errors: ${keys.length ? keys.map(k => `${k}=${payload.errors[k].name || payload.errors[k].code || '?'}`).join(' ') : '(empty)'}`);
            }
        }
        for (const w of entry.warnings) emit(`  warn: ${w}`);
        out.cases[label] = entry;
        await sleep(GAP);
    }

    out.finished_at = new Date().toISOString();
    fs.writeFileSync(jsonPath, JSON.stringify(out, null, 2), 'utf8');
    fs.writeFileSync(logPath, logLines.join('\n') + '\n', 'utf8');

    console.log(`\nwrote ${jsonPath}`);
    console.log(`wrote ${logPath}`);
})().catch(e => { console.error('\nFATAL:', e && e.stack ? e.stack : e); process.exit(1); });

// 一行概览：形状 + 关键字段，日志里看这个就够，细节在 JSON 里。
function summarize(p) {
    if (p === null || p === undefined) return String(p);
    // path=all 的形状：{ meta, device, paths:[…] }
    if (typeof p === 'object' && !Array.isArray(p) && p.device && Array.isArray(p.paths)) {
        const dk = Object.keys(p.device);
        return `paths[${p.paths.length}] meta{${Object.keys(p.meta || {}).join(',')}} device{${dk.join(',')}}` +
               (p.device_mismatch ? ` MISMATCH ${p.device_mismatch.join(',')}` : '');
    }
    if (Array.isArray(p)) {
        const n = p.length;
        if (!n) return 'array[0]';
        const first = p[0];
        return `array[${n}] first=${typeof first === 'object' ? JSON.stringify(first).slice(0, 90) : first}`;
    }
    if (typeof p !== 'object') return `${typeof p} ${p}`;
    const keys = Object.keys(p).filter(k => k !== 'timestamp' && k !== 'path' && k !== 'max_path');
    const s = JSON.stringify(Object.fromEntries(keys.slice(0, 5).map(k => [k, p[k]])));
    return `object{${keys.join(',')}}` + (s.length > 110 ? ` ${s.slice(0, 110)}…` : ` ${s}`);
}
