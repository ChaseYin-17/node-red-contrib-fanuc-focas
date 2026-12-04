'use strict';
/**
 * tools/verify-node-alarms.js — end-to-end regression test for the alarm fix.
 *
 * Drives the *real* node code (fanuc-focas.js) through a stub RED runtime, so it exercises
 * almSeriesGroup() -> fnAlarmMessages() -> Focas.readalarmcode() exactly as Node-RED does.
 *
 * Usage: node tools/verify-node-alarms.js [ip] [port] [cnc_series]
 */
const path = require('path');

const IP         = process.argv[2] || '192.168.100.128';
const PORT       = parseInt(process.argv[3] || '8193', 10);
const CNC_SERIES = process.argv[4] || '16';

// ── Stub the Node-RED runtime ─────────────────────────────────────────────────
const configNode = {
    host: IP, port: PORT, cnc_series: CNC_SERIES,
    label: () => `${IP}:${PORT}`,
};
let pollNode = null;
// node.warn() calls: the payload has no error channel, so a field that could not be
// read is reported there instead.
const warnings = [];

const RED = {
    nodes: {
        createNode(node, config) {
            node.on      = (ev, cb) => { node._handlers = Object.assign(node._handlers || {}, { [ev]: cb }); return node; };
            node.status  = (s) => { node._status = s; };
            node.error   = (m) => { node._error = m; };
            node.warn    = (m) => { warnings.push(m); };
            return node;
        },
        registerType(type, ctor) {
            if (type === 'fanuc-focas') pollNode = new ctor({ server: 'cfg', fn: 'all', subtype: 'feedrate', params: '' });
        },
        getNode: () => configNode,
    },
};

const h = (s) => console.log(`\n${'─'.repeat(72)}\n${s}\n${'─'.repeat(72)}`);

// Run one poll through the node's real input handler.
function poll(msg) {
    const handler = pollNode._handlers.input;
    return new Promise((resolve, reject) => {
        let out = null;
        handler(msg, (m) => { out = m; }, (err) => { if (err) reject(err); else resolve(out); });
    });
}

(async () => {
    require(path.join(__dirname, '..', 'fanuc-focas.js'))(RED);
    if (!pollNode) throw new Error('fanuc-focas node was not registered');

    console.log(`node wired to ${IP}:${PORT} (cnc_series=${CNC_SERIES})`);

    h('CASE 1 — fn = "alarm_messages" (the function that was returning [])');
    const a = await poll({ function: 'alarm_messages' });
    console.log(JSON.stringify(a.payload, null, 2));
    console.log(`\n  status   = ${JSON.stringify(pollNode._status)}`);
    console.log(`  isArray  = ${Array.isArray(a.payload)}  (must be true — see collect())`);
    console.log(`  keys     = ${JSON.stringify(Object.keys(a.payload).filter(k => isNaN(Number(k))))}`);
    if (!Array.isArray(a.payload))   console.log('  ✗ list result was object-spread — regression.');
    else if (a.payload.length === 0) console.log('  ⚠ still empty — investigate.');
    else                             console.log(`  ✔ recovered ${a.payload.length} alarm(s).`);

    h('CASE 2 — fn = "all" (active_alarms inside the combined payload)');
    const b = await poll({ function: 'all' });
    console.log('  machine_state =', JSON.stringify(b.payload.machine_state));
    console.log('  active_alarms =', JSON.stringify(b.payload.active_alarms, null, 2));
    if (!b.payload.active_alarms || b.payload.active_alarms.length === 0) console.log('  ⚠ active_alarms still empty.');
    else console.log(`  ✔ active_alarms has ${b.payload.active_alarms.length} entry/entries.`);

    h('CASE 3 — deliberate error path: out-of-range type must THROW, not return []');
    // Reaches past the node layer to confirm readalarmcode surfaces EW_ATTRIB.
    const { Focas } = require(path.join(__dirname, '..', 'focas.js'));
    const f = new Focas(IP, PORT, 6000);
    await f.connect();
    for (const t of [32, 99]) {
        try {
            const r = await f.readalarmcode(t, 1, 10, 32);
            console.log(`  type=${t} → returned ${JSON.stringify(r)}  ✗ expected a throw`);
        } catch (e) {
            console.log(`  type=${t} → threw: ${e.message}  ✔`);
        }
    }
    try {
        const r = await f.readalarmcode(-1, 1, 10, 32);
        console.log(`  type=-1 → ${JSON.stringify(r)}  ✔ (all categories)`);
    } catch (e) {
        console.log(`  type=-1 → threw: ${e.message}  ✗`);
    }
    await f.disconnect();

    h('CASE 4 — a non-alarm field fails: the rest of "all" must still come through');
    const realFeed = Focas.prototype.readactfeed;
    Focas.prototype.readactfeed = async () => { throw new Error('simulated EW_BUFFER (10)'); };
    try {
        warnings.length = 0;
        const p = (await poll({ function: 'all' })).payload;
        console.log('  feedrate_spindle =', JSON.stringify(p.feedrate_spindle));
        console.log('  warnings         =', JSON.stringify(warnings));
        console.log('  active_alarms    =', p.active_alarms ? `${p.active_alarms.length} entry/entries` : String(p.active_alarms));
        // active_alarms must still be an ARRAY (read cleanly, found nothing is []). It
        // is not required to be non-empty: a controller with no alarm pending answers
        // [] and that is a correct result, not a failure of this case.
        // `errors` is an **additive** field now: it is always present and lists the
        // degraded keys. Asserting its absence (as this case used to) contradicts the
        // payload contract, so the check is that the failure is recorded *there* and
        // that the reason also reached the log.
        const err = p.errors && p.errors.actual_feedrate_mm_min;
        const ok = p.feedrate_spindle.actual_feedrate_mm_min === null
                && !!err
                && warnings.some(w => /actual_feedrate_mm_min/.test(w))
                && Array.isArray(p.active_alarms)
                && p.machine_state !== null;
        if (err) console.log('  errors entry =', JSON.stringify(err));
        console.log(ok ? '  ✔ degraded to null, reason logged, everything else intact'
                       : '  ✗ unexpected payload');
    } finally {
        Focas.prototype.readactfeed = realFeed;
    }

    h('CASE 5 — the alarm read fails: active_alarms must be null, NOT []');
    const realAlarm = Focas.prototype.readalarmcode;
    Focas.prototype.readalarmcode = async () => { throw new Error('cnc_rdalmmsg: CNC returned EW_NOOPT (6) for type=-1'); };
    try {
        warnings.length = 0;
        const p = (await poll({ function: 'all' })).payload;
        console.log('  active_alarms =', JSON.stringify(p.active_alarms));
        console.log('  warnings      =', JSON.stringify(warnings));
        console.log('  machine_state =', JSON.stringify(p.machine_state));
        console.log(p.active_alarms === null
            ? '  ✔ null (distinguishable from [] = "no alarms")'
            : '  ✗ must be null when the read failed');

        // A standalone poll of the same function must still surface the error loudly.
        try {
            await poll({ function: 'alarm_messages' });
            console.log('  ✗ standalone alarm_messages swallowed the error');
        } catch (e) {
            console.log(`  ✔ standalone alarm_messages still throws: ${e.message}`);
        }
    } finally {
        Focas.prototype.readalarmcode = realAlarm;
    }

    h('CASE 6 — the controller\'s cnc_type must pick the alarm enum, not cnc_series');
    // cnc_series is whatever the flow was configured with; a flow copied from another
    // machine carries that machine's series. Letting it win relabels every alarm while
    // type_code stays put, so the mistake is invisible. Stub cnc_type and check which
    // table the label comes from — the Series selector only offers 15 and 16.
    //
    // This needs an alarm to be present to compare labels. With none pending, the
    // tables cannot be told apart from the payload, so the check is skipped rather
    // than reported as a failure — the offline suite covers the table selection.
    const realSysinfo = Focas.prototype._getsysinfo;
    const withCnctype = (t) => {
        Focas.prototype._getsysinfo = async function () {
            this.sysinfo = { addinfo: 0, maxaxis: 32, cnctype: t,
                             mttype: ' M', series: 'G11Z', version: '13.0', axes: '03' };
        };
    };
    const labels = async (cnctype, cncSeries) => {
        withCnctype(cnctype);
        configNode.cnc_series = cncSeries;
        const p = (await poll({ function: 'alarm_messages' })).payload;
        return Array.isArray(p) ? p.map(a => a.type) : [];
    };
    const type0 = (l) => l && l.length ? l[0] : null;
    try {
        const i31on16 = type0(await labels('31', '16'));
        const i31on15 = type0(await labels('31', '15'));
        console.log(`  cnc_type=31, cnc_series=16 → ${JSON.stringify(i31on16)}`);
        console.log(`  cnc_type=31, cnc_series=15 → ${JSON.stringify(i31on15)}`);
        if (!i31on16) {
            console.log('  ⚠ no alarms on the controller — table selection not exercised here');
            console.log('    (tools/verify-node-alarms-offline.js covers it with no hardware)');
        } else if (i31on16 === i31on15) {
            console.log('  ✔ a copied cnc_series no longer relabels the alarm');
        } else {
            console.log('  ✗ cnc_series still overrides the controller\'s cnc_type');
        }

        const i15 = type0(await labels('15', '16'));
        console.log(`  cnc_type=15, cnc_series=16 → ${JSON.stringify(i15)}`);
        if (!i31on16 || !i15) {
            console.log('  ⚠ cannot compare the 15i and 30i tables without an alarm');
        } else if (i31on16 !== i15) {
            console.log('  ✔ cnc_type does drive the table (15i enum differs from 30i)');
        } else {
            console.log('  ✗ cnc_type appears to be ignored');
        }

        const fallback = type0(await labels('zz', '15'));
        console.log(`  cnc_type=zz (unusable), cnc_series=15 → ${JSON.stringify(fallback)}`);
        if (!i15 || !fallback) {
            console.log('  ⚠ cannot check the fallback path without an alarm');
        } else if (fallback === i15) {
            console.log('  ✔ falls back to the configured series when cnc_type says nothing usable');
        } else {
            console.log('  ✗ fallback path broken');
        }
    } finally {
        Focas.prototype._getsysinfo = realSysinfo;
    }

    h('DONE');
})().catch(e => { console.error('\nFATAL:', e && e.stack ? e.stack : e); process.exit(1); });