'use strict';
/**
 * tools/verify-node-queue-offline.js — 调度层，无控制器：
 *   1. 队列按设备 —— 同一 config 上的两个节点，同时在飞的会话数只能是 1。
 *   2. 整轮预算 —— 超出的字段 null，原因不带 code。
 *   3. close —— 在途连接立刻 destroy，排队消息不再开会话。
 * 不桩线协议，只数 connect/disconnect。
 *
 * Usage: node tools/verify-node-queue-offline.js
 */
// 必须在 require 之前：它是模块级常量，测 30s 就得真等 30 秒。
process.env.FANUC_POLL_DEADLINE_MS = '20';

const path = require('path');
const { Focas } = require(path.join(__dirname, '..', 'focas'));

// ── Harness ───────────────────────────────────────────────────────────────────
let checks = 0, failures = 0;
const h = (s) => console.log(`\n${'─'.repeat(74)}\n${s}\n${'─'.repeat(74)}`);
function check(cond, msg) {
    checks++;
    if (!cond) failures++;
    console.log(`  ${cond ? '✔' : '✗'} ${msg}`);
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ── Node-RED stub ─────────────────────────────────────────────────────────────
let PollNode = null, ConfigNode = null, sharedCfg = null;
const warnings = [];
const RED = {
    nodes: {
        createNode(node) {
            node.on     = (ev, cb) => { node._handlers = Object.assign(node._handlers || {}, { [ev]: cb }); return node; };
            node.status = (s) => { node._status = s; };
            node.error  = () => {};
            node.warn   = (m) => { warnings.push(m); };
            return node;
        },
        registerType(type, ctor) {
            if (type === 'fanuc-focas') PollNode = ctor;
            else if (type === 'fanuc-config') ConfigNode = ctor;
        },
        getNode: () => sharedCfg,
    },
};

// ── 会话计数 ─────────────────────────────────────────────────────────────────
let connects = 0, live = 0, maxLive = 0, lastFocas = null, gate = null;
Focas.prototype.connect = async function () {
    connects++;
    live++;
    maxLive = Math.max(maxLive, live);
    this._up = true;
    lastFocas = this;
    if (gate) await gate;                 // 让测试把一条 poll 卡在连接里
    this.sysinfo = { cnctype: '31 ', mttype: 'M ', series: 'G11Z',
                     version: '13.0', maxaxis: 32, axes: '03' };
    this.maxpath = 1;
};
Focas.prototype.disconnect = async function () {
    if (!this._up) return;
    this._up = false;
    live--;
};

const STATE = () => ({ aut: 1, run: 3, motion: 1, mstb: 0, emegency: 0, alarm: 0, edit: 0 });

// 驱动一次输入，记录 send / done，不 await。
function drive(node, msg) {
    const st = { sends: 0, done: 0, err: null, lastMsg: null };
    st.promise = new Promise((resolve) => {
        node._handlers.input(msg || {},
            (m) => { st.sends++; st.lastMsg = m; },
            (err) => { st.done++; st.err = err || null; resolve(st); });
        setTimeout(resolve, 3000);        // 消息被丢弃（既没 send 也没 done）时也要解开
    });
    return st;
}

// ── 1. 队列按设备 ────────────────────────────────────────────────────────────
async function deviceQueue() {
    h('1 — 队列按设备：同一台机上的两个节点排队');
    sharedCfg = new ConfigNode({ host: 'stub', port: 1, cnc_series: '16' });
    Focas.prototype.statinfo = async () => { await sleep(30); return STATE(); };

    connects = 0; live = 0; maxLive = 0;
    const a = new PollNode({ server: 'cfg', fn: 'status_info', subtype: '', params: '' });
    const b = new PollNode({ server: 'cfg', fn: 'status_info', subtype: '', params: '' });

    const ca = drive(a, {}), cb = drive(b, {});
    await Promise.all([ca.promise, cb.promise]);

    check(maxLive === 1, `同时在飞的会话数 = ${maxLive}（期望 1；队列挂在节点上时会变成 2）`);
    check(connects === 2, `两个节点各开一次连接 = ${connects}`);
    check(ca.sends === 1 && cb.sends === 1, `两份载荷都发出去了 (${ca.sends}, ${cb.sends})`);
    check(!ca.err && !cb.err, '两个节点都没有报错');
}

// ── 2. 整轮预算 ──────────────────────────────────────────────────────────────
async function deadline() {
    h('2 — 一轮超出预算：预算内照读，超出的字段 null 且原因不带 code');
    sharedCfg = new ConfigNode({ host: 'stub', port: 1, cnc_series: '16' });
    Focas.prototype.statinfo = async () => { await sleep(50); return STATE(); };  // 慢控制器

    warnings.length = 0;
    const n = new PollNode({ server: 'cfg', fn: 'all', subtype: '', params: '' });
    const t0 = Date.now();
    const st = drive(n, {});
    await st.promise;

    const payload = st.lastMsg && st.lastMsg.payload;
    const took = Date.now() - t0;
    check(!!payload, 'All Data 发出了载荷');
    check(payload && payload.machine_state !== null,
          `预算内的第一个字段读到了真实值：${JSON.stringify(payload && payload.machine_state)}`);
    check(payload && payload.controller === null,
          `超预算的字段是 null，不是 0：${JSON.stringify(payload && payload.controller)}`);
    const e = (payload && payload.errors) || {};
    check(e.controller && e.controller.error === 'poll deadline exceeded',
          `原因写进 errors.controller：${JSON.stringify(e.controller)}`);
    check(e.controller && !('code' in e.controller),
          '超预算的原因**不带 code** —— 那不是 CNC 状态，也绝不能是 0');
    check(Object.keys(e).length > 5, `其余字段同样被记为超预算（${Object.keys(e).length} 个）`);
    check(took < 900, `整轮在 ${took}ms 内结束（否则就是 25 次读取全跑一遍）`);
    check(warnings.some(w => /poll deadline exceeded/.test(w)),
          '原因同时进了 Node-RED 日志（与 errors 同一个理由）');
}

// ── 2b. 单值功能超预算：抛，而不是发一份半成品 ──────────────────────────
async function deadlineRaises() {
    h('2b — 循环型单值功能（parameters）超预算就抛，不发半成品');
    sharedCfg = new ConfigNode({ host: 'stub', port: 1, cnc_series: '16' });
    Focas.prototype.readparam3 = async (axes, n) => { await sleep(50); return { [n]: { data: [7] } }; };

    const n = new PollNode({ server: 'cfg', fn: 'parameters', subtype: '', params: '1,2,3,4' });
    const st = drive(n, {});
    await st.promise;

    check(/poll deadline exceeded/.test(st.err || ''),
          `抛出的原因就是它：${st.err && st.err.message}`);
    check(st.sends === 0, `没有发出半成品载荷（sends = ${st.sends}）`);
    check(live === 0, `连接已收尾（在飞会话 = ${live}）`);
}

// ── 3. close ─────────────────────────────────────────────────────────────────
async function closeTeardown() {
    h('3 — close：在途连接立刻断，排队中的消息不再开会话');
    sharedCfg = new ConfigNode({ host: 'stub', port: 1, cnc_series: '16' });
    connects = 0; live = 0; maxLive = 0;
    const n = new PollNode({ server: 'cfg', fn: 'status_info', subtype: '', params: '' });

    let open;
    gate = new Promise(r => { open = r; });

    const first = drive(n, {});           // 卡在 connect 里
    await sleep(5);
    check(connects === 1, `第一条已经开了一个连接 = ${connects}`);
    const second = drive(n, {});          // 排在设备队列后面
    await sleep(5);
    check(connects === 1, `第二条还在排队，没开连接 = ${connects}`);

    // 生产顺序：先停 poll 节点，后停 config（runtime 的 Flow.stop 把 configs 排最后）
    let closed = false;
    n._handlers.close(false, () => { closed = true; });
    check(closed, 'close 立刻调 done() —— runtime 的两参数形式会等它');
    check(lastFocas && lastFocas.destroyed === true, '在途连接被 destroy() 掉了');
    sharedCfg._handlers.close();

    gate = null; open();
    await sleep(40);

    check(connects === 1, `关闭之后排队那条没有再开连接 = ${connects}`);
    check(first.sends === 0 && second.sends === 0,
          `关停后没有任何 send（${first.sends}, ${second.sends}）`);
}

(async () => {
    require(path.join(__dirname, '..', 'fanuc-focas.js'))(RED);
    await deviceQueue();
    await deadline();
    await deadlineRaises();
    await closeTeardown();
    h(failures === 0 ? `PASS — ${checks}/${checks} checks`
                     : `FAIL — ${failures} of ${checks} checks failed`);
    process.exit(failures === 0 ? 0 : 1);
})().catch(e => { console.error('\nFATAL:', e && e.stack ? e.stack : e); process.exit(1); });
