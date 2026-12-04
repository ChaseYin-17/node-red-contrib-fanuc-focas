'use strict';
/**
 * tools/timing-report.js — 把 logs/ 下的 time-all-data 结果汇总成一份可读 md。
 * 只是读 json、算统计、写文件，不碰控制器。
 *
 * Usage: node tools/timing-report.js
 */
const fs = require('fs');
const path = require('path');

const LOG_DIR = path.join(__dirname, '..', 'logs');
const files = fs.readdirSync(LOG_DIR).filter(f => f.includes('all-data-timing') && f.endsWith('.json')).sort();

if (!files.length) { console.log('no timing files in logs/'); process.exit(0); }

const rows = files.map(f => {
    const d = JSON.parse(fs.readFileSync(path.join(LOG_DIR, f), 'utf8'));
    const ok = d.runs.filter(r => r.ok);
    return {
        file: f,
        target: d.target,
        path: d.path,
        runs: `${ok.length}/${d.runs.length}`,
        min: d.summary.min_ms, max: d.summary.max_ms, avg: d.summary.avg_ms,
        calls: ok.length ? ok[0].reader_calls : 0,
        readers: d.reader_totals_across_runs,
        payloadKeys: ok.length && ok[0].payload
            ? (ok[0].payload.device ? `device + paths[${ok[0].payload.paths.length}]` : 'flat')
            : null,
    };
});

const out = [];
const emit = s => { console.log(s); out.push(s); };

emit('# All Data 轮询耗时记录');
emit('');
emit(`生成时间 ${new Date().toISOString()}`);
emit('');
emit('计量口径：`wall_ms` 是调用 poll 到拿回 payload 的墙钟时间；`reader_ms` 是所有 FOCAS');
emit('reader 的耗时之和（差额是节点层开销）；`calls` 是一次轮询里 FOCAS reader 的调用次数。');
emit('每个轮询一条连接、串行、不重试，全部只读。');
emit('');
emit('| 目标 | path | 成功率 | min | avg | max | reader 调用数 | 载荷形态 |');
emit('|---|---|---|---|---|---|---|---|');
for (const r of rows)
    emit(`| ${r.target} | ${r.path} | ${r.runs} | ${r.min} ms | ${r.avg} ms | ${r.max} ms | ${r.calls} | ${r.payloadKeys || '-'} |`);

emit('');
emit('## 每个 reader 的耗时（各目标合计，只统计成功的运行）');
emit('');
for (const r of rows) {
    emit(`### ${r.target} · path=${r.path}`);
    emit('');
    emit('| reader | total ms | calls | ms/call |');
    emit('|---|---|---|---|');
    for (const [n, v] of Object.entries(r.readers).slice(0, 12))
        emit(`| ${n} | ${v.total_ms} | ${v.calls} | ${v.avg_ms_per_call} |`);
    emit('');
}

const mdPath = path.join(LOG_DIR, 'all-data-timing-report.md');
fs.writeFileSync(mdPath, out.join('\n') + '\n', 'utf8');
console.log(`\nwrote ${mdPath}`);
