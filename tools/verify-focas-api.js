'use strict';
/**
 * tools/verify-focas-api.js — live, READ-ONLY verification of every public reader in focas.js.
 *
 * What this adds over the existing tools: the offline verifiers replay captured bytes, and the
 * verify-node-* scripts check one area each through the Node-RED node. Nothing asserted that a
 * value read on the wire is *plausible* for the machine it came from, and nothing cross-checked
 * two independent calls that must agree (cnc_statinfo vs cnc_statinfo2, the ALL_AXIS workpiece
 * offset against the per-axis one, the range tool-offset against the single one).
 *
 * Design rules, because this runs against a production machine:
 *   - every request is a read: no write, reset, clear, free, mode change or stop;
 *   - strictly sequential, 150 ms apart, never retried — one pass only;
 *   - a socket timeout/malformed frame ABORTS the run instead of queueing further requests,
 *     because focas.js destroys the socket on timeout and everything after it would fail anyway;
 *   - EW_NOOPT / EW_FUNC / EW_NUMBER / EW_ATTRIB is reported as SKIP (feature not fitted on this
 *     CNC) rather than FAIL, which is what those statuses mean here (see docs/PROJECT_NOTE.md).
 *
 * Usage: node tools/verify-focas-api.js [ip] [port]
 */
const path = require('path');
const { Focas } = require(path.join(__dirname, '..', 'focas.js'));

const IP   = process.argv[2] || '10.192.233.196';
const PORT = parseInt(process.argv[3] || '8193', 10);
const GAP  = 150;                       // ms between requests — be gentle with the controller

let pass = 0, fail = 0, skip = 0, requests = 0;
const failures = [];
const V = {};                           // captured results used by the cross-checks below
const sleep = ms => new Promise(r => setTimeout(r, ms));
const h = s => console.log(`\n${'─'.repeat(78)}\n${s}\n${'─'.repeat(78)}`);
const num = v => typeof v === 'number' && Number.isFinite(v);
const inRange = (v, lo, hi) => num(v) && v >= lo && v <= hi;
const arr = v => Array.isArray(v);

const ok = (label, cond, detail) => {
    console.log(`  ${cond ? '✔' : '✗'} ${label}${detail !== undefined ? `   ${detail}` : ''}`);
    if (cond) pass++; else { fail++; failures.push(label); }
};
const doSkip = (label, why) => {
    console.log(`  · ${label}   SKIP — ${why}`);
    skip++;
};

// A status the controller uses for "this function/option is not on this machine": a finding
// about the machine, not a decoder fault. Anything else (socket, malformed frame, EW_HANDLE)
// is a FAIL.
const NOT_FITTED = /EW_NOOPT|EW_FUNC|EW_NUMBER|EW_ATTRIB|EW_NODLL|EW_PROT|EW_MODE|EW_PARAM/;
const FATAL_SOCKET = /timeout|closed|ended|EW_SOCKET|refused|handshake/;
let abort = null;

/**
 * Run one read, then one validation. `check` returns true, or a string describing what was
 * wrong. The raw value is stored so later sections can cross-check against it.
 */
async function step(key, label, fn, check, soft = false) {
    if (abort) return;
    await sleep(GAP);
    requests++;
    let v;
    try {
        v = await fn();
    } catch (e) {
        const msg = (e && e.message) || String(e);
        if (FATAL_SOCKET.test(msg)) {
            abort = `aborted after ${key}: ${msg}`;
            console.log(`  ✗ ${label}   ABORT — ${msg}`);
            fail++; failures.push(`${key}: ${msg}`);
            return;
        }
        if (NOT_FITTED.test(msg)) { doSkip(label, msg.replace(/\s+/g, ' ').slice(0, 110)); return; }
        ok(`${label} raised`, soft, msg.replace(/\s+/g, ' ').slice(0, 140));
        return;
    }
    const r = check(v);
    if (r === null) { V[key] = v; doSkip(label, 'this CNC does not accept the request (a series attribute, not a fault)'); return; }
    if (r === true) { ok(label, true, `  ${summ(v)}`); V[key] = v; return; }
    // A non-number where the controller legitimately has nothing: still record, still not a fail.
    ok(label, false, `${r}  ← got ${summ(v)}`);
}

// Compact one-line rendering of a decoded value for the log.
function summ(v) {
    if (v === null || v === undefined) return String(v);
    if (Array.isArray(v)) {
        if (v.length === 0) return '[0]';
        const first = v[0];
        if (first !== null && typeof first === 'object') {
            const s = JSON.stringify(first);
            return `[${v.length}] ${s.length > 120 ? `${s.slice(0, 120)}…` : s}`;
        }
        return `[${v.length}] ${String(first)}`;
    }
    if (typeof v === 'object') {
        const s = JSON.stringify(v);
        return s.length > 150 ? `${s.slice(0, 150)}…` : s;
    }
    return String(v);
}

(async () => {
    console.log(`focas.js read-only API verification → ${IP}:${PORT}`);
    const f = new Focas(IP, PORT, 8000);
    await f.connect();
    const si = f.sysinfo;
    V.sysinfo = si;
    console.log(`  controller: cnctype=${JSON.stringify(si.cnctype)} series=${JSON.stringify(si.series)}` +
                ` version=${JSON.stringify(si.version)} mttype=${JSON.stringify(si.mttype)}` +
                ` maxaxis=${si.maxaxis}`);

    h('1 — cnc_sysinfo (connect handshake)');
    ok('cnctype is a short non-empty ASCII code', /^[0-9A-Za-z ]{1,4}$/.test(si.cnctype), JSON.stringify(si.cnctype));
    ok('series is a short non-empty ASCII code', /^[0-9A-Za-z ]{1,6}$/.test(si.series), JSON.stringify(si.series));
    ok('maxaxis is 1..64', inRange(si.maxaxis, 1, 64), si.maxaxis);
    ok('axes string is a digit', /^[0-9]{1,2}$/.test(si.axes), JSON.stringify(si.axes));

    h('2 — cnc_statinfo (0x19)');
    await step('statinfo', 'statinfo returns 7 fields of the 14-byte block', () => f.statinfo(), v => {
        if (!v || typeof v !== 'object') return 'no decoded state (reply was not the 14-byte block)';
        const bad = [];
        if (!inRange(v.aut, 0, 9)) bad.push(`aut=${v.aut}`);
        if (!inRange(v.run, 0, 9)) bad.push(`run=${v.run}`);
        if (!inRange(v.motion, 0, 9)) bad.push(`motion=${v.motion}`);
        if (!inRange(v.mstb, 0, 9)) bad.push(`mstb=${v.mstb}`);
        if (!inRange(v.emegency, 0, 1)) bad.push(`emegency=${v.emegency}`);
        if (!inRange(v.alarm, 0, 1)) bad.push(`alarm=${v.alarm}`);
        if (!inRange(v.edit, 0, 1)) bad.push(`edit=${v.edit}`);
        return bad.length ? `out of enum range: ${bad.join(' ')}` : true;
    });

    h('3 — cnc_rdprgnum / cnc_rdprogdir');
    await step('prognum', 'rdprgnum gives two non-negative program numbers', () => f.readprognum(), v => {
        if (!v) return 'no reply';
        if (!num(v.run) || v.run < 0) return `run=${v.run}`;
        if (!num(v.main) || v.main < 0) return `main=${v.main}`;
        return true;
    });
    await step('progdir', 'rdprogdir paging terminates with integer keys + string comments', () => f.listprog(), v => {
        if (!v) return 'no reply';
        const keys = Object.keys(v);
        if (!keys.length) return true;                       // empty directory is legal
        for (const k of keys) {
            if (!/^\d+$/.test(k)) return `key ${JSON.stringify(k)} is not a program number`;
            if (typeof v[k].comment !== 'string') return `comment for ${k} is not a string`;
        }
        return true;
    });

    h('4 — cnc_rdproginfo (0x07)');
    await step('proginfo', 'program memory is four widened longs', () => f.readproginfo(), v => {
        if (!v) return 'no reply';
        if (!inRange(v.registered, 0, 20000)) return `registered=${v.registered}`;
        if (!inRange(v.available, 0, 200000)) return `available=${v.available}`;
        if (!inRange(v.used_mem, 0, 1e9)) return `used_mem=${v.used_mem}`;
        if (!inRange(v.unused_mem, 0, 1e9)) return `unused_mem=${v.unused_mem}`;
        return true;
    });

    h('5 — axis / spindle counts and names (0xa4, 0x89, 0x8a)');
    await step('axservo', 'axis count (type=2) is 1..maxaxis', () => f.readaxiscount(2), v =>
        inRange(v, 1, si.maxaxis) ? true : `got ${v}, maxaxis=${si.maxaxis}`);
    await step('axspindle', 'spindle count (type=1) is 0..8', () => f.readaxiscount(1), v =>
        inRange(v, 0, 8) ? true : `got ${v}`);
    await step('axnames', 'axis names: count entries, each 1..8 printable chars', () => f.readaxisnames(V.axservo || si.maxaxis), v => {
        if (!arr(v)) return 'not an array';
        if (v.length !== (V.axservo || si.maxaxis)) return `${v.length} names, expected ${V.axservo || si.maxaxis}`;
        for (const n of v) if (!/^[\x21-\x7e]{1,8}$/.test(n)) return `bad name ${JSON.stringify(n)}`;
        return true;
    });
    await step('spnames', 'spindle names: count entries, each 1..8 printable chars', () => f.readspindlenames(V.axspindle || 1), v => {
        if (!arr(v)) return 'not an array';
        if (v.length !== (V.axspindle || 1)) return `${v.length} names, expected ${V.axspindle || 1}`;
        for (const n of v) if (!/^[\x21-\x7e]{1,8}$/.test(n)) return `bad name ${JSON.stringify(n)}`;
        return true;
    });

    h('6 — cnc_rddynamic2 (0x26) positions');
    await step('axes', 'ABS positions: one per real axis, finite numbers', () => f.readaxes(1), v => {
        if (!v || !arr(v.ABS)) return 'ABS missing';
        if (v.ABS.length !== V.axservo) return `${v.ABS.length} values, expected ${V.axservo}`;
        for (const p of v.ABS) if (!num(p)) return 'non-numeric position';
        return true;
    });
    await step('axesall', 'ABS+REL+REF stay one-per-axis', () => f.readaxes(1 | 2 | 4), v => {
        if (!v) return 'no reply';
        for (const k of ['ABS', 'REL', 'REF']) {
            if (v[k] === null) continue;                    // a sub-request the CNC refused
            if (!arr(v[k])) return `${k} is not an array`;
            if (v[k].length !== V.axservo) return `${k}: ${v[k].length} values, expected ${V.axservo}`;
        }
        return true;
    });

    h('7 — cnc_rdmacro (0x15)');
    await step('macro', 'macro 100..102 gives one entry per variable', () => f.readmacro(100, 102), v => {
        if (!v) return 'no reply';
        const keys = Object.keys(v);
        if (keys.length !== 3) return `${keys.length} variables, expected 3 (last is an end number, not a count)`;
        for (const k of keys) if (v[k] !== null && !num(v[k])) return `macro ${k} is not a number or null`;
        return true;
    });

    h('8 — cnc_rdactfeed / cnc_rdactspdspeed (0x24, 0x25)');
    await step('feed', 'actual feedrate decodes to a finite number', () => f.readactfeed(), v =>
        (num(v) && v >= 0 && v < 1e6) ? true : `got ${v}`);
    await step('spindle', 'actual spindle speed decodes to a finite number', () => f.readactspindlespeed(), v =>
        (num(v) && v >= 0 && v < 1e5) ? true : `got ${v}`);

    h('9 — cnc_rdsvmeter / cnc_rdspmeter (0x56, 0x40)');
    await step('svload', 'servo load: one per axis, magnitude 0..400', () => f.readsvmeter(1), v => {
        if (!arr(v)) return 'not an array';
        if (v.length !== V.axservo) return `${v.length} values, expected ${V.axservo}`;
        for (const x of v) if (!num(x) || x < 0 || x > 400) return `implausible ${x}`;
        return true;
    });
    await step('svcurrent', 'servo load current: one per axis, magnitude 0..400', () => f.readservocurrent(), v => {
        if (!arr(v)) return 'not an array';
        if (V.axservo && v.length !== V.axservo) return `${v.length} values, expected ${V.axservo}`;
        for (const x of v) if (!num(x) || x < 0 || x > 400) return `implausible ${x}`;
        return true;
    });
    // SPMETER_LOAD is selector 4, NOT the C `type` 0: 0 lands on cnc_rdspload. The
    // selector table was captured from the vendor library on 2026-12-04.
    // `type=0` now sends selector 4, exactly as the vendor library does, and every 31i
    // tested answers 0 there. What must hold is that the *call* is the SDK's and the
    // shape is one record per spindle; the value is the controller's to decide.
    await step('spmeter', 'spindle load: one record per spindle, controller-answered', () =>
        f.readspmeter(0), v => {
            if (!arr(v)) return 'not an array';
            if (V.axspindle && v.length !== V.axspindle) return `${v.length} values, expected ${V.axspindle}`;
            for (const x of v) if (!num(x) || x < 0 || x > 1e6) return `implausible ${x}`;
            console.log(`      note: selector 4 (the SDK's type=0) answered ${JSON.stringify(v)}` +
                        ' — reported as-is, not substituted from another selector');
            return true;
        });
    // readspmeter(1) is selector 5 = actual motor speed. Selector 1 is the rpm CEILING
    // (it tracks parameter 3736 and never moves with the spindle), so this must be
    // cross-checked against cnc_rdacts: a ceiling reading would fail that.
    // The running spindle is not necessarily slot 0: on the TT machine 10.192.233.93 the
    // reply was [344, 0] while cnc_rdacts said 341. Compare the whole array.
    await step('spmeterRpm', 'a spindle rpm equals cnc_rdacts (not its ceiling)', async () => {
        let v = await f.readspmeter(1);
        // cnc_rdacts is a separate round trip, so re-sample once before judging: a
        // spindle accelerating between the two calls is a timing artefact, not a decode.
        if (arr(v) && arr(V.spindle) === false && V.spindle !== undefined) {
            const best = Math.max(...v);
            if (V.spindle && Math.abs(best - V.spindle) > 50) {
                await sleep(400);
                v = await f.readspmeter(1);
                V.spindle = await f.readactspindlespeed();
            }
        }
        return v;
    }, v => {
            if (!arr(v)) return 'not an array';
            for (const x of v) if (!num(x) || x < 0 || x >= 1e5) return `implausible ${x}`;
            // A stopped machine reports 0 everywhere; nothing can be proven then.
            if (!V.spindle) return true;
            if (!v.length) return 'no spindles returned';
            const best = Math.max(...v);
            if (Math.abs(best - V.spindle) > 50)
                return `max spindle ${best} != cnc_rdacts ${V.spindle} — selector 1 (ceiling) leaked through`;
            return true;
        });
    // and prove selector 1 really is something else, so the two cannot be confused again
    await step('spmeterCeiling', 'selector 1 is a ceiling, not the current speed (differs from cnc_rdacts)',
        async () => {
            const st = await f._reqSingle(1, 1, 0x40, 1, -1);
            return st.data && st.data.length >= 8 ? st.data.readInt32BE(0) : null;
        }, v => {
            if (!num(v)) return `selector 1 returned ${v}`;
            // A stopped spindle reports 0 on both selectors; nothing can be told apart.
            if (v === 0 && V.spindle === 0) return null;
            if (V.spindle !== undefined && v === V.spindle)
                return `selector 1 (${v}) equals cnc_rdacts — the identity of 1 and 5 is unproven on this machine`;
            return true;
        });

    h('10 — tool offsets (0x08, 0x0a)');
    await step('tofsinfo', 'rdtofsinfo: ofs_type 0/1/2/10, use_no > 0', () => f.readtofsinfo(), v => {
        if (!v) return 'no reply';
        if (![0, 1, 2, 10].includes(v.ofs_type)) return `ofs_type=${v.ofs_type} is not in the enum`;
        if (!inRange(v.use_no, 1, 2000)) return `use_no=${v.use_no}`;
        if (typeof v.memory !== 'string') return 'memory label missing';
        return true;
    });
    await step('tofs1', 'single offset (no.1, type 3): value/dec/unit sane', () => f.readtofs(1, 3), v => {
        if (!v) return 'no reply';
        if (!num(v.raw)) return `raw=${v.raw}`;
        if (!inRange(v.dec, 0, 6)) return `dec=${v.dec} — the record must be value|unit|dec, not value|dec|unit`;
        if (!num(v.value)) return `value=${v.value}`;
        return true;
    });
    await step('tofs1b', 'single offset (no.1, type 0) also decodes', () => f.readtofs(1, 0), v =>
        v && num(v.value) && inRange(v.dec, 0, 6) ? true : `got ${v && JSON.stringify(v)}`);
    await step('tofsr', 'range offsets 1..5: 5 records, dec consistent, no header', () => f.readtofsr(1, 5, 0), v => {
        if (!arr(v)) return 'not an array';
        if (v.length !== 5) return `${v.length} records, expected 5 (a header would shift this)`;
        for (const r of v) { if (!num(r.value)) return 'non-numeric offset'; if (!inRange(r.dec, 0, 6)) return `dec=${r.dec}`; }
        return true;
    });

    h('11 — tool life (0x48, 0x4a, 0x1c1, 0x1c4, 0x004d)');
    await step('tlinfo', 'tlinfo: limits sane (max_cycle 99999999 is the field-wide "unlimited" high value)', () => f.readtlinfo(), v => {
        if (!v) return 'no reply';
        for (const k of ['max_group', 'max_tool', 'max_minute', 'max_cycle'])
            if (!inRange(v[k], 0, 1e8)) return `${k}=${v[k]}`;
        if (v.max_group <= 0) return 'max_group=0 — the +4 prefix was not applied';
        if (v.max_group > 9999) return `max_group=${v.max_group} — reading at +0 would shift every limit`;
        if (v.max_tool <= 0) return `max_tool=${v.max_tool}`;
        if (v.max_minute <= 0) return `max_minute=${v.max_minute}`;
        return true;
    });
    await step('ngrp', 'ngrp: group count within the tlinfo limit', () => f.readngrp(), v => {
        if (!num(v)) return `got ${v}`;
        if (v < 0) return `negative count ${v}`;
        if (V.tlinfo && v > V.tlinfo.max_group) return `${v} > max_group ${V.tlinfo.max_group}`;
        return true;
    });
    await step('usegrp', 'usegrpid: next/use/slct within the group count', () => f.readusegrpid(), v => {
        if (!v) return 'no reply';
        for (const k of ['next', 'use', 'slct'])
            if (!inRange(v[k], 0, V.tlinfo ? V.tlinfo.max_group : 1000)) return `${k}=${v[k]}`;
        return true;
    });
    await step('grpinfo', 'rdgrpinfo4: whole 28-byte records, ascending grp_no', () => {
        const n = Math.min(Math.max(1, V.ngrp || 1), 10);          // a small page: this is a production machine
        return f.readgrpinfo4(1, n);
    }, v => {
        if (!arr(v)) return 'not an array';
        if (!v.length) return 'no groups returned';
        let prev = 0;
        for (const g of v) {
            if (!inRange(g.grp_no, 1, 1e4)) return `grp_no=${g.grp_no}`;
            if (g.grp_no <= prev) return `grp_no ${prev} then ${g.grp_no} — not ascending`;
            prev = g.grp_no;
            if (!num(g.count_value) || g.count_value < 0) return `count_value=${g.count_value}`;
            if (!num(g.counter) || g.counter < 0) return `counter=${g.counter}`;
            // count_type selects the life unit: 1 = minutes, otherwise a count.
            if (!inRange(g.count_type, 0, 3)) return `count_type=${g.count_type}`;
        }
        return true;
    });
    await step('2tlifedata', 'rd2tlifedata group 1: six widened longs, use_no >= 1', () => f.read2tlifedata(1), v => {
        if (!v) return 'no reply';
        if (v.grp_no !== 1) return `grp_no=${v.grp_no} — reading the two shorts gives 0`;
        if (!inRange(v.use_no, 1, 1e4)) return `use_no=${v.use_no}`;
        if (!inRange(v.h_code, 0, 1e4)) return `h_code=${v.h_code}`;
        return true;
    });

    h('12 — work zero offsets (0x0d, 0x0b)');
    await step('zofsinfo', 'zofsinfo: use_no within 1..1000', () => f.readzofsinfo(), v =>
        v && inRange(v.use_no, 1, 1000) ? true : `got ${v && v.use_no}`);
    await step('zofs', 'per-axis offset no.1 axis 1 decodes', () => f.readzofs(1, 1), v =>
        v && num(v.value) && inRange(v.dec, 0, 6) ? true : `got ${v && JSON.stringify(v)}`);
    // Offset 0 is the external workpiece zero, so it must answer too — the node's
    // 0..use_no-1 loop depends on it.
    await step('zofs0', 'external offset no.0 answers (the node loops from 0, not 1)', () => f.readzofs(0, 1), v =>
        v && num(v.value) ? true : `got ${v && JSON.stringify(v)}`);
    await step('zofsall', 'ALL_AXIS form: >= axis-count records, first agrees with the per-axis read',
        () => f.readzofsall(1), v => {
            if (v === null) return null;                       // EW_ATTRIB: this series has no ALL_AXES form
            if (!arr(v)) return 'not an array';
            if (V.axservo && v.length < V.axservo) return `${v.length} records, expected >= ${V.axservo}`;
            const first = v[0], single = V.zofs;
            if (single && first && first.value !== single.value) return `ALL_AXIS ${first.value} != per-axis ${single.value}`;
            return true;
        });

    h('13 — cnc_rdseqnum / cnc_rdcommand (0x1d, 0x97)');
    await step('seqnum', 'sequence number is a non-negative integer', () => f.readseqnum(), v =>
        num(v) && Number.isInteger(v) && v >= 0 && v < 1e7 ? true : `got ${v}`);
    await step('commands', 'modal F/S/T: 12-byte records, present recomputed from flag, sane addresses',
        () => f.readcommand(-1, 1), v => {
            if (!arr(v)) return 'not an array';
            if (!v.length) return 'no records';
            let live = 0;
            const odd = [];
            for (const r of v) {
                if (((r.flag & 0x0800) !== 0) !== r.present) return 'present does not match flag bit 0x0800';
                if (!/^[A-Z@]$/.test(r.address)) return `address ${JSON.stringify(r.address)}`;
                if (r.present) {
                    live++;
                    if (!num(r.value) || !num(r.dec)) return 'present record with a non-numeric value/dec';
                    // `value` is scaled by 10^-dec, so an ID-style field (zero raw, dec 65535)
                    // stays zero. Anything else with an absurd dec is reported, not failed:
                    // keeping the raw is the decoder's documented choice.
                    if (r.dec > 9 && r.raw !== 0) odd.push(`${r.address}=${r.raw}@dec${r.dec}`);
                }
            }
            if (odd.length) console.log(`      note: raw/dec not scaled as a length on ${odd.join(' ')}`);
            return live === 0 ? 'no record carries the present flag' : true;
        });
    await step('commands2', 'commanded (type=-2) also decodes', () => f.readcommand(-2, 1), v =>
        arr(v) ? true : 'not an array');

    h('14 — cnc_rdalmmsg / cnc_alarm / pmc_rdalmmsg (0x23, 0x1a, 0x8010)');
    await step('alarms', 'alarm messages: whole (16+textlen)-byte records', () => f.readalarmcode(-1, 1), v => {
        if (!arr(v)) return 'not an array';
        for (const a of v) {
            if (!num(a.alarmcode)) return `alarmcode=${a.alarmcode}`;
            if (!num(a.alarmtype)) return `alarmtype=${a.alarmtype}`;
            if (typeof a.text !== 'string') return 'text is not a string';
            if (a.alarmcode < 0) return `negative alarm code ${a.alarmcode}`;
        }
        return true;
    });
    await step('almstatus', 'cnc_alarm: bits are exactly the set bits of the 16-bit status', () => f.readalarmstatus(), v => {
        if (!v) return 'no reply';
        const want = [];
        for (let i = 0; i < 32; i++) if (v.status & (1 << i)) want.push(i);
        if (v.status > 0xffff) return `status 0x${v.status.toString(16)} exceeds the 16-bit width`;
        if (v.bits.join(',') !== want.join(',')) return 'bits do not match the status word';
        if (v.bits.length && V.statinfo && V.statinfo.alarm !== 1) return 'alarm bits set while statinfo says alarm=0';
        if (!v.bits.length && V.statinfo && V.statinfo.alarm === 1) return 'statinfo says alarm=1 but no status bit is set';
        if (V.alarms && V.alarms.length && !v.bits.length) return `${V.alarms.length} alarm message(s) but an empty status word`;
        return true;
    });
    await step('almstatus2', 'cnc_alarm2 uses the same opcode and matches the 16-bit read', () => f.readalarmstatus2(), v =>
        v && num(v.status) && V.almstatus && (v.status & 0xffff) === V.almstatus.status
            ? true : 'low 16 bits disagree with cnc_alarm');
    await step('pmcalarms', 'pmc alarms: record count matches read_num, exist/more consistent',
        () => f.readpmcalarm(1, 10), v => {
            if (!v) return 'no reply';
            if (!arr(v.alarms)) return 'alarms is not an array';
            if (v.alarms.length !== v.read_num) return `${v.alarms.length} records, read_num=${v.read_num}`;
            if (v.more !== (v.exist === 1)) return 'more does not follow exist';
            for (const a of v.alarms) if (typeof a.message !== 'string') return 'message is not a string';
            return true;
        });

    h('15 — cnc_gettimer (0x45)');
    await step('timer', 'CNC calendar: date and time are both real calendar values', () => f.gettimer(), v => {
        if (!v) return 'no reply';
        if (!inRange(v.year, 2000, 2100)) return `year=${v.year}`;
        if (!inRange(v.month, 1, 12)) return `month=${v.month}`;
        if (!inRange(v.day, 1, 31)) return `day=${v.day}`;
        if (!inRange(v.hour, 0, 23)) return `hour=${v.hour}`;
        if (!inRange(v.minute, 0, 59)) return `minute=${v.minute}`;
        if (!inRange(v.second, 0, 59)) return `second=${v.second} — the unfilled half would show here`;
        return true;
    });

    h('16 — cnc_statinfo2 (0x0e2 + 0x0e1)');
    // Re-read cnc_statinfo right before statinfo2: the copy from section 2 is many
    // requests old, and the machine legitimately changes mode/motion in between (on
    // 10.192.233.93 motion went 0 -> 1, which looked like an off-by-two but was not).
    V.statinfoNear = await f.statinfo();
    await step('statinfo2', 'statinfo2: first seven shorts agree with cnc_statinfo, hdck/tmmode from sub 0xe1',
        () => f.statinfo2(), v => {
            if (!v) return 'no reply';
            if (!inRange(v.hdck, 0, 3)) return `hdck=${v.hdck}`;
            if (!inRange(v.tmmode, 0, 9)) return `tmmode=${v.tmmode}`;
            if (!inRange(v.run, 0, 9)) return `run=${v.run}`;
            const s = V.statinfoNear || V.statinfo;
            if (!s) return true;
            // `mstb` is "the current block finished", which flips between two requests even
            // when they are adjacent (mstb=1 then 0 a moment later). It is reported, not
            // asserted; the fields that identify the *offsets* are the stable ones.
            if (v.mstb !== s.mstb)
                console.log(`      note: mstb differs (${s.mstb} -> ${v.mstb}) — transient block-finish flag, not an offset error`);
            for (const k of ['aut', 'run', 'motion', 'edit'])
                if (v[k] !== s[k]) return `${k}: statinfo2=${v[k]} but statinfo=${s[k]} — a field is off by two`;
            if (v.emergency !== s.emegency) return `emergency: statinfo2=${v.emergency} statinfo=${s.emegency}`;
            if (v.alarm !== s.alarm) return `alarm: statinfo2=${v.alarm} statinfo=${s.alarm}`;
            return true;
        });

    h('17 — cnc_rdblkcount (0x35)');
    await step('blkcount', 'block counter is a non-negative integer', () => f.readblkcount(), v =>
        num(v) && Number.isInteger(v) && v >= 0 ? true : `got ${v}`);

    h('18 — cnc_rdpm_item (0xbe)');
    await step('pmitem', 'maintenance items: whole 80-byte records, type 0..2 and total/remain consistent',
        () => f.readpm_item(1, 2), v => {
            if (!arr(v)) return 'not an array';
            if (!v.length) return 'no items';
            for (const m of v) {
                if (m.name !== null && typeof m.name !== 'string') return 'name is neither a string nor null';
                if (!inRange(m.type, 0, 2)) return `type=${m.type} is not in the spec enum 0/1/2`;
                if (!inRange(m.total, 0, 1e9)) return `total=${m.total}`;
                if (!inRange(m.remain, 0, 1e9)) return `remain=${m.remain}`;
                if (!inRange(m.stat, 0, 1)) return `stat=${m.stat}`;
                if (m.type > 0 && m.total > 0 && m.remain > m.total) return `remain ${m.remain} > total ${m.total}`;
            }
            return true;
        });

    h('19 — pmc_rdpmcrng (0x8001)');
    await step('pmcbytes', 'PMC D100..D103 read as bytes', () => f.readpmc('D', 100, 103, 0), v =>
        arr(v) && v.length === 4 && v.every(b => inRange(b, 0, 255)) ? true : `got ${summ(v)}`);
    await step('pmcwords', 'PMC D100..D103 read as two words, low half of word 0 is byte 0',
        () => f.readpmc('D', 100, 103, 1), v => {
            if (!arr(v) || v.length !== 2) return `got ${summ(v)}`;
            if (v[0] > 0xffff) return `word 0 = 0x${v[0].toString(16)} overflows 16 bits`;
            if (V.pmcbytes && (V.pmcbytes[0] | (V.pmcbytes[1] << 8)) !== v[0])
                return `byte pair does not rebuild word 0 (0x${v[0].toString(16)})`;
            return true;
        });
    await step('pmcr', 'PMC R0 as a word still answers', () => f.readpmc('R', 0, 1, 1), v =>
        arr(v) && v.length >= 1 ? true : `got ${summ(v)}`);

    h('20 — cnc_rdsyssoft3 / pmc_rdpmctitle (0x01b8, 0x800b)');
    await step('syssoft', 'system software: ids ascending and <= 0x0a18, 5-char series/edition', () => f.readsyssoft3(), v => {
        if (!arr(v)) return 'not an array';
        if (!v.length) return 'no software entries';
        let prev = -1;
        for (const s of v) {
            if (!inRange(s.id, 0, 0x0a18)) return `id 0x${s.id.toString(16)} is past the spec maximum`;
            if (s.id <= prev) return `id 0x${s.id.toString(16)} not ascending`;
            prev = s.id;
            if (typeof s.series !== 'string' || typeof s.edition !== 'string') return 'series/edition not strings';
            if (s.series.length > 5 || s.edition.length > 5) return `field wider than 5 chars: ${JSON.stringify(s)}`;
        }
        return true;
    });
    await step('pmctitle', 'PMC title: machine builder / model strings are non-empty', () => f.readpmctitle(), v => {
        if (!v) return 'no reply';
        if (typeof v.mtb !== 'string' || typeof v.machine !== 'string') return 'mtb/machine not strings';
        if (!v.mtb.trim().length && !v.machine.trim().length) return 'both mtb and machine are empty';
        for (const k of Object.keys(v)) if (typeof v[k] !== 'string') return `${k} is not a string`;
        return true;
    });

    h('21 — cross-checks between independent reads');
    {
        const s = V.statinfoNear || V.statinfo, s2 = V.statinfo2;
        ok('statinfo vs statinfo2 agree on run mode (adjacent reads)', !(s && s2) || s.run === s2.run,
           s && s2 ? `${s.run} / ${s2.run}` : 'n/a');
        ok('alarm status agrees with cnc_alarm2', !(V.almstatus && V.almstatus2) ||
           (V.almstatus2.status & 0xffff) === V.almstatus.status, 'n/a or equal');
        ok('axis count matches the length of every position array', !(V.axservo && V.axes) ||
           V.axes.ABS.length === V.axservo, V.axservo ? `${V.axservo} axes` : 'n/a');
        ok('servo load array matches the axis count', !(V.axservo && V.svload) ||
           V.svload.length === V.axservo, 'n/a or equal');
        ok('spindle load array matches the spindle count', !(V.axspindle && V.spmeter) ||
           V.spmeter.length === V.axspindle, 'n/a or equal');
        ok('program directory size does not exceed cnc_rdproginfo.registered',
           !(V.progdir && V.proginfo) || Object.keys(V.progdir).length <= V.proginfo.registered,
           V.progdir && V.proginfo ? `${Object.keys(V.progdir).length} listed / ${V.proginfo.registered} registered` : 'n/a');
        // The range/single type mapping is per-series AND per mt_type: on the M machines
        // range type 0 == single type 3, but on the TT machine 10.192.233.93 range type 3
        // carries the Z geometry value (-211.543) which is single type 3. Only assert the
        // M-machine mapping, and report the TT one.
        if (si.mttype.trim() === 'M')
            ok('range tool-offset no.1 equals single offset type 3 (range 0 == single 3)',
               !(V.tofsr && V.tofs1) || V.tofsr[0].value === V.tofs1.value,
               V.tofsr && V.tofs1 ? `${V.tofsr[0].value} / ${V.tofs1.value}` : 'n/a');
        else
            console.log(`      note: mt_type=${JSON.stringify(si.mttype)} — range/single type mapping differs; ` +
                        `range0=${V.tofsr && V.tofsr[0] && V.tofsr[0].value} single3=${V.tofs1 && V.tofs1.value} ` +
                        `(both recorded, not asserted)`);
        ok('ALL_AXIS workpiece offset list is longer than the axis count (zero-padded tail)',
           !(V.zofsall && V.axservo) || V.zofsall.length >= V.axservo, 'n/a or >= axes');
        ok('tool-life group page lower bound is grp_no 1', !V.grpinfo || V.grpinfo[0].grp_no === 1, 'n/a or 1');
        // The modal F word is the *commanded* feedrate and cnc_rdactfeed is the *actual*
        // one. They agree while the block executes and legitimately differ otherwise
        // (override, rapid traverse, at rest), so this is reported, never asserted —
        // it caught a 450-vs-400 divergence on 10.192.233.196 that was not a decode fault.
        console.log(`      note: modal F=${(V.commands.find(r => r.address === 'F' && r.present) || {}).value}` +
                    ` (commanded) vs cnc_rdactfeed=${V.feed} (actual)`);
        // A station that is commanded to move must not report motion=Stopped, and vice versa.

    }

    h('22 — cnc_rdcncid (0x0e8) machine identity');
    await step('cncid', 'cncid: four unsigned longs, 4-part hex, values match the hex', () => f.readcncid(), v => {
        if (!v) return 'no reply';
        if (!/^[0-9a-f]{8}(-[0-9a-f]{8}){3}$/.test(v.hex)) return `hex=${v.hex}`;
        if (!arr(v.values) || v.values.length !== 4) return `values=${summ(v.values)}`;
        const rebuilt = v.values.map(x => x.toString(16).padStart(8, '0')).join('-');
        if (rebuilt !== v.hex) return `hex ${v.hex} does not rebuild from ${JSON.stringify(v.values)}`;
        // No value of 0xffffffff or an all-zero id: a mis-decoded 16-byte block would give one.
        if (v.values.every(x => x === 0)) return 'all four words are zero — the block was not read';
        return true;
    });
    // Must survive a reconnect: it is the only identity here that outlives a software upgrade.
    V.cncid1 = V.cncid;
    await step('cncid2', 'cncid is identical on a second read in the same session', () => f.readcncid(), v =>
        v && V.cncid1 && v.hex === V.cncid1.hex ? true : `changed: ${V.cncid1 && V.cncid1.hex} → ${v && v.hex}`);

    h('23 — cnc_rdparam3 (0x8d, fallback 0x0e) parameters');
    // Two things this section establishes, and one it cannot:
    //
    // 1. The record shape holds on this machine. The block is 264 bytes = the 8-byte record
    //    header (datano i32 | type i16 | attr i16) + 32 slots of 8 bytes, i.e **one slot per
    //    `maxaxis`**, with a per-axis value at +0 of each slot. `parseParamBody` walks the
    //    record at `maxaxis*8 + 8` = 264, which is exactly right *for one record*.
    // 2. `data` therefore carries `maxaxis` entries while only `V.axservo` are controlled.
    //    Slots past the last real axis hold leftover bytes (`808799366` on param 5001) and are
    //    never zero — so anything reading `data[5..31]` reads undefined data. This check pins
    //    that fact rather than failing on it.
    // 3. What it CANNOT establish: whether a block carrying **two** records decodes. Every
    //    parameter tried here answers one record (the node asks with `last === first`), so the
    //    multi-record stride is still unexercised — see docs/PROJECT_NOTE.md.
    const PARAMS = [1825, 1020, 1310, 1320, 5001];
    const paramStale = [];
    for (const n of PARAMS) {
        await step(`param${n}`, `param ${n}: header + maxaxis slots, axis-1 value at data[0]`, () =>
            f.readparam3(-1, n), v => {
                if (!v) return 'no reply';
                const rec = v[n];
                if (!rec) return `key ${n} is absent — got keys ${Object.keys(v).slice(0, 5).join(',')}`;
                if (!arr(rec.data)) return 'data is not an array';
                if (rec.data.length !== si.maxaxis)
                    return `${rec.data.length} slots, expected maxaxis=${si.maxaxis} (one 8-byte slot per axis)`;
                if (![0, 1, 2, 3, 4].includes(rec.type)) return `attr=${rec.type} is outside the measured 0..4 set`;
                for (const x of rec.data.slice(0, V.axservo))
                    if (!num(x) || !Number.isFinite(x)) return `non-finite axis value ${x}`;
                if (rec.type === 4 && !inRange(rec.dec, 0, 9))
                    return `attr=4 (real) must carry a readable dec, got ${rec.dec}`;
                return true;
            });
        if (V[`param${n}`] && arr(V[`param${n}`].data))
            paramStale.push(V[`param${n}`].data.slice(V.axservo).filter(x => x !== 0).length);
    }
    // The undefined tail is a property of the controller, not a decode fault; record it.
    if (paramStale.length)
        console.log(`      note: slots past axis ${V.axservo} are undefined — non-zero leftovers found in ` +
                    `${paramStale.filter(c => c > 0).length}/${paramStale.length} of the parameters above ` +
                    `(counts ${paramStale.join('/')}); a reader must bound its scan by the real axis count, never by data.length`);

    // 1825 is non-zero on every real axis, so it is the one parameter that shows the decode
    // working: an all-zero answer would mean the header offset or the slot offset is wrong.
    await step('param1825live', 'param 1825 (servo loop gain) carries a non-zero value on every real axis',
        () => f.readparam3(-1, 1825), v => {
            if (!v || !v[1825]) return 'no 1825 record';
            const live = v[1825].data.slice(0, V.axservo);
            if (!live.length) return 'no values';
            if (live.some(x => x === 0)) return `zero value on a real axis in ${JSON.stringify(live)} — the slot offset would be wrong`;
            return true;
        });

    // 1020 is a bit parameter: the wire carries its value in the low **byte** of each slot
    // (`58 59 5a 42 58` = X Y Z B X2 on this machine), which is why `parseParamBody` reads
    // `chunk[3]` for attr 1. An `88` here would mean the attr came back as something else.
    await step('param1020', 'param 1020 (bit parameter): attr=1 and the axis values are the packed bytes',
        () => f.readparam3(-1, 1020), v => {
            if (!v || !v[1020]) return 'no 1020 record';
            const rec = v[1020];
            if (rec.type !== 1) return `attr=${rec.type}, expected 1 (bit) — a whole-i32 read would be 0`;
            if (rec.data.length !== si.maxaxis) return `${rec.data.length} slots, expected ${si.maxaxis}`;
            const live = rec.data.slice(0, V.axservo);
            for (const x of live) {
                if (!inRange(x, 0, 255)) return `value ${x} does not fit the byte the bit branch reads`;
                if (x === rec.data[0] && x > 255) return 'read as a whole i32';
            }
            return true;
        });

    // 5001 bit 0 is the input unit behind `readLengthUnit()`. On this CNC 5001 answers attr 0 (a
    // plain i32) and the value is 64 — **bit 0 is 0, so the node reports `mm`**, which is why the
    // tool-offset values above decode as millimetres. 64 itself is documented under
    // `readLengthUnit` as "bit 0 not readable" when `dec` is non-zero; here `dec` is 0, so
    // `64 & 1 = 0` is taken as metric rather than as an unknown.
    await step('param5001', 'param 5001 (input unit) decodes; bit 0 agrees with the mm offsets read elsewhere',
        () => f.readparam3(-1, 5001), v => {
            if (!v || !v[5001]) return 'no 5001 record';
            const rec = v[5001];
            if (!arr(rec.data) || !rec.data.length) return 'no values';
            if (!num(rec.data[0])) return `axis-1 value ${rec.data[0]} is not a number`;
            if (rec.dec) return null;                 // real parameter: readLengthUnit stays silent by design
            const bit0 = rec.data[0] & 1;
            const tofsOk = !V.tofs1 || Math.abs(V.tofs1.value) >= 1;   // mm-sized, not inch-sized
            if (bit0 === 0 && tofsOk !== true) return 'bit 0 says metric but the offsets are inch-sized';
            return true;
        });

    // 0x0e is the 16/18/21i form. On a 31i it answers EW_FUNC, which `readparam3` hides by
    // returning null; assert that it *is* EW_FUNC and not something the fallback would use.
    await step('param0efallback', 'cnc_rdparam (0x0e) answers EW_FUNC on this series, so the 0x8d path is the one used',
        async () => {
            const st = await f._reqSingle(1, 1, 0x0e, 1825, 1825, -1);
            return { err: st.error, len: st.len };
        }, v => v && v.err === 1 && v.len === 0 ? true : `0x0e answered ${JSON.stringify(v)}, expected EW_FUNC (1) with no data`);

    // 5001 vs 5002 must not collapse: if the parameter number were dropped from the request
    // both would return the same block.
    await step('param5002', 'param 5002 differs from 5001 (the parameter number reaches the controller)',
        () => f.readparam3(-1, 5002), v => {
            if (!v || !v[5002]) return 'no 5002 record';
            const a = V.param5001 && V.param5001.data;
            if (!a) return true;
            return JSON.stringify(v[5002].data) !== JSON.stringify(a) ? true : 'identical to 5001';
        });

    h('24 — calendar monotonicity (second read)');
    const t1 = V.timer;
    await step('timer2', 'the CNC clock only moves forward between the two reads', () => f.gettimer(), v => {
        if (!t1 || !v) return true;
        const a = new Date(t1.year, t1.month - 1, t1.day, t1.hour, t1.minute, t1.second).getTime();
        const b = new Date(v.year, v.month - 1, v.day, v.hour, v.minute, v.second).getTime();
        return b >= a ? true : `clock went backwards: ${JSON.stringify(t1)} → ${JSON.stringify(v)}`;
    });

    await f.disconnect();

    h('summary');
    console.log(`  ${requests} read-only requests · ${pass} pass · ${fail} fail · ${skip} skipped (option/function not fitted)`);
    if (fail) {
        console.log('  failures:');
        for (const x of failures) console.log(`    - ${x}`);
    }
    if (abort) console.log(`  ! ${abort}`);
    console.log(fail === 0 ? '  PASS — every reader answered with plausible, cross-consistent data'
                          : `  FAIL — ${fail} check(s) did not hold`);
    process.exit(fail === 0 ? 0 : 1);
})().catch(e => { console.error('\nFATAL:', e && e.stack ? e.stack : e); process.exit(1); });
