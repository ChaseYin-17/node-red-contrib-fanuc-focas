'use strict';
/**
 * tools/verify-node-toollife-offline.js — tool-life regression tests with no controller.
 *
 * `tools/verify-node-toollife.js` needs a CNC with the tool-life option; this one needs
 * nothing, so it runs in CI and on a bench. It stubs the socket and the four readers and
 * drives the *real* node code (fanuc-focas.js -> focas.js), pinning the things that were
 * got wrong on the way in:
 *
 *   - the wire offsets. The wire is not the SDK struct (fields are 4-byte longs, and
 *     cnc_rdgrpinfo4's `grp_no` is a long where the C struct has a short), so one wrong
 *     offset shows up as a whole column of zeros rather than an error.
 *   - the cnc_rdgrpinfo4 paging loop: it must terminate against a controller that ignores
 *     `grp_no`, must not ask for a group past `max_group` (EW_NUMBER), and must stop on the
 *     reported group count.
 *   - the optional sub-reads: a failure must be visible in `tool_life.errors`, not
 *     swallowed into a zero/null.
 *   - All Data carries both `axes_data` and `tool_life`.
 *   - the three failure shapes reqErr() has to tell apart.
 *
 * Usage: node tools/verify-node-toollife-offline.js
 */
const path = require('path');

const { Focas, TOOL_GROUP_PAGE } = require(path.join(__dirname, '..', 'focas'));

// ── Harness ───────────────────────────────────────────────────────────────────
let checks = 0, failures = 0;
const h = (s) => console.log(`\n${'─'.repeat(74)}\n${s}\n${'─'.repeat(74)}`);
function check(cond, msg) {
    checks++;
    if (!cond) failures++;
    console.log(`  ${cond ? '✔' : '✗'} ${msg}`);
}

// The real readers, kept so a section that stubs one can restore it.
const real = {
    readtlinfo:   Focas.prototype.readtlinfo,
    readngrp:     Focas.prototype.readngrp,
    readusegrpid: Focas.prototype.readusegrpid,
    readgrpinfo4: Focas.prototype.readgrpinfo4,
};

// ── Node-RED stub ─────────────────────────────────────────────────────────────
let FanucNode = null, pollNode = null;
// node.warn() calls, collected: the payload has no error channel, so a field that
// could not be read is reported there instead.
const warnings = [];

const RED = {
    nodes: {
        createNode(node) {
            node.on     = (ev, cb) => { node._handlers = Object.assign(node._handlers || {}, { [ev]: cb }); return node; };
            node.status = () => {};
            node.error  = () => {};
            // The payload has no error channel, so a field that could not be read is
            // reported through node.warn(). Collect them so the tests can assert on it.
            node.warn   = (m) => { warnings.push(m); };
            return node;
        },
        registerType(type, ctor) { if (type === 'fanuc-focas') FanucNode = ctor; },
        getNode: () => ({ host: 'stub', port: 1, cnc_series: '16' }),
    },
};

function makeNode(fn) {
    pollNode = new FanucNode({ server: 'cfg', fn, subtype: '', params: '' });
}

function poll(msg) {
    const handler = pollNode._handlers.input;
    const run = new Promise((resolve, reject) => {
        let out = null, settled = false;
        handler(msg, (m) => { out = m; },
                      (err) => { if (settled) return; settled = true; err ? reject(err) : resolve(out); });
    });
    const timeout = new Promise((_, rej) =>
        setTimeout(() => rej(new Error('the poll never finished — the page loop hung')), 5000));
    return Promise.race([run, timeout]);
}

// Stubs shared by every section that drives the node rather than a single decoder.
Focas.prototype.connect    = async function () {
    this.sysinfo = { cnctype: '31 ', mttype: 'M ', series: 'G11Z', version: '13.0', maxaxis: 32 };
};
Focas.prototype.disconnect = async () => {};
function stubPeripherals() {
    Focas.prototype.statinfo            = async () => ({ aut: 1, run: 3, motion: 1, mstb: 0, emegency: 0, alarm: 0, edit: 0 });
    Focas.prototype.readparam3          = async (axis, first) => ({ [first]: { data: [7] } });
    Focas.prototype.readprognum         = async () => ({ run: 100, main: 100 });
    Focas.prototype.listprog            = async () => ({ 100: { comment: 'TEST' } });
    Focas.prototype.readalarmcode       = async () => [];
    Focas.prototype.readalarmstatus2    = async () => ({ status: 0, bits: [] });
    Focas.prototype.readpmcalarm        = async () => ({ alarms: [], read_num: 0, exist: -1, more: false });
    Focas.prototype.readactfeed         = async () => 0;
    Focas.prototype.readactspindlespeed = async () => 0;
    Focas.prototype.readaxes            = async () => ({ ABS: [0, 0, 0] });
    Focas.prototype.readsvmeter         = async () => [1, 2, 3];
    Focas.prototype.readservocurrent    = async () => [0.1, 0.2, 0.3];
    Focas.prototype.readspmeter         = async () => [4];
    Focas.prototype.readaxiscount       = async () => 3;
    Focas.prototype.readaxisnames       = async () => ['X', 'Y', 'Z'];
    Focas.prototype.readspindlenames    = async () => ['S'];
    // Tool offsets: the All Data field reads the table size then one range per type.
    // 真实机器上 ofs_type 来自回包的 +4（见 verify-decoders-offline.js §11 与
    // docs/PROJECT_NOTE.md）。这里用 2 = memory C，与三台 31i 实测一致。
    Focas.prototype.readtofsinfo        = async () => ({ ofs_type: 2, memory: 'memory C', use_no: 2 });
    Focas.prototype.readtofsr           = async (s, e) => Array.from(
        { length: e - s + 1 }, (_, i) => ({ value: i + 1, raw: (i + 1) * 1000, dec: 3, unit: 10 }));
    Focas.prototype.tofsTypeName        = (t) => `type ${t}`;

    // The tier-1/2 fields All Data carries. A clean run must leave `errors` empty,
    // so every one of them needs a stub here — a new field with no stub fails that
    // check, which is the point: it is the reminder to add the stub alongside the
    // reader. See CLAUDE.md, "Payload contract".
    Focas.prototype.readcncid           = async () => ({ hex: '00000001-00000002-00000003-00000004',
                                                         values: [1, 2, 3, 4] });
    Focas.prototype.readseqnum          = async () => 20;
    Focas.prototype.readcommand         = async () => [];
    Focas.prototype.readproginfo        = async () => ({ registered: 0, available: 0,
                                                         used_mem: 0, unused_mem: 0 });
    Focas.prototype.readpm_item         = async () => [];
    Focas.prototype.readblkcount        = async () => 0;
    Focas.prototype.gettimer            = async () => ({ year: 2026, month: 11, day: 13,
                                                         hour: 16, minute: 56, second: 35 });
    Focas.prototype.statinfo2           = async () => ({ hdck: 0, tmmode: 0, aut: 1, run: 3,
                                                         motion: 0, mstb: 0, emergency: 0,
                                                         alarm: 0, edit: 0, warning: 0,
                                                         o3dchk: 0, ext_opt: 0, restart: 0 });
    // Runtime context: added with the software/title reads. A clean All Data run must
    // leave `errors` empty, so every All Data field needs a stub here.
    Focas.prototype.readsyssoft3        = async () => [];
    Focas.prototype.readpmctitle        = async () => ({ mtb: '', machine: '', type: '',
                                                         prgno: '', prgvers: '', prgdraw: '',
                                                         date: '', design: '', written: '',
                                                         remarks: '' });
}

// ── Section 1: wire offsets ───────────────────────────────────────────────────
async function offsets() {
    h('1 — wire offsets (the decode that differs from the SDK struct)');
    let seen = null;
    Focas.prototype._reqSingle = async (c1, c2, c3, v1 = 0, v2 = 0, v3 = 0) => {
        seen = { c1, c2, c3, v1, v2, v3 };
        if (c3 === 0x1c4) {                                   // leading long, then four limits
            const d = Buffer.alloc(20);
            [30, 128, 8, 60000, 99999999].forEach((v, i) => d.writeInt32BE(v, i * 4));
            return { len: d.length, data: d };
        }
        if (c3 === 0x4a) {                                    // same block; count is at +0
            const d = Buffer.alloc(20);
            [30, 128, 8, 60000, 99999999].forEach((v, i) => d.writeInt32BE(v, i * 4));
            return { len: d.length, data: d };
        }
        if (c3 === 0x48) {                                    // three longs only
            const d = Buffer.alloc(12);
            d.writeInt32BE(0, 0); d.writeInt32BE(2, 4); d.writeInt32BE(2, 8);
            return { len: 12, data: d };
        }
        if (c3 === 0x1c1) {                                   // 7 longs a record
            const d = Buffer.alloc(2 * 28);
            [[1, 1, 5000, 3281, 1, 0, 0], [2, 1, 5000, 0, 1, 0, 7]]
                .forEach((rec, r) => rec.forEach((v, i) => d.writeInt32BE(v, r * 28 + i * 4)));
            return { len: d.length, data: d };
        }
        return { len: -1 };
    };

    const f = new Focas('stub', 1);

    const info = await f.readtlinfo();
    check(seen.c3 === 0x1c4, 'cnc_rdtlinfo uses 0x1c4');
    check(info.max_group === 128 && info.max_tool === 8 && info.max_minute === 60000 && info.max_cycle === 99999999,
          `limits read from +4 (${JSON.stringify(info)})`);

    const ngrp = await f.readngrp();
    check(seen.c3 === 0x4a && ngrp === 30, `cnc_rdngrp reads the count at +0 (${ngrp}, not the max_group at +4)`);

    const use = await f.readusegrpid();
    check(seen.c3 === 0x48 && use.next === 0 && use.use === 2 && use.slct === 2,
          `cnc_rdusegrpid reads three longs at +0/+4/+8 (${JSON.stringify(use)})`);

    const groups = await f.readgrpinfo4(1);
    check(seen.c3 === 0x1c1 && seen.v1 === 1 && seen.v2 === 0 && seen.v3 === TOOL_GROUP_PAGE,
          `cnc_rdgrpinfo4 sends grp_no=${seen.v1} direction=${seen.v2} num_to_read=${seen.v3}`);
    check(groups.length === 2 && groups[0].grp_no === 1 && groups[1].grp_no === 2,
          `grp_no is a 4-byte long (${groups.map(g => g.grp_no).join(', ')})`);
    check(groups[0].count_value === 5000 && groups[0].counter === 3281 && groups[1].life_rest === 7,
          'life / counter / life_rest land on their fields');
}

// ── Section 2: the record model ───────────────────────────────────────────────
function modelStubs(groups) {
    Focas.prototype.readtlinfo   = async () => ({ max_group: 128, max_tool: 8, max_minute: 60000, max_cycle: 99999999 });
    Focas.prototype.readngrp     = async () => groups.length;
    Focas.prototype.readusegrpid = async () => ({ next: 0, use: 2, slct: 2 });
    Focas.prototype.readgrpinfo4 = async () => groups;
}

const g = (n, life, counter, type = 1) =>
    ({ grp_no: n, n_tool: 1, count_value: life, counter, count_type: type, opt_grpno: 0, life_rest: 0 });

// The `geometry_z` record. A group whose Z cannot be resolved keeps `null`, so the
// stubs below deliberately leave a few unresolvable: an offset number the table does not
// have, and a group with no current tool. Those must not become zeros.
async function geometricZ() {
    h('2d — geometry_z is one {offset,value,raw,dec} record per group');
    makeNode('tool_life');
    modelStubs([g(1, 500, 412), g(2, 500, 0), g(3, 500, 0)]);

    // The offset table: type 3 is the Z-geometry column on M series, and
    // TOFS_RANGE_TYPE_M maps type 3 → range 0, so that range is the one that must
    // answer with the Z values.
    Focas.prototype.readtofsinfo = async () => ({ ofs_type: 2, memory: 'memory C', use_no: 3 });
    Focas.prototype.readtofsr    = async (s, e, rangeType) => Array.from(
        { length: e - s + 1 }, (_, i) => (rangeType === 0
            ? { value: (i + 1) * 1.25, raw: (i + 1) * 1250, dec: 3, unit: 10 }
            : { value: 0, raw: 0, dec: 3, unit: 10 }));
    Focas.prototype.tofsTypeName = (t) => (t === 3 ? 'tool length geometry' : `type ${t}`);

    // group 1 -> offset 1 (resolvable); group 2 -> offset 2 via tool_num;
    // group 3 -> h_code 99, an offset the table does not have -> null.
    Focas.prototype.read2tlifedata = async (grpNo) => {
        if (grpNo === 3) return { h_code: 99, tool_num: 0 };
        if (grpNo === 2) return { h_code: 0,  tool_num: 2 };
        return { h_code: 1, tool_num: 1 };
    };
    warnings.length = 0;
    const tl = (await poll({})).payload;

    const z1 = tl.groups.find(x => x.group === 1).geometry_z;
    check(z1 && typeof z1 === 'object' && typeof z1 !== 'string',
          `group 1 geometry_z is a record, not a bare string: ${JSON.stringify(z1)}`);
    check(z1 && z1.offset === 1,
          `the compensation number travels inside the record (offset = ${z1 && z1.offset})`);
    check(z1 && z1.value === '1.250' && z1.raw === 1250 && z1.dec === 3,
          `value/raw/dec are the offset table's own numbers: ${JSON.stringify(z1)}`);
    check(z1 && typeof z1.value === 'string', 'value is a string, so dec 0 would not print "127733.0"');
    check(tl.groups.find(x => x.group === 2).geometry_z.offset === 2,
          'h_code = 0 falls back to tool_num');
    check(tl.groups.find(x => x.group === 3).geometry_z === null,
          `an offset number not in the table leaves the whole record null: ${JSON.stringify(tl.groups.find(x => x.group === 3).geometry_z)}`);
    check(!('geometry_z_offset' in tl.groups[0]),
          'the sibling geometry_z_offset field is gone, not duplicated');
    check(warnings.length === 0, `a clean resolve logs nothing (warnings: ${JSON.stringify(warnings)})`);
}

async function model() {
    h('2 — per-group model');
    makeNode('tool_life');
    modelStubs([g(1, 500, 412, 0), g(2, 500, 0), g(3, 0, 0), g(4, 8000, 6685)]);
    const tl = (await poll({})).payload;

    check(tl.using_group === 2 && tl.groups.filter(x => x.in_use).length === 1,
          `using_group = ${tl.using_group}, exactly one group flagged in_use`);
    check(tl.groups.length === 4 && tl.group_count === 4, `groups = ${tl.groups.length}`);
    check(tl.groups[0].unit === 'count' && tl.groups[1].unit === 'minute', 'count_type 0/1 -> count/minute');
    check(tl.groups[0].remaining === 88 && Math.abs(tl.groups[0].usage_percent - 82.4) < 1e-9,
          `group 1 remaining/usage = ${tl.groups[0].remaining} / ${tl.groups[0].usage_percent}`);
    check(tl.groups[2].remaining === null && tl.groups[2].usage_percent === null,
          'life unset -> remaining and usage null, never 0');
    check(tl.most_used_group === 4,
          `most_used_group = ${tl.most_used_group} (highest usage, not the 0% group 2)`);
    check(tl.errors === undefined, 'a per-function read carries no errors object (only All Data does)');

    h('2b — remaining falls back to life - counter, and prefers life_rest when set');
    modelStubs([
        { ...g(5, 500, 412), life_rest: 0 },      // -> 88
        { ...g(6, 500, 412), life_rest: 20 },     // CNC rest counter wins
        { ...g(7, 500, 600), life_rest: 0 },      // counter past life -> clamped to 0
    ]);
    const tl2 = (await poll({})).payload;
    check(tl2.groups[0].remaining === 88, `life - counter = ${tl2.groups[0].remaining}`);
    check(tl2.groups[1].remaining === 20 && tl2.groups[1].life_rest_raw === 20, 'life_rest preferred when > 0');
    check(tl2.groups[2].remaining === 0, 'never negative');

    h('2c — no group ever used -> most_used_group null');
    modelStubs([g(8, 500, 0), g(9, 0, 0)]);
    const tl3 = (await poll({})).payload;
    check(tl3.most_used_group === null, `most_used_group = ${tl3.most_used_group}`);
}

// ── Section 3: paging guards ──────────────────────────────────────────────────
async function paging() {
    h('3 — cnc_rdgrpinfo4 paging');
    makeNode('tool_life');
    const seq = (upTo) => (from) => {
        const out = [];
        for (let n = from; n < from + TOOL_GROUP_PAGE && n <= upTo; n++) out.push(g(n, 100, n));
        return out;
    };
    let calls = [];
    let pageFn = null;
    Focas.prototype.readgrpinfo4 = async (from) => { calls.push(from); return pageFn(from); };

    Focas.prototype.readtlinfo = async () => ({ max_group: 256, max_tool: 8, max_minute: 1, max_cycle: 1 });
    Focas.prototype.readngrp   = async () => 130;
    calls = []; pageFn = seq(130);
    let tl = (await poll({})).payload;
    check(calls.join(',') === '1,65,129', `130 groups read as pages ${calls.join(' / ')}`);
    check(tl.groups.length === 130, `groups = ${tl.groups.length}`);

    // A controller that ignores grp_no must not spin forever.
    calls = []; pageFn = () => Array.from({ length: TOOL_GROUP_PAGE }, (_, i) => g(i + 1, 100, i));
    Focas.prototype.readngrp = async () => 0;
    tl = (await poll({})).payload;
    check(calls.length === 2, `a page that does not advance grp_no stops it (${calls.length} call(s))`);

    // Exactly one full page that is the whole range: stop on the count, not on a 2nd call.
    calls = []; pageFn = seq(64);
    Focas.prototype.readtlinfo = async () => ({ max_group: 64, max_tool: 8, max_minute: 1, max_cycle: 1 });
    Focas.prototype.readngrp   = async () => 64;
    tl = (await poll({})).payload;
    check(calls.length === 1 && tl.groups.length === 64, `full page == whole range stops after ${calls.length} call(s)`);

    // Same, but the count is unavailable: max_group has to stop it before EW_NUMBER.
    calls = []; pageFn = seq(64);
    Focas.prototype.readngrp = async () => { throw new Error('cnc_rdngrp: CNC returned EW_NOOPT (6)'); };
    warnings.length = 0;
    tl = (await poll({})).payload;
    check(calls.length === 1 && calls.every(n => n <= 64), `max_group caps it (asked for ${calls.join(',')})`);
    check(tl.group_count === 0 && !('errors' in tl),
          `failed count leaves the field at 0 and no error channel: ${JSON.stringify(tl.group_count)}`);
    check(warnings.some(w => /readngrp/.test(w) && /EW_NOOPT/.test(w)),
          `the reason goes to the node log: ${JSON.stringify(warnings)}`);

    h('3b — a failing limit read is reported, not zeroed silently');
    calls = []; pageFn = seq(30);
    Focas.prototype.readtlinfo = async () => { throw new Error('cnc_rdtlinfo: CNC returned EW_NOOPT (6)'); };
    Focas.prototype.readngrp   = async () => 30;
    warnings.length = 0;
    tl = (await poll({})).payload;
    check(tl.max_group === 0 && !('errors' in tl),
          `max_group falls back to 0 with no error channel: ${tl.max_group}`);
    check(warnings.some(w => /readtlinfo/.test(w) && /EW_NOOPT/.test(w)),
          `the reason goes to the node log: ${JSON.stringify(warnings)}`);
    check(tl.groups.length === 30 && tl.using_group === 2, 'the groups still come back');
}

// ── Section 4: All Data ───────────────────────────────────────────────────────
async function allData() {
    h('4 — All Data carries axes_data and tool_life');
    stubPeripherals();
    modelStubs([g(1, 500, 412), g(2, 500, 0)]);
    makeNode('all');
    warnings.length = 0;          // section 3b deliberately left a warning behind
    const p = (await poll({})).payload;

    check(p.axes_data && Array.isArray(p.axes_data.servo_load_percents) && p.axes_data.servo_load_percents.length === 3,
          `axes_data present (servo_load_percents = ${JSON.stringify(p.axes_data && p.axes_data.servo_load_percents)})`);
    check(p.axes_data && Array.isArray(p.axes_data.servo_axes) && p.axes_data.servo_axes.length === 3,
          `servo_axes carries one name per value: ${JSON.stringify(p.axes_data && p.axes_data.servo_axes)}`);
    check(p.axes_data && Array.isArray(p.axes_data.spindle_load_percents) &&
          Array.isArray(p.axes_data.spindle_names) && p.axes_data.spindle_names[0] === 'S',
          `spindle names sit beside the values: ${JSON.stringify(p.axes_data && p.axes_data.spindle_names)}`);
    // Every array and its name list must be the same length, or a consumer indexing them
    // together reads the wrong axis. That is the whole risk of a flat payload.
    check(p.axes_data && p.axes_data.servo_load_percents.length === p.axes_data.servo_axes.length &&
          p.axes_data.servo_current_amps.length === p.axes_data.servo_axes.length &&
          p.axes_data.spindle_load_percents.length === p.axes_data.spindle_names.length,
          `values and names are the same length on every meter`);
    // The record shape is gone, and so are the six older flat keys: each would be a second
    // name for one reading, which is how two fields go out of step.
    const gone = ['servo_load', 'servo_current', 'spindle_load', 'servo_load_percent',
                  'servo_load_axes', 'spindle_load_percent',
                  'spindle_load_names', 'servo_load_current_amps'];
    check(gone.every(k => !(k in (p.axes_data || {}))),
          `the old load keys are gone (${gone.filter(k => k in (p.axes_data || {})).join(',') || 'none left'})`);
    check(p.axes_data && Array.isArray(p.axes_data.servo_current_amps) &&
          p.axes_data.servo_current_amps.length === 3,
          `servo_current_amps has one value per axis: ${JSON.stringify(p.axes_data && p.axes_data.servo_current_amps)}`);
    check(p.tool_life && p.tool_life.group_count === 2 && p.tool_life.using_group === 2,
          `tool_life present (group_count = ${p.tool_life && p.tool_life.using_group})`);
    check(p.feedrate_spindle && 'actual_feedrate_mm_min' in p.feedrate_spindle, 'feedrate_spindle kept');
    check(p.errors && Object.keys(p.errors).length === 0, 'All Data reports errors {} on a clean run');
    check(warnings.length === 0, `no field degraded (warnings: ${JSON.stringify(warnings)})`);
}

// ── Section 5: failure shapes ─────────────────────────────────────────────────
async function failureShapes() {
    h('5 — reqErr names the three failure shapes');
    Object.assign(Focas.prototype, real);                  // back to the real readers
    const f = new Focas('stub', 1);

    Focas.prototype._reqSingle = async () => ({ len: -1, ftype: 0x2103, raw: Buffer.from([0, 0, 0xff, 0xef, 0, 1, 0, 0]) });
    let m = await f.readgrpinfo4(1).then(() => '(no throw)', e => e.message);
    check(/unexpected reply frame 0x2103/.test(m) && /head=/.test(m), `over-range reply: ${m}`);

    Focas.prototype._reqSingle = async () => ({ len: -1 });
    m = await f.readgrpinfo4(1).then(() => '(no throw)', e => e.message);
    check(/malformed or empty response frame/.test(m), `plain non-answer: ${m}`);

    Focas.prototype._reqSingle = async () => ({ len: 0, error: 6, data: Buffer.alloc(8) });
    m = await f.readgrpinfo4(1).then(() => '(no throw)', e => e.message);
    check(/CNC returned EW_NOOPT \(6\)/.test(m), `CNC status: ${m}`);

    Focas.prototype._reqSingle = async () => ({ len: 0, error: 6, data: Buffer.alloc(8) });
    m = await f.readtlinfo().then(() => '(no throw)', e => e.message);
    check(/cnc_rdtlinfo: CNC returned EW_NOOPT \(6\)/.test(m), `tool-life read: ${m}`);

    // ── the load record must never claim a value it cannot name ─────────────
    // `{ name: null, percent: 42 }` reads as "a real reading, owner unknown", which
    // is more misleading than a null field. Fewer names than values has to raise.
    h('6 — a load record never carries a value without its name');
    Focas.prototype.readsvmeter      = async () => [10, 20, 30];
    Focas.prototype.readservocurrent = async () => [1, 2, 3];
    Focas.prototype.readspmeter      = async () => [40];
    Focas.prototype.readaxisnames    = async () => ['X'];      // one name for three axes
    Focas.prototype.readspindlenames = async () => [];        // no name for the spindle

    makeNode('axes_data');
    for (const [sub, re] of [['servo_load', /cnc_rdaxisname: 1 names for 3 axes \(servo_load\)/],
                             ['servo_current', /cnc_rdaxisname: 1 names for 3 axes \(servo_current\)/],
                             ['spindle_load', /cnc_rdspdlname: 0 names for 1 spindles/]]) {
        let err = null;
        try { await poll({ subtype: sub }); } catch (e) { err = e.message; }
        check(re.test(err || ''), `${sub} raises when the names do not cover the values: ${err || '(no throw)'}`);
    }

    // ── the truncated reply, which is the case the cache used to hide ────────
    // The two meters get their value count from the REPLY LENGTH, not from cnc_rdaxisnum,
    // so one of them can come back short. servo_load runs first and seeds the name cache;
    // if the length check only happened there, servo_current would then be handed a
    // longer name list than it has values and the payload would go out mismatched and
    // silent. Both arrays must still line up.
    h('6b — a short reply on one meter does not misalign the other');
    Focas.prototype.readsvmeter      = async () => [20, 61, 11];              // 3 of 5 axes
    Focas.prototype.readservocurrent = async () => [2.67, 8.93, 3.07, 0, 1.49]; // all 5
    Focas.prototype.readspmeter      = async () => [0];
    Focas.prototype.readaxiscount    = async () => 5;
    Focas.prototype.readaxisnames    = async () => ['X', 'Y', 'Z', 'B', 'X2'];
    Focas.prototype.readspindlenames = async () => ['S'];

    makeNode('all');
    warnings.length = 0;
    Focas.prototype.readpmctitle = async () => ({ mtb: '', machine: '', type: '', prgno: '',
        prgvers: '', prgdraw: '', date: '', design: '', written: '', remarks: '' });
    const q = (await poll({})).payload;
    // One `servo_axes` cannot index two arrays of different lengths, so `All Data`
    // degrades the whole block rather than publishing a mismatch. A single-subtype
    // read still works — the shortened meter just carries its own shorter name list.
    check(q.axes_data === null,
          `All Data nulls axes_data when the two meters disagree (${JSON.stringify(q.axes_data && Object.keys(q.axes_data))})`);
    check(q.errors && /disagree on the axis count/.test(JSON.stringify(q.errors.axes_data || {})),
          `the reason names the truncated reply: ${JSON.stringify(q.errors && q.errors.axes_data)}`);

    // The shortened meter alone is still usable: its own name list is sliced to its own
    // length, so it indexes correctly even when cnc_rdaxisnum says there are more axes.
    makeNode('axes_data');
    const one = (await poll({ subtype: 'servo_load' })).payload;
    check(one.servo_load_percents.length === 3 && one.servo_axes.length === 3,
          `a lone short meter carries 3 names for 3 values: ` +
          `${JSON.stringify(one.servo_load_percents)} ${JSON.stringify(one.servo_axes)}`);
}

(async () => {
    require(path.join(__dirname, '..', 'fanuc-focas.js'))(RED);

    await offsets();
    await model();
    await geometricZ();
    await paging();
    await allData();
    await failureShapes();

    Object.assign(Focas.prototype, real);                  // leave nothing stubbed
    h(failures === 0 ? `PASS — ${checks}/${checks} checks`
                     : `FAIL — ${failures} of ${checks} checks failed`);
    process.exit(failures === 0 ? 0 : 1);
})().catch(e => { console.error('\nFATAL:', e && e.stack ? e.stack : e); process.exit(1); });
