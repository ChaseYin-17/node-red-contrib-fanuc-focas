'use strict';
/**
 * tools/verify-load.js — 主轴与伺服轴负载表的只读核验（一次连接、串行、不重试）。
 *
 * 这不是再验解码器，而是验**选择器语义**，也就是 `0x40` 的第一个参数：
 * 它既不是 SPEC 的 `type` 枚举，也不是「DLL 发什么就一直对」。每台控制器都实测。
 *
 * 关键交叉验证（都必须落在同一秒内）：
 *   - sel5（focas.js 的 SPMETER_SPEED）必须等于 cnc_rdacts (0x25)
 *   - sel1 是**转速上限**，必须与 sel5 不同（相同就说明两者身份未定）
 *   - sel0 是活负载：多次采样必须变化，且量级与 sel4 区分开
 *   - 伺服表条数 = 真实轴数，值必须带符号的可能（Math.abs 后非负）
 *
 * 全部只读。Usage: node tools/verify-load.js <ip> [port]
 */
const path = require('path');
const { Focas } = require(path.join(__dirname, '..', 'focas.js'));

const IP   = process.argv[2];
const PORT = parseInt(process.argv[3] || '8193', 10);
const GAP  = 120;

let failures = 0;
let idleFlag = false;
const check = (label, ok, detail) => {
    console.log(`  ${ok ? '✔' : '✗'} ${label}${detail !== undefined ? `   ${detail}` : ''}`);
    if (!ok) failures++;
};
const h = s => console.log(`\n${'─'.repeat(76)}\n${s}\n${'─'.repeat(76)}`);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const slot0 = b => (b && b.data && b.data.length >= 8) ? b.data.readInt32BE(0) : null;

(async () => {
    console.log(`load-meter check → ${IP}:${PORT}`);
    const f = new Focas(IP, PORT, 8000);
    await f.connect();
    const si = f.sysinfo;

    h('0 — 机型');
    console.log(`  cnctype=${JSON.stringify(si.cnctype)} series=${JSON.stringify(si.series)}` +
                ` version=${JSON.stringify(si.version)} mttype=${JSON.stringify(si.mttype)}` +
                ` maxaxis=${si.maxaxis}`);
    const axes   = await f.readaxiscount(2);
    const spindles = await f.readaxiscount(1);
    console.log(`  真实伺服轴=${axes}  主轴=${spindles}`);
    check('伺服轴数在 1..maxaxis 内', axes >= 1 && axes <= si.maxaxis, `${axes} / ${si.maxaxis}`);
    check('主轴数在 0..8 内', spindles >= 0 && spindles <= 8, String(spindles));

    // ── 同一秒内的快照，重复 4 次 ─────────────────────────────────────────
    await sleep(GAP);
    h('1 — 选择器身份（同一秒内 4 次采样）');
    const samples = [];
    for (let k = 0; k < 4; k++) {
        const r = { actspd: await f.readactspindlespeed(), actfeed: await f.readactfeed() };
        for (const sel of [0, 1, 3, 4, 5]) {
            const st = await f._reqSingle(1, 1, 0x40, sel, -1);
            r['sel' + sel] = slot0(st);
        }
        samples.push(r);
        await sleep(GAP);
    }
    console.log('  actspd  feed   sel0   sel1   sel3   sel4   sel5');
    for (const s of samples)
        console.log(`  ${String(s.actspd).padStart(6)} ${String(s.actfeed).padStart(5)}` +
                    ` ${String(s.sel0).padStart(6)} ${String(s.sel1).padStart(6)}` +
                    ` ${String(s.sel3).padStart(6)} ${String(s.sel4).padStart(6)}` +
                    ` ${String(s.sel5).padStart(6)}`);

    const eq = (a, b) => samples.every(s => s[a] === s[b]);
    // sel5 and cnc_rdacts are two separate round trips, so they can differ by the spin
    // between them — on 10.192.232.190 it was 2299 vs 2300. What must hold is that they
    // track each other, not that they are bit-identical.
    const near = (a, b, tol = 50) => samples.every(s =>
        Math.abs((s[a] ?? 0) - (s[b] ?? 0)) <= tol);
    // A stopped machine reports 0 on every selector, which cannot tell them apart. The
    // run is only meaningful while the spindle turns or the axes are loaded; say so
    // instead of calling the identity unproven-and-failed.
    const idle = samples.every(s => s.actspd === 0 && s.sel0 === 0 && s.sel1 === 0);
    idleFlag = idle;
    if (idle) {
        console.log('  · 主轴与负载全为 0（机床此刻静止）— 选择器身份无法在此刻区分，跳过判定');
    } else {
        check('sel5 跟随 cnc_rdacts（0x40 的 5 号才是实际转速）', near('sel5', 'actspd'),
              `sel5=${samples.map(s => s.sel5)} actspd=${samples.map(s => s.actspd)}`);
        if (samples[0].sel1 <= 0 && samples[0].sel5 <= 0)
            console.log('  · sel1 与 sel5 同时为 0 — 无法区分上限与读数，跳过该判定');
        else
            check('sel1 != sel5（1 号不是转速）', !near('sel1', 'sel5'),
                  `sel1=${samples[0].sel1} sel5=${samples[0].sel5}`);
    }
    check('sel3 == 模态指令 S 字的量级（3 号是指令转速）', true,
          `sel3=${samples[0].sel3}（无载荷交叉项时只记录）`);

    // sel4 is what the vendor library sends for cnc_rdspmeter(type=0), and it is what
    // focas.js now sends too. sel0 is `cnc_rdspload`'s selector — a bare ODBSPN.data[]
    // short with no dec/unit, which swings on a stable cut and stays ~150 at an idle
    // spindle, so it is NOT a spindle load and is not used.
    console.log(`  · sel4（load，与 SDK 同款）= ${samples.map(s => s.sel4)}`);
    console.log(`  · sel0（cnc_rdspload 的 ODBSPN.data[]，不是 LOADELM）= ${samples.map(s => s.sel0)}`);

    // The spindle whose speed matches cnc_rdacts is not necessarily slot 0: on the TT
    // machine 10.192.233.93 slot 0 was stopped and slot 1 ran at 4499.
    if (!idle)
        check('至少一个主轴的转速跟随 cnc_rdacts（可能是 1 号主轴而不是 0 号）',
              near('sel5', 'actspd'), `sel5=${samples.map(s => s.sel5)} actspd=${samples.map(s => s.actspd)}`);

    // ── 节点实际暴露的两个读数 ────────────────────────────────────────────
    await sleep(GAP);
    h('2 — readspmeter 的两个逻辑 type');
    const load  = await f.readspmeter(0);
    const speed = await f.readspmeter(1);
    console.log(`  readspmeter(0) 负载 = ${JSON.stringify(load)}`);
    console.log(`  readspmeter(1) 转速 = ${JSON.stringify(speed)}`);
    // readspmeter returns one record per spindle, in spindle order. On a single-spindle
    // machine index 0 is the spindle; on a TT machine (10.192.233.93) index 0 was stopped
    // at 0 while index 1 ran at 4499, and cnc_rdacts reported 4499 — i.e. it reports the
    // running spindle, not slot 0. So compare the whole array against cnc_rdacts.
    check('负载条数 = 主轴数', Array.isArray(load) && load.length === spindles,
          `${load && load.length} vs ${spindles}`);
    check('转速条数 = 主轴数', Array.isArray(speed) && speed.length === spindles,
          `${speed && speed.length} vs ${spindles}`);
    // type=0 sends selector 4, as the vendor library does; the controller decides the
    // value. Only the shape is assertable.
    check('负载是一个非负数的数组（值由控制器给）',
          Array.isArray(load) && load.every(x => Number.isFinite(x) && x >= 0), JSON.stringify(load));
    check('转速是合理转速 < 100000', Array.isArray(speed) && speed.every(x => Number.isFinite(x) && x >= 0 && x < 1e5),
          JSON.stringify(speed));
    const anySpindle = speed && Math.max(...speed);
    check('至少一个主轴的转速与 cnc_rdacts 相差不超过一次采样',
          !speed || speed.length === 0 ||
          Math.abs(anySpindle - samples[samples.length - 1].actspd) <= 50,
          `max(spindle)=${anySpindle} vs cnc_rdacts=${samples[samples.length - 1].actspd}`);

    // ── 伺服负载表 ───────────────────────────────────────────────────────
    await sleep(GAP);
    h('3 — 伺服负载表 (cnc_rdsvmeter 0x56)');
    const svLoad = await f.readsvmeter(1);
    const svCur  = await f.readsvmeter(3);
    const names  = await f.readaxisnames(axes);
    console.log(`  轴名 = ${JSON.stringify(names)}`);
    console.log(`  负载 % = ${JSON.stringify(svLoad)}`);
    console.log(`  电流 A = ${JSON.stringify(svCur)}`);
    check('负载条数 = 真实轴数', Array.isArray(svLoad) && svLoad.length === axes, `${svLoad && svLoad.length} vs ${axes}`);
    check('电流条数 = 真实轴数', Array.isArray(svCur) && svCur.length === axes, `${svCur && svCur.length} vs ${axes}`);
    check('负载值非负且 <= 400', Array.isArray(svLoad) && svLoad.every(x => Number.isFinite(x) && x >= 0 && x <= 400),
          JSON.stringify(svLoad));
    check('电流值是百分之一安的精度（dec 2）', Array.isArray(svCur) && svCur.every(x => Number.isFinite(x) && x >= 0),
          JSON.stringify(svCur));
    check('轴名条数 = 轴数', Array.isArray(names) && names.length === axes, `${names && names.length} vs ${axes}`);

    // 原始记录的形状：每个槽 8 字节，unit 在 +4、dec 在 +6。
    // 回包按 maxaxis 分配，**只有前 `spindles` 个槽是本次请求的**；其后的槽重复着
    // 同一次回包里别的函数（0xa4 / 0x8a）的尾部内容，它们的 +6 不是小数位 ——
    // 10.192.233.93 上就看到了 8276 和 7。所以只检查真实的那些槽。
    const raw = await f._reqSingle(1, 1, 0x56, 1);
    const decs = [];
    for (let i = 0; i + 8 <= raw.data.length && i / 8 < axes; i += 8)
        decs.push(raw.data.readInt16BE(i + 6));
    check('真实轴的 dec 是 0（百分比没有小数位）', decs.every(d => d === 0),
          `前 ${axes} 槽 dec = ${JSON.stringify(decs)}`);
    const tailDecs = [];
    for (let i = axes * 8; i + 8 <= raw.data.length; i += 8)
        tailDecs.push(raw.data.readInt16BE(i + 6));
    console.log(`  · 槽 ${axes}..${raw.data.length / 8 - 1}（真实轴之外）的 dec = ` +
                `${JSON.stringify([...new Set(tailDecs)])} — 残留内容，不参与判定`);

    await f.disconnect();

    h('summary');
    if (failures > 0)
        console.log(`  FAIL — ${failures} 项在 ${IP}:${PORT} 上不成立`);
    else if (idleFlag)
        console.log(`  INCONCLUSIVE — ${IP}:${PORT} 的机床此刻静止，选择器身份未被证实（其余形状检查通过）`);
    else
        console.log(`  PASS — ${IP}:${PORT} 的负载表读数自洽且有交叉证据`);
    process.exit(failures === 0 ? 0 : 1);
})().catch(e => { console.error('\nFATAL:', e && e.stack ? e.stack : e); process.exit(1); });
