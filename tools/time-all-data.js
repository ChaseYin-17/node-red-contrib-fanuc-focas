'use strict';
/**
 * tools/time-all-data.js — 计量一次 `All Data` 轮询的耗时，并把载荷与记录写进 logs/。
 *
 * 计量口径：
 *   wall_ms        — 从调用 poll 到拿回 payload（真实一次轮询的墙钟时间）
 *   sum_reader_ms  — 所有 FOCAS reader 的耗时之和（约等于 wall，差额是节点层开销）
 *   per_reader     — 每个 reader 被调用几次、共花多久
 *
 * 为什么要按 reader 计量：一次 All Data 是几十次 FOCAS 往返，只看总时间无法判断
 * 慢在哪个读；分项能直接指出"是不是 readtofsr / readparam3 这类多次往返把时间吃掉"。
 *
 * 安全：每个轮询一条连接、串行、不重试、全只读。多次采样之间留间隔，避免压住会话槽。
 *
 * Usage: node tools/time-all-data.js <ip> [port] [path|all] [runs]
 */
const fs = require('fs');
const path = require('path');
const { Focas } = require(path.join(__dirname, '..', 'focas.js'));

const IP   = process.argv[2] || '10.192.233.93';
const PORT = parseInt(process.argv[3] || '8193', 10);
const PATHA = process.argv[4] || 'all';
const RUNS = Math.max(1, parseInt(process.argv[5] || '3', 10));
const GAP  = 1000;

const LOG_DIR = path.join(__dirname, '..', 'logs');
fs.mkdirSync(LOG_DIR, { recursive: true });

// ── 给每个 reader 打点 ──────────────────────────────────────────────────
const READERS = [
    'statinfo', 'readprognum', 'listprog', 'readparam3', 'readactfeed', 'readactspindlespeed',
    'readalarmcode', 'readalarmstatus', 'readalarmstatus2', 'readpmcalarm', 'readaxes',
    'readmacro', 'readaxiscount', 'readsvmeter', 'readspmeter', 'readtofsinfo', 'readtofs',
    'readtofsr', 'readtlinfo', 'readngrp', 'readusegrpid', 'readgrpinfo4', 'readcncid',
    'readzofsinfo', 'readzofs', 'readzofsall', 'readseqnum', 'readcommand', 'readproginfo',
    'readpm_item', 'readblkcount', 'gettimer', 'statinfo2', 'readpmc', 'readsyssoft3',
    'readpmctitle', 'read2tlifedata', 'readaxisnames', 'readspindlenames',
];
const metrics = { counts: {}, ms: {}, sum: 0, calls: 0 };
const resetMetrics = () => { metrics.counts = {}; metrics.ms = {}; metrics.sum = 0; metrics.calls = 0; };

for (const n of READERS) {
    const orig = Focas.prototype[n];
    if (typeof orig !== 'function') continue;
    Focas.prototype[n] = async function (...args) {
        const t0 = Date.now();
        try { return await orig.apply(this, args); }
        finally {
            const d = Date.now() - t0;
            metrics.counts[n] = (metrics.counts[n] || 0) + 1;
            metrics.ms[n]     = (metrics.ms[n] || 0) + d;
            metrics.sum += d;
            metrics.calls += 1;
        }
    };
}

// ── 最小 Node-RED 宿主 ───────────────────────────────────────────────────
let pollNode = null;
const cfg = { host: IP, port: PORT, path: PATHA, cnc_series: '16', label: () => `${IP}:${PORT}` };
const RED = {
    nodes: {
        createNode(node) {
            node.on     = (ev, cb) => { node._handlers = Object.assign(node._handlers || {}, { [ev]: cb }); return node; };
            node.status = () => {};
            node.error  = () => {};
            node.warn   = () => {};
            return node;
        },
        registerType(type, ctor) {
            if (type === 'fanuc-focas')
                pollNode = new ctor({ server: 'cfg', fn: 'all', subtype: '', params: '' });
        },
        getNode: () => cfg,
    },
};
require(path.join(__dirname, '..', 'fanuc-focas.js'))(RED);

const poll = () => new Promise((resolve, reject) => {
    pollNode._handlers.input({ function: 'all' },
        m => resolve(m.payload), e => (e ? reject(e) : resolve(null)));
});
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const tag   = PATHA === 'all' ? 'allpaths' : `path${PATHA}`;
    const base  = path.join(LOG_DIR, `${IP.replace(/\./g, '_')}-all-data-timing-${tag}-${stamp}`);
    const jsonPath = `${base}.json`;
    const logPath  = `${base}.log`;

    const lines = [];
    const emit = s => { console.log(s); lines.push(s); };

    emit(`# All Data timing`);
    emit(`# target   ${IP}:${PORT}`);
    emit(`# path     ${PATHA}`);
    emit(`# runs     ${RUNS}`);
    emit(`# started  ${new Date().toISOString()}`);
    emit('');

    const runs = [];
    for (let i = 0; i < RUNS; i++) {
        resetMetrics();
        const t0 = Date.now();
        let payload = null, failure = null;
        try { payload = await poll(); }
        catch (e) { failure = (e && e.message) || String(e); }
        const wall = Date.now() - t0;

        const run = {
            run: i + 1,
            wall_ms: wall,
            sum_reader_ms: metrics.sum,
            reader_calls: metrics.calls,
            overhead_ms: wall - metrics.sum,
            per_reader: Object.fromEntries(
                Object.keys(metrics.counts).sort().map(n =>
                    [n, { calls: metrics.counts[n], total_ms: metrics.ms[n],
                          avg_ms: +(metrics.ms[n] / metrics.counts[n]).toFixed(1) }])),
            ok: failure === null,
        };
        if (failure) run.failure = failure;
        else {
            run.payload_summary = summarize(payload);
            run.payload = payload;
        }
        runs.push(run);

        emit(`run ${i + 1}: wall=${wall} ms  readers=${metrics.sum} ms (${metrics.calls} calls)` +
             `  overhead=${wall - metrics.sum} ms` + (failure ? `  FAILED: ${failure}` : ''));
        if (!failure) {
            emit(`  ${summarize(payload)}`);
            const slow = Object.entries(run.per_reader)
                .sort((a, b) => b[1].total_ms - a[1].total_ms).slice(0, 6);
            emit('  slowest readers: ' + slow.map(([n, v]) => `${n}=${v.total_ms}ms/${v.calls}×`).join('  '));
        }
        if (i + 1 < RUNS) await sleep(GAP);
    }

    const walls = runs.map(r => r.wall_ms).filter((_, i) => runs[i].ok);
    const summary = walls.length ? {
        runs_ok: walls.length,
        min_ms: Math.min(...walls),
        max_ms: Math.max(...walls),
        avg_ms: +(walls.reduce((a, b) => a + b, 0) / walls.length).toFixed(0),
        median_ms: walls.slice().sort((a, b) => a - b)[Math.floor(walls.length / 2)],
    } : { runs_ok: 0 };

    // 各 reader 在多次运行里的平均耗时（只统计成功的运行）
    const agg = {};
    for (const r of runs) {
        if (!r.ok) continue;
        for (const [n, v] of Object.entries(r.per_reader)) {
            agg[n] = agg[n] || { calls: 0, total_ms: 0 };
            agg[n].calls += v.calls;
            agg[n].total_ms += v.total_ms;
        }
    }
    const aggSorted = Object.fromEntries(Object.entries(agg)
        .sort((a, b) => b[1].total_ms - a[1].total_ms)
        .map(([n, v]) => [n, { calls: v.calls, total_ms: v.total_ms,
                               avg_ms_per_call: +(v.total_ms / v.calls).toFixed(1) }]));

    const out = {
        target: `${IP}:${PORT}`,
        path: PATHA,
        started_at: new Date().toISOString(),
        finished_at: new Date().toISOString(),
        summary,
        reader_totals_across_runs: aggSorted,
        runs,
    };
    fs.writeFileSync(jsonPath, JSON.stringify(out, null, 2), 'utf8');

    emit('');
    emit(`=== summary over ${summary.runs_ok}/${RUNS} ok runs ===`);
    emit(`  min ${summary.min_ms} ms · max ${summary.max_ms} ms · avg ${summary.avg_ms} ms` +
         (summary.median_ms ? ` · median ${summary.median_ms} ms` : ''));
    emit('  reader totals across runs (total_ms / calls):');
    for (const [n, v] of Object.entries(aggSorted).slice(0, 10))
        emit(`    ${n.padEnd(22)} ${String(v.total_ms).padStart(6)} ms  ${String(v.calls).padStart(3)}×  ` +
             `${v.avg_ms_per_call} ms/call`);
    emit(`\nwrote ${jsonPath}`);

    fs.writeFileSync(logPath, lines.join('\n') + '\n', 'utf8');
    console.log(`wrote ${logPath}`);
})().catch(e => { console.error('\nFATAL:', e && e.stack ? e.stack : e); process.exit(1); });

function summarize(p) {
    if (!p || typeof p !== 'object') return String(p);
    if (p.device && Array.isArray(p.paths))
        return `paths[${p.paths.length}] meta{${Object.keys(p.meta || {}).join(',')}} device{${Object.keys(p.device).join(',')}}` +
               (p.device_mismatch ? ` MISMATCH ${p.device_mismatch.join(',')}` : '');
    return `keys{${Object.keys(p).join(',')}}`;
}
