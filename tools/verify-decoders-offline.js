'use strict';
/**
 * tools/verify-decoders-offline.js — offline regression test for the wire decoders.
 *
 * 下面大部分 fixture 是 2026-11-12 从真实控制器采集的字节串
 * （31i，10.192.233.166:8193，cnc_type 31，series G40A，max_axis 32，5 个伺服轴
 * X Y Z B X2，1 个主轴 S1）。采集记录在 docs/PROJECT_NOTE.md；产生它们的工具是
 * tools/probe-readonly-audit{,2,3}.js、tools/probe-param-types.js、
 * tools/probe-position-compare.js 和 tools/probe-dll-param.py。
 *
 * 有两组是合成的，各自所在的小节里都写明了：
 *   §11 的 5001 单位 fixture（没接触到 5001 是缩放值的机器），
 *   §13 的 cnc_rdprgnum fixture（由 tools/probe-layout-stub.py 回放，不是采集）。
 *
 * 不需要控制器：`_reqSingle` 被替换成按 fixture 应答，所以 focas.js 里真实的解码器
 * 跑的是真实字节。
 *
 * Usage: node tools/verify-decoders-offline.js
 */
const path = require('path');
const { Focas } = require(path.join(__dirname, '..', 'focas.js'));

let failures = 0;
const check = (label, ok, detail) => {
    console.log(`${ok ? '  ✔' : '  ✗'} ${label}${detail !== undefined ? `   ${detail}` : ''}`);
    if (!ok) failures++;
};
const h = s => console.log(`\n${'─'.repeat(76)}\n${s}\n${'─'.repeat(76)}`);

const buf = hex => Buffer.from(hex.replace(/\s+/g, ''), 'hex');

// ── A stub controller: answers _reqSingle from a queue of fixtures ────────────
// Each entry is { len, data } or { len, error } or { len: -1 } — the three shapes
// _reqSingle returns.
let script = [];
let sent = [];
Focas.prototype._reqSingle = async function (c1, c2, c3, ...args) {
    sent.push({ c1, c2, c3, args });
    if (!script.length) throw new Error(`unexpected request func=0x${c3.toString(16)}`);
    const next = script.shift();
    return typeof next === 'function' ? next() : next;
};
Focas.prototype.connect = async function () {
    this.sysinfo = { addinfo: 514, maxaxis: 32, cnctype: '31', mttype: ' M',
                     series: 'G40A', version: '37.0', axes: '05' };
};
Focas.prototype.disconnect = async function () {};

const reply = (hex, len) => ({ len: len !== undefined ? len : hex.replace(/\s+/g, '').length / 2,
                               data: buf(hex) });

// A Focas instance with the captured sysinfo already in place, so the decoders that
// size their blocks from maxaxis work without a connect().
const mk = () => {
    const f = new Focas('x');
    f.sysinfo = { addinfo: 514, maxaxis: 32, cnctype: '31', mttype: ' M',
                  series: 'G40A', version: '37.0', axes: '05' };
    return f;
};

(async () => {
    // ── 1. cnc_rdparam3: 8-byte records, attribute at +6 ─────────────────────
    h('1 — cnc_rdparam3 decodes the measured wire, not the C struct');
    // 6711, 2-word with axis (attr 3), 32 axes of 8 bytes. Value 23101 at +0.
    const p6711 = '00 00 1a 37 00 00 00 03' + '00 00 5a 3d 00 0a 00 00' +
                  '30 35 78 8c 00 0a 20 4d' + '00 01 00 00 00 0a 00 05';
    script = [reply(p6711)];
    let r = await mk().readparam3(-1, 6711);
    check('6711 (attr 3, 2-word) reads 23101', r && r[6711] && r[6711].data[0] === 23101,
          r && r[6711] ? `data[0]=${r[6711].data[0]}` : 'null');
    check('the attribute is taken from +6, not from `type` at +4',
          r && r[6711] && r[6711].type === 3, r && r[6711] ? `type=${r[6711].type}` : 'null');

    // 1020, bit parameter with axis (attr 1): the byte at +3 of each record.
    const p1020 = '00 00 03 fc ff ff 00 01' + '00 00 00 58 00 0a 00 00' +
                  '00 00 00 59 00 0a 00 00' + '00 00 00 5a 00 0a 00 00' +
                  '00 00 00 42 00 0a 00 00' + '00 00 00 58 00 0a 00 00';
    script = [reply(p1020)];
    r = await mk().readparam3(-1, 1020);
    check('1020 (attr 1, bit) reads the axis-name bytes 88,89,90,66,88',
          r && JSON.stringify(r[1020].data.slice(0, 5)) === '[88,89,90,66,88]',
          r ? JSON.stringify(r[1020].data.slice(0, 5)) : 'null');

    // 5001, real parameter (attr 4): value(i32) then dec(i32).
    const p5001 = '00 00 13 89 00 00 00 04' + '00 00 00 40 00 00 00 02' +
                  '00 00 17 70 00 00 00 00';
    script = [reply(p5001)];
    r = await mk().readparam3(-1, 5001);
    check('5001 (attr 4, real) applies dec: 64 / 10^2 = 0.64',
          r && r[5001] && r[5001].data[0] === 0.64,
          r && r[5001] ? `data[0]=${r[5001].data[0]}` : 'null');

    // The fixture above cannot tell the two possible dec readings apart: its dec word is
    // `00 00 00 02`, whose low half is also 2, so reading dec as an i32 at +4 and as an
    // i16 at +6 both give 2 — which is exactly why this bug survived until a real `real`
    // parameter with a non-zero value was read on 10.192.233.196 and 10.192.232.190.
    //
    // The bytes below are the real ones: param 1320 slot 0 on both 31i machines, 5 axes,
    // `00 00 03 e8 | 00 0a | 00 03`. Only the i16-at-+6 reading yields 1000/10^3 = 1;
    // an i32-at-+4 reading gives 655363 and 1000/10^655363 = 0.
    const p1320 = '00 00 05 28 ff ff 00 04' + '00 00 03 e8 00 0a 00 03' +
                  '00 00 03 e8 00 0a 00 03' + '00 00 03 e8 00 0a 00 03' +
                  '05 f5 e0 ff 00 0a 00 03' + '00 00 03 e8 00 0a 00 03';
    script = [reply(p1320)];
    r = await mk().readparam3(-1, 1320);
    check('1320 (attr 4, real) reads dec from the i16 at +6: 1000 / 10^3 = 1',
          r && r[1320] && r[1320].data[0] === 1 && r[1320].dec === 3,
          r && r[1320] ? `data[0]=${r[1320].data[0]} dec=${r[1320].dec}` : 'null');
    check('1320 axis 4 (0x05f5e0ff) decodes to 99999.999 — a non-zero scaled value, not 0',
          r && r[1320] && r[1320].data[3] === 99999.999,
          r && r[1320] ? `data[3]=${r[1320].data[3]}` : 'null');

    // 1825, word with axis (attr 2): 6000 on every axis.
    const p1825 = '00 00 07 21 ff ff 00 02' + '00 00 17 70 00 0a 00 00' +
                  '00 00 17 70 00 0a 00 00';
    script = [reply(p1825)];
    r = await mk().readparam3(-1, 1825);
    check('1825 (attr 2, word with axis) reads 6000',
          r && r[1825] && r[1825].data[0] === 6000,
          r && r[1825] ? `data[0]=${r[1825].data[0]}` : 'null');

    // ── 2. cnc_rdmacro: mcr_val(i32) + dec_val(i16) ──────────────────────────
    h('2 — cnc_rdmacro decodes mcr_val/dec_val, not the feedrate shape');
    // (100, 100) → 8 bytes: mcr_val 120000000, dec_val 5 → 1200.0
    script = [reply('07 27 0e 00 00 0a 00 05')];
    r = await mk().readmacro(100);
    check('macro 100 = 120000000 / 10^5 = 1200', r && r[100] === 1200, r ? `r[100]=${r[100]}` : 'null');
    check('the request sends (number, number) — an end number, not a count',
          sent[sent.length - 1].args[0] === 100 && sent[sent.length - 1].args[1] === 100,
          JSON.stringify(sent[sent.length - 1].args));

    // (500, 500) → mcr_val 189200000, dec_val 8 → 1.892
    script = [reply('0b 46 f6 80 00 0a 00 08')];
    r = await mk().readmacro(500);
    check('macro 500 = 189200000 / 10^8 = 1.892', r && r[500] === 1.892, r ? `r[500]=${r[500]}` : 'null');

    // A vacant variable: mcr_val 0, dec_val -1 → null, not 0.
    script = [reply('00 00 00 00 00 0a ff ff')];
    r = await mk().readmacro(1);
    check('a vacant variable (dec_val = -1) is null, not 0', r && r[1] === null,
          r ? `r[1]=${JSON.stringify(r[1])}` : 'null');

    // ── 3. cnc_rdprogdir: 72-byte records, and the loop terminates ───────────
    h('3 — cnc_rdprogdir decodes 72-byte records and cannot spin');
    const rec = (num, len, cmt) => {
        const b = Buffer.alloc(72);
        b.writeUInt32BE(num, 0);
        b.writeUInt32BE(len, 4);
        b.write(cmt, 8, 'latin1');
        return b;
    };
    const page1 = Buffer.concat([rec(903, 28000, '(19237-0903_REVC_150670003)'),
                                 rec(8000, 500, '(RENISHAW VECTOR CAL)'),
                                 rec(8001, 1500, '()')]);
    sent = [];
    script = [reply(page1.toString('hex'))];
    r = await mk().listprog(1);
    check('three programs decoded', r && Object.keys(r).length === 3,
          r ? JSON.stringify(Object.keys(r)) : 'null');
    check('the comment is read from +8', r && r[903] && r[903].comment === '(19237-0903_REVC_150670003)',
          r && r[903] ? JSON.stringify(r[903].comment) : 'null');
    check('a short page ends the loop', sent.length === 1, `requests=${sent.length}`);

    // A malformed frame must end the loop, not re-request forever. This is the bug:
    // the old test was `st.len < -1`, which is never true for len = -1.
    // NOTE: `listprog` first asks for PROGDIR_PAGE_FAST (40) and, on a rejected page,
    // drops to 19 and retries **once** per connection. So start this case from the
    // safe page to keep the assertion about "one request" meaningful.
    sent = [];
    script = [{ len: -1 }];
    const f20 = mk(); f20._progPage = 19;
    r = await f20.listprog(1);
    check('a malformed frame ends the loop after one request', sent.length === 1,
          `requests=${sent.length}`);
    check('...and reports null rather than an empty directory', r === null, String(r));
    // A page the controller refuses (0x2103 lands here as len:-1) must fall back to the
    // conservative page size and succeed, not be reported as "no programs".
    sent = [];
    const small = Buffer.concat(Array.from({ length: 3 }, (_, i) => rec(900 + i, 10, '()')));
    script = [{ len: -1 }, reply(small.toString('hex'))];
    const f40 = mk();
    r = await f40.listprog(1);
    check('a rejected page falls back to the safe page and still decodes',
          r && Object.keys(r).length === 3 && sent.length === 2 &&
          f40._progPage === 19,
          `programs=${r ? Object.keys(r).length : 'null'} requests=${sent.length} page=${f40._progPage}`);
    check('the fallback asks with the safe count on the second request',
          sent[1].args[1] === 19, `count=${sent[1] && sent[1].args[1]}`);

    // A page that does not advance `start` must also end it. The first page moves
    // start from 1 to 2 (program 1 is the last one on it); the second page repeats
    // program 1, which cannot advance start again, so the loop must stop there.
    sent = [];
    const stuck = Buffer.concat(Array.from({ length: 19 }, () => rec(1, 10, '()')));
    script = [reply(stuck.toString('hex')), reply(stuck.toString('hex'))];
    const fStuck = mk(); fStuck._progPage = 19;
    r = await fStuck.listprog(1);
    check('a page that does not advance the cursor stops the loop (bounded, not spinning)',
          sent.length === 2, `requests=${sent.length}`);

    // ── 4. cnc_rdalmmsg: 32-char cap and stride validation ───────────────────
    h('4 — cnc_rdalmmsg uses the documented 32-char record and validates the stride');
    const alm = Buffer.alloc(48);
    alm.writeInt32BE(100, 0);      // alm_no
    alm.writeInt32BE(0, 4);        // type
    alm.writeInt32BE(0, 8);        // axis
    alm.writeInt32BE(27, 12);      // msg_len
    alm.write('PARAMETER ENABLE SWITCH ON', 16, 'latin1');
    script = [reply(alm.toString('hex'))];
    r = await mk().readalarmcode(-1, 1, 10, 32);
    check('one 48-byte record decodes', r && r.length === 1, r ? `len=${r.length}` : 'null');
    check('alm_no / type / axis / text', r && r[0].alarmcode === 100 && r[0].alarmtype === 0 &&
          r[0].axis === 0 && r[0].text === 'PARAMETER ENABLE SWITCH ON',
          r ? JSON.stringify(r[0]) : 'null');
    check('the request asks for 32 characters, not 64',
          sent[sent.length - 1].args[3] === 32, JSON.stringify(sent[sent.length - 1].args));

    // A 64-character request must be clamped to 32 rather than trusted.
    script = [reply(alm.toString('hex'))];
    await mk().readalarmcode(-1, 1, 10, 64);
    check('a 64-char request is clamped to 32', sent[sent.length - 1].args[3] === 32,
          JSON.stringify(sent[sent.length - 1].args));

    // A payload that is not a whole number of records must raise, not mis-slice.
    script = [reply(alm.toString('hex') + '00'.repeat(8))];
    let threw = null;
    try { await mk().readalarmcode(-1, 1, 10, 32); } catch (e) { threw = e.message; }
    check('a 56-byte payload raises instead of mis-slicing', /not a whole number/.test(threw || ''),
          threw);

    // ── 5. Tool-life layouts: 20-byte and C-struct forms ─────────────────────
    h('5 — tool-life reads accept both the measured and the C-struct layouts');
    const tl20 = '00 00 00 14 00 00 01 00 00 00 00 04 00 01 86 a0 05 f5 e0 ff';
    script = [reply(tl20)];
    r = await mk().readtlinfo();
    check('20-byte cnc_rdtlinfo: max_group 256, max_tool 4, max_minute 100000, max_cycle 99999999',
          r.max_group === 256 && r.max_tool === 4 && r.max_minute === 100000 && r.max_cycle === 99999999,
          JSON.stringify(r));

    // The C ODBTLINFO: four longs, no leading count.
    script = [reply('00 00 01 00 00 00 00 04 00 01 86 a0 05 f5 e0 ff')];
    r = await mk().readtlinfo();
    check('16-byte cnc_rdtlinfo (C ODBTLINFO) decodes at +0',
          r.max_group === 256 && r.max_tool === 4, JSON.stringify(r));

    script = [reply(tl20)];
    r = await mk().readngrp();
    check('20-byte cnc_rdngrp: 20 groups', r === 20, String(r));

    // The C ODBTLIFE2: dummy[2] then the count at +4.
    script = [reply('00 00 00 00 00 00 00 14')];
    r = await mk().readngrp();
    check('8-byte cnc_rdngrp (C ODBTLIFE2) reads the count at +4, not 0', r === 20, String(r));

    script = [reply('00 00 00 00 00 00 00 02 00 00 00 02')];
    r = await mk().readusegrpid();
    check('12-byte cnc_rdusegrpid: next 0, use 2, slct 2',
          r.next === 0 && r.use === 2 && r.slct === 2, JSON.stringify(r));

    // The C ODBUSEGR: datano/type shorts, then the three longs at +4.
    script = [reply('00 00 00 00 00 00 00 02 00 00 00 02 00 00 00 03')];
    r = await mk().readusegrpid();
    check('16-byte cnc_rdusegrpid (C ODBUSEGR) skips the leading shorts',
          r.next === 2 && r.use === 2 && r.slct === 3, JSON.stringify(r));

    // ── 6. PMC status table ──────────────────────────────────────────────────
    h('6 — pmc_rdalmmsg reports PMC status names, not CNC ones');
    script = [{ len: 0, error: 1 }];
    threw = null;
    try { await mk().readpmcalarm(1, 10); } catch (e) { threw = e.message; }
    check('PMC status 1 is EW_NOPMC, not EW_FUNC', /EW_NOPMC/.test(threw || ''), threw);
    script = [{ len: 0, error: 3 }];
    threw = null;
    try { await mk().readpmcalarm(1, 10); } catch (e) { threw = e.message; }
    check('PMC status 3 is EW_RANGE, not EW_NUMBER', /EW_RANGE/.test(threw || ''), threw);
    script = [{ len: 0, error: 4 }];
    threw = null;
    try { await mk().readpmcalarm(1, 10); } catch (e) { threw = e.message; }
    check('PMC status 4 is EW_TYPE, not EW_ATTRIB', /EW_TYPE/.test(threw || ''), threw);

    // ── 7. Axis names: 4-byte records, data_num 0 ────────────────────────────
    h('7 — axis / spindle names use 4-byte records and send data_num 0');
    script = [reply('58 00 6e 10 59 00 6e 10 5a 00 6e 10 42 00 6e 10 58 32 00 10')];
    r = await mk().readaxisnames(5);
    check('five axis names X Y Z B X2', JSON.stringify(r) === '["X","Y","Z","B","X2"]',
          JSON.stringify(r));
    check('the request sends data_num 0', sent[sent.length - 1].args[0] === 0,
          JSON.stringify(sent[sent.length - 1].args));

    script = [reply('53 31 00 10')];
    r = await mk().readspindlenames(1);
    check('spindle name S1', JSON.stringify(r) === '["S1"]', JSON.stringify(r));

    // ── 8. Load meters: signed on the wire, magnitudes out ───────────────────
    h('8 — load meters report magnitudes for both servo and spindle');
    // 0x56[1]: five axes at dec 0, signed.
    const sv = Buffer.alloc(32 * 8);
    [-12, 33, -10, 0, -24].forEach((v, i) => {
        sv.writeInt32BE(v, i * 8);
        sv.writeInt16BE(10, i * 8 + 4);
        sv.writeInt16BE(0, i * 8 + 6);
    });
    script = [reply('00 05'), reply(sv.toString('hex'))];
    r = await mk().readsvmeter();
    check('servo load is a magnitude: [12,33,10,0,24]',
          JSON.stringify(r) === '[12,33,10,0,24]', JSON.stringify(r));

    // 0x40[0]: one spindle, 16-byte records, signed.
    const sp = Buffer.alloc(16);
    sp.writeInt32BE(-80, 0);
    sp.writeInt16BE(10, 4);
    sp.writeInt16BE(0, 6);
    script = [reply('00 01'), reply(sp.toString('hex'))];
    r = await mk().readspmeter();
    check('spindle load is a magnitude too: [80]', JSON.stringify(r) === '[80]', JSON.stringify(r));

    // ── 9. statinfo: the 14-byte block, and Series 15's own shape ────────────
    h('9 — statinfo decodes the 14-byte block and Series 15 separately');
    script = [reply('00 01 00 03 00 01 00 00 00 00 00 00 00 00')];
    r = await mk().statinfo();
    check('aut 1 (MEMory), run 3 (STaRt), motion 1',
          r && r.aut === 1 && r.run === 3 && r.motion === 1, JSON.stringify(r));

    const f15 = mk();
    f15.sysinfo = { cnctype: '15', maxaxis: 10, mttype: ' M', series: 'B0F1', version: '0001', axes: ' 3' };
    script = [reply('00 01 00 00 00 02 00 00 00 01 00 00 00 00 00 00 00 00 00 00')];
    r = await f15.statinfo();
    check('Series 15 decodes its own ODBST (aut 1, run 2)',
          r && r.aut === 1 && r.run === 2, JSON.stringify(r));

    // 15/15i 的回包短于 20 字节时：旧代码只拦 < 0x0e，14 字节的回包会被读 +18，
    // 抛出 ERR_OUT_OF_RANGE。那个异常不会被 All Data 降级成 null 字段，而是整轮抛出去。
    script = [reply('00 01 00 00 00 02 00 00 00 01 00 00 00 00')];   // 14 字节
    threw = null;
    try { await f15.statinfo(); } catch (e) { threw = e.message; }
    check('a 14-byte reply on Series 15 is null, not an out-of-range throw', threw === null,
          threw === null ? 'returned null' : threw);
    script = [reply('00 01 00 00 00 02 00 00 00 01 00 00 00 00 00 00 00 00')];   // 18 字节
    threw = null;
    try { r = await f15.statinfo(); } catch (e) { threw = e.message; }
    check('an 18-byte reply (battery missing) is null too', threw === null && r === null,
          threw === null ? JSON.stringify(r) : threw);

    // 非 15 系列靠回包长度判断，不能靠 cnc_type 白名单：'32'、'35'、'PM'、'PH' 都不在旧名单里，
    // 漏掉一个就静默报不出机床状态。用 "32"（不在旧名单）验证 14 字节能正常解码。
    const f32 = mk();
    f32.sysinfo = { cnctype: '32', maxaxis: 32, mttype: ' M', series: 'D0F1', version: '0001', axes: ' 3' };
    script = [reply('00 01 00 03 00 01 00 00 00 00 00 00 00 00')];
    r = await f32.statinfo();
    check('cnc_type 32 (not in the old whitelist) still decodes the 14-byte block',
          r && r.aut === 1 && r.run === 3, JSON.stringify(r));

    // ── 10. The node layer ───────────────────────────────────────────────────
    h('10 — the node reports the current axis count, not max_axis');
    const configNode = { host: '127.0.0.1', port: 8193, cnc_series: '16', label: () => 'stub' };
    let pollNode = null;
    const RED = {
        nodes: {
            createNode(node) {
                node.on     = (ev, cb) => { node._handlers = Object.assign(node._handlers || {}, { [ev]: cb }); return node; };
                node.status = () => {};
                node.error  = () => {};
                return node;
            },
            registerType(type, ctor) {
                if (type === 'fanuc-focas') pollNode = new ctor({ server: 'cfg', fn: 'system_info', subtype: '', params: '' });
            },
            getNode: () => configNode,
        },
    };
    require(path.join(__dirname, '..', 'fanuc-focas.js'))(RED);
    const poll = fn => new Promise((resolve, reject) => {
        pollNode._handlers.input({ function: fn }, m => resolve(m.payload), e => (e ? reject(e) : null));
    });

    script = [];
    r = await poll('system_info');
    check('axes is the current count (5), max_axes is the maximum (32)',
          r.axes === 5 && r.max_axes === 32, JSON.stringify(r));

    // mstb 1 means FINished, not "active"; motion 2 is a dwell, not "moving".
    script = [reply('00 01 00 03 00 02 00 01 00 00 00 00 00 00')];
    r = await poll('status_info');
    check('mstb 1 reads "Finished"', r.mstb === 'Finished', JSON.stringify(r.mstb));
    check('motion 2 reads "Dwelling", not "Moving"', r.motion === 'Dwelling', JSON.stringify(r.motion));

    // ── 11. Tool offsets ─────────────────────────────────────────────────────
    h('11 — tool offsets: tofsinfo fields, 8-byte records, and the type mapping');
    // cnc_rdtofsinfo answers 8 bytes: `00 00 | 00 63 | 00 02 | 00 00`.
    // The fields are NOT the C struct's `ofs_type | use_no` at +0/+2: a byte-pattern
    // stub (tools/probe-layout-stub.py --target rdtofsinfo) showed the DLL fills
    // ofs_type from +4 and use_no from +2. So this fixture is use_no 99, ofs_type 2
    // (memory C) — the values SDK and machine agree on for 10.192.233.196.
    // Reading +0/+2 instead yields ofs_type 0 (memory A), a legal enum value, which is
    // why the old decode was wrong without looking wrong.
    script = [reply('00 00 00 63 00 02 00 00')];
    r = await mk().readtofsinfo();
    check('ofs_type from +4 (=2, memory C) and use_no from +2 (=99)',
          r.ofs_type === 2 && r.use_no === 99 && r.memory === 'memory C', JSON.stringify(r));

    // cnc_rdtofs(1, type=3) answered one 8-byte record: 129907 at dec 3 = 129.907 mm.
    script = [reply('00 01 fb 73 00 0a 00 03')];
    r = await mk().readtofs(1, 3);
    check('one 8-byte record decodes to 129.907',
          r.value === 129.907 && r.raw === 129907 && r.dec === 3, JSON.stringify(r));
    check('the request sends (number, number, 1000+type)',
          sent[sent.length - 1].args[0] === 1 && sent[sent.length - 1].args[1] === 1 &&
          sent[sent.length - 1].args[2] === 1003, JSON.stringify(sent[sent.length - 1].args));

    // cnc_rdtofsr(1, 5, type=0) answered five records with NO header — the values are
    // the tool-length geometry column. A decoder that expected IODBTO's
    // `datano_s | type | datano_e` prefix would read 129907 as a "datano".
    script = [reply('00 01 fb 73 00 0a 00 03' + '00 02 14 bb 00 0a 00 03' +
                    '00 01 7e 36 00 0a 00 03' + '00 01 e9 b1 00 0a 00 03' +
                    '00 01 84 fd 00 0a 00 03')];
    r = await mk().readtofsr(1, 5, 0);
    check('five records, no header: 129.907 … 99.581',
          r.length === 5 && r[0].value === 129.907 && r[4].value === 99.581,
          JSON.stringify(r.map(x => x.value)));

    // The range form's type numbering is not the single form's: measured over the whole
    // table, range type = 3 - single type. The node maps the spec enum onto it, so the
    // request order is range 3, 2, 1, 0 — and each answer carries the SINGLE type's
    // values. The fixtures below are the measured columns:
    //   range 3 → single 0 (cutter radius wear)      = 0, 0
    //   range 2 → single 1 (cutter radius geometry)  = 0, 0
    //   range 1 → single 2 (tool length wear)        = 0.080, 0
    //   range 0 → single 3 (tool length geometry)    = 129.907, 136.379
    // fnToolOffsets reads tofsinfo first, then one range per type. The tofsinfo fixture
    // is four shorts: ofs_type 0, use_no 2 → `00 00 | 00 02 | 00 00 | 00 00`.
    script = [reply('00 00 00 02 00 00 00 00'),   // tofsinfo: ofs_type 0, use_no 2
              reply('00 00 00 00 00 0a 00 03' + '00 00 00 00 00 0a 00 03'),  // range 3
              reply('00 00 00 00 00 0a 00 03' + '00 00 00 00 00 0a 00 03'),  // range 2
              reply('00 00 00 50 00 0a 00 03' + '00 00 00 00 00 0a 00 03'),  // range 1
              reply('00 01 fb 73 00 0a 00 03' + '00 02 14 bb 00 0a 00 03')]; // range 0
    sent = [];
    r = await poll('tool_offsets');
    // 按 opcode 过滤，不按位置。fnToolOffsets 还会为读单位多读一次参数 5001（0x8d），
    // 实测请求顺序是 0xa 0x8 0x8 0x8 0x8 0x8d —— 5001 排在四个 range 读之后，
    // 所以“最后四个请求”和时间顺序都不再等于 range 集合。
    const asked = sent.filter(s => s.c3 === 0x08).map(s => s.args[2]);
    check('the node asks for range types 3,2,1,0 (the spec enum mapped onto the wire)',
          JSON.stringify(asked) === '[3,2,1,0]', JSON.stringify(asked));
    check('one entry per offset, each carrying all four types',
          r.offsets.length === 2 && Object.keys(r.offsets[0].values).length === 4,
          JSON.stringify(r.offsets.map(o => o.number)));
    check('offset 1 type 3 (tool length geometry) is 129.907',
          r.offsets[0].values[3].value === 129.907, JSON.stringify(r.offsets[0].values[3]));
    check('offset 1 type 0 (cutter radius wear) is 0',
          r.offsets[0].values[0].value === 0, JSON.stringify(r.offsets[0].values[0]));
    check('offset 2 type 3 (tool length geometry) is 136.379',
          r.offsets[1].values[3].value === 136.379, JSON.stringify(r.offsets[1].values[3]));

    // 没装刀具补偿选件的机器必须抛出 EW_NOOPT，而不是给一张空表。
    script = [{ len: 0, error: 6 }];
    threw = null;
    try { await mk().readtofsinfo(); } catch (e) { threw = e.message; }
    check('a missing tool-compensation option raises EW_NOOPT', /EW_NOOPT/.test(threw || ''), threw);

    // 单位读取。PROJECT_NOTE.md 的一张表把 5001 归到 attribute 0，另一张归到 attribute 4，
    // 所以两种回包都要测：整数带一个可读的 bit 0，缩放值没有，且绝不允许猜。
    const tofsSkip = reply('00 00 00 02 00 00 00 00');
    const typeRanges = reply('00 00 00 00 00 0a 00 03 00 00 00 00 00 0a 00 03');
    const p5001reply = payload => reply('00 00 13 89 00 00 00 04' + payload);
    script = [tofsSkip, typeRanges, typeRanges, typeRanges, typeRanges,
              p5001reply('00 00 00 40 00 00 00 00')];        // 64，dec 0 -> bit 0 为 0
    r = await poll('tool_offsets');
    check('an integer 5001 with bit 0 clear reads mm',
          r.unit === 'mm' && r.unit_source === 'parameter 5001 bit 0', JSON.stringify([r.unit, r.unit_source]));
    script = [tofsSkip, typeRanges, typeRanges, typeRanges, typeRanges,
              p5001reply('00 00 00 41 00 00 00 01')];        // 65 dec 1 -> 6.5, 无 bit 可取
    r = await poll('tool_offsets');
    check('a scaled 5001 leaves the unit unknown instead of guessing mm',
          r.unit === '' && /dec 1/.test(r.unit_source), JSON.stringify([r.unit, r.unit_source]));
    // 关键用例：prm 6500 / dec 2 解码后是 65（整数，&1 = 1），只看数值会把公制报成英寸。
    // 这一行就是“只看整数”那版守卫生效不了的证据。
    script = [tofsSkip, typeRanges, typeRanges, typeRanges, typeRanges,
              p5001reply('00 00 19 64 00 00 00 02')];        // 6500 dec 2 -> 65，但 bit 不可读
    r = await poll('tool_offsets');
    check('a whole-number result from a scaled 5001 is still unknown (6500/dec2 -> 65)',
          r.unit === '' && /dec 2/.test(r.unit_source), JSON.stringify([r.unit, r.unit_source]));
    script = [tofsSkip, typeRanges, typeRanges, typeRanges, typeRanges];   // 5001 unanswered
    r = await poll('tool_offsets');
    check('an unreadable 5001 says why, and still offers no unit',
          r.unit === '' && /unreadable/.test(r.unit_source), JSON.stringify([r.unit, r.unit_source]));

    // ── 13. cnc_rdprgnum ─────────────────────────────────────────────────────
    h('13 — cnc_rdprgnum reads two 4-byte numbers (the chosen layout, not the wire)');
    // 没有在控制器上采集过（不可达）。这里是 focas.js 选定的布局：data(i32) | mdata(i32)。
    // 本测试只是把“选了哪一版”钉住，防止以后被无意改掉；它并不证明线上数据就是这个形状
    // （见 readprognum 的注释）。
    //
    // 取值必须大于 65535，否则这组测试形同虚设：200/400 在两种布局下解出来一模一样，
    // 把 readprognum 改成 readUInt16BE(2)/(6) 整套测试照样全绿。
    // 用 100000 / 123456：i32 读回 100000 / 123456，短整型读法则得到 34464 / 57920。
    script = [reply('000186a00001e240')];
    r = await mk().readprognum();
    check('run 100000 / main 123456 (a short decode would give 34464 / 57920)',
          r && r.run === 100000 && r.main === 123456, JSON.stringify(r));
    // 不足 8 字节的回包不拆成半个读数，宁可给 null。
    script = [reply('000000c8')];
    r = await mk().readprognum();
    check('a short reply is null, not half a reading', r === null, JSON.stringify(r));

    h(failures === 0 ? `PASS — ${'all'} decoder checks hold`
                     : `FAIL — ${failures} assertion(s) failed`);
    process.exit(failures === 0 ? 0 : 1);
})().catch(e => { console.error('\nFATAL:', e && e.stack ? e.stack : e); process.exit(1); });
