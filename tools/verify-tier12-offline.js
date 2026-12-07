'use strict';
/**
 * tools/verify-tier12-offline.js — offline regression test for the tier-1/2 decoders.
 *
 * Every fixture below is a byte string captured from the 31i at 10.192.232.189:8193
 * on 2026-11-13 (cnc_type 31, mt_type " M", series G40A, version 60.0, max_axis 32,
 * axes "05"). The captures and the reasoning behind each layout are in docs/PROJECT_NOTE.md;
 * the tools that produced them are tools/probe-tier12-layout.js,
 * tools/probe-tier12-verify.js and tools/probe-pmc-byteorder.js.
 *
 * No controller is needed: `_reqSingle` is stubbed to answer from the fixtures, so the
 * real decoders in focas.js run against real bytes.
 *
 * Usage: node tools/verify-tier12-offline.js
 */
const path = require('path');
const { Focas, PMC_AREAS, PMC_BYTE, PMC_WORD, PMC_LONG } =
    require(path.join(__dirname, '..', 'focas.js'));

let failures = 0;
const check = (label, ok, detail) => {
    console.log(`${ok ? '  ✔' : '  ✗'} ${label}${detail !== undefined ? `   ${detail}` : ''}`);
    if (!ok) failures++;
};
const h = s => console.log(`\n${'─'.repeat(76)}\n${s}\n${'─'.repeat(76)}`);

const buf = hex => Buffer.from(hex.replace(/\s+/g, ''), 'hex');

// ── A stub controller: answers _reqSingle from a queue of fixtures ────────────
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
                     series: 'G40A', version: '60.0', axes: '05' };
};
Focas.prototype.disconnect = async function () {};

const reply = (hex, len) => ({
    len: len !== undefined ? len : hex.replace(/\s+/g, '').length / 2,
    data: buf(hex),
});

const mk = () => {
    const f = new Focas('x');
    f.sysinfo = { addinfo: 514, maxaxis: 32, cnctype: '31', mttype: ' M',
                  series: 'G40A', version: '60.0', axes: '05' };
    return f;
};

(async () => {
    // ── 1. cnc_rdcncid: 16 bytes, matches the C struct ───────────────────────
    h('1 — cnc_rdcncid: four unsigned longs, the one struct the wire agrees with');
    script = [reply('3c 7b 5d 01 56 81 8a 9a be 28 27 89 64 62 c4 fd')];
    sent = [];
    let r = await mk().readcncid();
    check('the request is func 0x0e8 with no arguments',
          sent[0].c3 === 0x0e8 && sent[0].args.every(a => a === 0),
          `func=0x${sent[0].c3.toString(16)} args=${JSON.stringify(sent[0].args)}`);
    check('hex is the four longs, big-endian, dash-separated',
          r.hex === '3c7b5d01-56818a9a-be282789-6462c4fd', r.hex);
    check('values are the same four as unsigned decimals',
          JSON.stringify(r.values) === '[1014717697,1451330202,3190302601,1684194557]',
          JSON.stringify(r.values));

    // A short reply must raise, not silently decode a truncated id.
    script = [reply('3c 7b 5d 01')];
    let threw = null;
    try { await mk().readcncid(); } catch (e) { threw = e.message; }
    check('a 4-byte reply raises instead of decoding a partial id',
          /expected 16/.test(threw || ''), threw);

    // ── 2. cnc_rdzofsinfo / cnc_rdzofs ───────────────────────────────────────
    h('2 — cnc_rdzofs: the second argument slot repeats the offset number');
    script = [reply('00 00 01 33')];
    r = await mk().readzofsinfo();
    check('zofsinfo reads one long (307), not sizeof(short)', r.use_no === 307, r.use_no);

    // The three argument shapes measured on the machine: (1,1,1) (1,1,2) (2,2,1).
    script = [reply('ff fb 6f f9 00 0a 00 03')];
    sent = [];
    r = await mk().readzofs(1, 1);
    check('readzofs(1, axis 1) sends (1, 1, 1) — number repeated, axis third',
          JSON.stringify(sent[0].args.slice(0, 3)) === '[1,1,1]',
          JSON.stringify(sent[0].args.slice(0, 3)));
    check('offset 1 axis 1 decodes to -299.015 mm',
          r.value === -299.015 && r.raw === -299015 && r.dec === 3 && r.unit === 10,
          JSON.stringify(r));

    script = [reply('ff fc f6 a8 00 0a 00 03')];
    sent = [];
    r = await mk().readzofs(1, 2);
    check('readzofs(1, axis 2) sends (1, 1, 2)',
          JSON.stringify(sent[0].args.slice(0, 3)) === '[1,1,2]',
          JSON.stringify(sent[0].args.slice(0, 3)));
    check('offset 1 axis 2 decodes to -199.000', r.value === -199, r.value);

    script = [reply('ff fc 12 0f 00 0a 00 03')];
    sent = [];
    r = await mk().readzofs(2, 1);
    check('readzofs(2, axis 1) sends (2, 2, 1) — the repeat follows the number',
          JSON.stringify(sent[0].args.slice(0, 3)) === '[2,2,1]',
          JSON.stringify(sent[0].args.slice(0, 3)));
    check('offset 2 axis 1 decodes to -257.521', r.value === -257.521, r.value);

    // ── 3. cnc_rdseqnum ──────────────────────────────────────────────────────
    h('3 — cnc_rdseqnum: one long, ODBSEQ dummy[2] dropped');
    script = [reply('00 00 00 14')];
    r = await mk().readseqnum();
    check('sequence number is 20', r === 20, r);

    // ── 4. cnc_rdcommand: 12-byte ODBCMD, flag bit 0x0800 marks presence ─────
    h('4 — cnc_rdcommand: 12-byte records, flag 0x0800 separates "none" from "zero"');
    // The measured modal block: D27 E0 F5000 H23 L0 M1=8 N20 O8002 S1400 T13,
    // then four empty M2..M5 slots whose flag is 0x0000.
    script = [reply(
        '44 00 08 00 00 00 00 1b 00 00 00 00' +   // D 27
        '45 00 00 00 00 00 00 00 00 00 00 00' +   // E 0, flag 0
        '46 00 08 10 00 00 13 88 00 00 00 00' +   // F 5000
        '48 00 08 00 00 00 00 17 00 00 00 00' +   // H 23
        '4c 00 08 40 00 00 00 00 00 00 00 00' +   // L 0
        '4d 01 08 00 00 00 00 08 00 00 00 00' +   // M1 8
        '4e 00 08 00 00 00 00 14 00 00 00 00' +   // N 20
        '4f 00 08 00 00 00 1f 42 00 00 00 00' +   // O 8002
        '53 00 08 00 00 00 05 78 00 00 00 00' +   // S 1400
        '54 00 08 00 00 00 00 0d 00 00 00 00' +   // T 13
        '4d 02 00 00 00 00 00 00 00 00 00 00' +   // M2 empty
        '4d 03 00 00 00 00 00 00 00 00 00 00' +   // M3 empty
        '4d 04 00 00 00 00 00 00 00 00 00 00' +   // M4 empty
        '4d 05 00 00 00 00 00 00 00 00 00 00')];  // M5 empty
    sent = [];
    const cmds = await mk().readcommand(-1, 1);
    check('readcommand(-1, 1) sends (type, block) = (-1, 1)',
          JSON.stringify(sent[0].args.slice(0, 2)) === '[-1,1]',
          JSON.stringify(sent[0].args.slice(0, 2)));
    check('14 records of 12 bytes', cmds.length === 14, cmds.length);
    check('F is 5000 and present', cmds[2].address === 'F' && cmds[2].value === 5000 && cmds[2].present,
          JSON.stringify(cmds[2]));
    check('S is 1400 and present', cmds[8].address === 'S' && cmds[8].value === 1400,
          JSON.stringify(cmds[8]));
    check('T is 13 and present', cmds[9].address === 'T' && cmds[9].value === 13,
          JSON.stringify(cmds[9]));
    check('M1 carries number 1 and value 8',
          cmds[5].address === 'M' && cmds[5].number === 1 && cmds[5].value === 8,
          JSON.stringify(cmds[5]));
    check('the empty M2..M5 slots are NOT present (flag 0x0000)',
          cmds.slice(10).every(c => c.present === false),
          JSON.stringify(cmds.slice(10).map(c => c.present)));
    check('E reads 0 but is not present — "no command" is not "command is zero"',
          cmds[1].value === 0 && cmds[1].present === false, JSON.stringify(cmds[1]));

    // A payload that is not a whole number of records must raise.
    script = [reply('44 00 08 00 00 00 00 1b 00 00 00')];
    threw = null;
    try { await mk().readcommand(-1, 1); } catch (e) { threw = e.message; }
    check('an 11-byte payload raises instead of mis-slicing records',
          /not a whole number/.test(threw || ''), threw);

    // ── 5. cnc_rdopmsg3 is deliberately NOT implemented ──────────────────────
    h('5 — cnc_rdopmsg3: no decoder, because the reply could not be identified');
    // On the 31i at 10.192.232.189 the 0xd0 reply is 268 bytes whose content is the
    // cnc_sysinfo block followed by zeros, identical across every `type` and every
    // call — the signature of a wrong opcode. The machine had no operator message
    // set, so the real layout could not be measured either way. The method must not
    // exist: a decoder built on that reply would report sysinfo text as a message.
    check('focas.js has no readopmsg3', typeof Focas.prototype.readopmsg3 !== 'function',
          typeof Focas.prototype.readopmsg3);

    // ── 6. cnc_rdproginfo: FOUR longs, not two shorts then two longs ─────────
    h('6 — cnc_rdproginfo: 16 bytes, four longs');
    // Measured on the 31i at 10.192.232.189: 129 | 880 | 179500 | 8309500.
    // Read as two shorts then two longs it gives registered=0, which is wrong — that
    // machine has 112 programs in its directory and 129 registered.
    script = [reply('00 00 00 81 00 00 03 70 00 02 bd 2c 00 7e ca fc')];
    sent = [];
    r = await mk().readproginfo();
    check('the request puts no arguments on the wire',
          sent[0].c3 === 0x07 && sent[0].args.every(a => a === 0),
          `func=0x${sent[0].c3.toString(16)} args=${JSON.stringify(sent[0].args)}`);
    check('registered is 129, read as a long at +0 (not 0 from a short at +4)',
          r.registered === 129, r.registered);
    check('available is 880, read as a long at +4', r.available === 880, r.available);
    check('used 179500 and unused 8309500',
          r.used_mem === 179500 && r.unused_mem === 8309500,
          `${r.used_mem}/${r.unused_mem}`);

    // ── 7. cnc_rdpm_item: 80-byte stride, name padded 62→64 ──────────────────
    h('7 — cnc_rdpm_item: the stride is 80, not the C struct\'s 78');
    // One record: name[64] then type/total/remain/stat. The measured record had an
    // empty name and type 65536, which is what an unconfigured item looks like.
    const item = Buffer.concat([
        Buffer.alloc(64),                       // empty name
        buf('00 01 00 00'),                     // type 65536
        buf('00 00 00 00'),                     // total 0
        buf('00 00 00 00'),                     // remain 0
        buf('00 00 00 00'),                     // stat 0
    ]);
    script = [{ len: item.length, data: item }];
    sent = [];
    r = await mk().readpm_item(1, 1);
    check('readpm_item(1, 1) sends (start, num) = (1, 1)',
          JSON.stringify(sent[0].args.slice(0, 2)) === '[1,1]',
          JSON.stringify(sent[0].args.slice(0, 2)));
    check('one 80-byte record decodes', r.length === 1, r.length);
    check('an empty name is null, not an empty string', r[0].name === null, JSON.stringify(r[0].name));
    check('type 65536 is read from +64, not +62', r[0].type === 65536, r[0].type);

    // 800 bytes must be exactly 10 records at stride 80 — and NOT 10.256 at 78.
    const ten = Buffer.concat(Array.from({ length: 10 }, () => item));
    script = [{ len: ten.length, data: ten }];
    r = await mk().readpm_item(1, 10);
    check('800 bytes is 10 records at stride 80', r.length === 10, r.length);

    // A payload that is a whole number of 78-byte records but not of 80 must raise.
    script = [{ len: 78, data: Buffer.alloc(78) }];
    threw = null;
    try { await mk().readpm_item(1, 1); } catch (e) { threw = e.message; }
    check('a 78-byte payload raises — the stride is 80',
          /not a whole number/.test(threw || ''), threw);

    // ── 8. cnc_rdblkcount ────────────────────────────────────────────────────
    h('8 — cnc_rdblkcount: one long');
    script = [reply('00 00 02 85')];
    r = await mk().readblkcount();
    check('block counter is 645', r === 645, r);

    // ── 9. cnc_gettimer: date and time are two calls, each filling its own half ──
    h('9 — cnc_gettimer: type=0 fills the date, type=1 fills the time');
    // Measured on the 31i at 10.192.232.189: the reply is always 12 bytes, but the
    // half that was NOT asked for keeps whatever was in the buffer —
    //
    //     type=0 → 2026 11 13 8269 18228 12353   (tail stale)
    //     type=1 → 2026 11 13 17 18 26           (head is the last date read)
    //
    // so gettimer() must read both and take each half from the call that asked for it.
    script = [reply('07 ea 00 0b 00 0d 20 4d 47 34 30 41'),   // type=0: date, stale tail
              reply('07 ea 00 0b 00 0d 00 11 00 12 00 1a')];  // type=1: time 17:18:26
    sent = [];
    r = await mk().gettimer();
    check('gettimer asks type=0 then type=1',
          sent.length === 2 && sent[0].args[0] === 0 && sent[1].args[0] === 1,
          sent.map(s => `type=${s.args[0]}`).join(' '));
    check('date comes from the type=0 call: 2026-11-13',
          r.year === 2026 && r.month === 11 && r.day === 13, JSON.stringify(r));
    check('time comes from the type=1 call: 17:18:26',
          r.hour === 17 && r.minute === 18 && r.second === 26,
          `${r.hour}:${r.minute}:${r.second}`);
    check('the stale tail of the type=0 reply is NOT used',
          r.hour !== 8269 && r.minute !== 18228 && r.second !== 12353,
          `${r.hour}:${r.minute}:${r.second}`);

    // ── 10. cnc_statinfo2: sub1 starts at `aut`, sub2 supplies hdck/tmmode ───
    h('10 — cnc_statinfo2: sub1 starts at `aut`, sub2 supplies hdck/tmmode');
    // Measured on the 31i at 10.192.232.189, back to back with cnc_statinfo:
    //
    //     cnc_statinfo (0x19) : 1 3 1 0 0 0 0            (aut run motion mstb emergency alarm edit)
    //     statinfo2 sub1 (e2) : 1 3 1 0 0 0 0 0 0 0 0    (11 shorts)
    //     statinfo2 sub2 (e1) : 0 3                      (2 shorts)
    //
    // sub1's first seven shorts are byte-identical to cnc_statinfo's seven, so sub1
    // starts at `aut`. sub2 is hdck/tmmode, which ODBST2 declares FIRST. Reading sub1
    // as if it began with hdck/tmmode shifts every field by two.
    script = [reply('00 01 00 03 00 01 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00'),
              reply('00 00 00 03')];
    sent = [];
    r = await mk().statinfo2();
    check('statinfo2 asks 0xe2 then 0xe1, and never 0x98',
          sent.length === 2 && sent[0].c3 === 0x0e2 && sent[1].c3 === 0x0e1,
          sent.map(s => '0x' + s.c3.toString(16)).join(' '));
    check('aut/run/motion come from sub1[0..2]: 1, 3, 1',
          r.aut === 1 && r.run === 3 && r.motion === 1,
          `${r.aut}/${r.run}/${r.motion}`);
    check('hdck/tmmode come from sub2, not from sub1[0..1]',
          r.hdck === 0 && r.tmmode === 3, `hdck=${r.hdck} tmmode=${r.tmmode}`);
    check('the extended fields land after edit: warning 0, o3dchk 0, ext_opt 0, restart 0',
          r.warning === 0 && r.o3dchk === 0 && r.ext_opt === 0 && r.restart === 0,
          JSON.stringify(r));

    // ── 11. pmc_rdpmcrng: 2/1 pair, byte addresses, little-endian words ──────
    h('11 — pmc_rdpmcrng: c1/c2 = 2/1, args (s, e, adr, dtype, 0)');
    // The measured D100..D107 byte read.
    script = [reply('22 05 03 14 00 22 05 03')];
    sent = [];
    r = await mk().readpmc('D', 100, 107, PMC_BYTE);
    check('the command pair is 2/1, not 1/1',
          sent[0].c1 === 2 && sent[0].c2 === 1, `${sent[0].c1}/${sent[0].c2}`);
    check('the wire arguments are (s, e, adr_type, data_type, 0)',
          JSON.stringify(sent[0].args) === '[100,107,9,0,0]',
          JSON.stringify(sent[0].args));
    check('D is adr_type 9', PMC_AREAS.D === 9, PMC_AREAS.D);
    check('8 bytes decode to 8 values', r.length === 8, r.length);
    check('the byte values are the measured ones',
          JSON.stringify(r) === '[34,5,3,20,0,34,5,3]', JSON.stringify(r));

    // The word read of the same range: the byte path is little-endian within each
    // 2-byte word, so 22 05 is 0x0522 and 03 14 is 0x1403.
    script = [reply('22 05 03 14 00 22 05 03')];
    r = await mk().readpmc('D', 100, 107, PMC_WORD);
    check('the same bytes as words are little-endian: 0x0522, 0x1403, 0x2200, 0x0305',
          JSON.stringify(r) === '[1314,5123,8704,773]', JSON.stringify(r));

    // And as longs: 0x14030522, 0x03052200.
    script = [reply('22 05 03 14 00 22 05 03')];
    r = await mk().readpmc('D', 100, 107, PMC_LONG);
    check('the same bytes as longs: 0x14030522, 0x03052200',
          JSON.stringify(r) === '[335742242,50668032]', JSON.stringify(r));

    // A range that is not a whole number of the requested width must raise before
    // the request goes out.
    sent = [];
    threw = null;
    try { await mk().readpmc('D', 100, 102, PMC_WORD); } catch (e) { threw = e.message; }
    check('a 3-byte range as words raises without sending a request',
          /not a whole number/.test(threw || '') && sent.length === 0, threw);

    // A reply whose length does not match the range must raise.
    script = [reply('22 05')];
    threw = null;
    try { await mk().readpmc('D', 100, 107, PMC_BYTE); } catch (e) { threw = e.message; }
    check('a short PMC reply raises instead of returning a partial block',
          /8 addresses/.test(threw || ''), threw);

    // An unknown area must raise, not send adr_type undefined.
    sent = [];
    threw = null;
    try { await mk().readpmc('Z', 0, 0, PMC_BYTE); } catch (e) { threw = e.message; }
    check('an unknown PMC area raises without sending a request',
          /unknown area/.test(threw || '') && sent.length === 0, threw);

    // ── 12. The node layer ───────────────────────────────────────────────────
    h('12 — the node exposes the new functions and degrades per field');
    const configNode = { host: '127.0.0.1', port: 8193, cnc_series: '16', label: () => 'stub' };
    let pollNode = null;
    // node.warn() calls: the same reason also lands in `errors` on the payload, so a
    // field that could not be read is reported in both places.
    const warnings = [];
    const RED = {
        nodes: {
            createNode(node) {
                node.on     = (ev, cb) => { node._handlers = Object.assign(node._handlers || {}, { [ev]: cb }); return node; };
                node.status = () => {};
                node.error  = () => {};
                node.warn   = (m) => { warnings.push(m); };
                return node;
            },
            registerType(type, ctor) {
                if (type === 'fanuc-focas') pollNode = new ctor({ server: 'cfg', fn: 'all', subtype: '', params: '' });
            },
            getNode: () => configNode,
        },
    };
    require(path.join(__dirname, '..', 'fanuc-focas.js'))(RED);
    const poll = (fn, subtype, params, path) => new Promise((resolve, reject) => {
        pollNode._handlers.input({ function: fn, subtype, params, path },
            m => resolve(m.payload), e => (e ? reject(e) : null));
    });

    // machine_id through the node layer.
    script = [reply('3c 7b 5d 01 56 81 8a 9a be 28 27 89 64 62 c4 fd')];
    r = await poll('machine_id');
    check('the node exposes machine_id', r.cncid === '3c7b5d01-56818a9a-be282789-6462c4fd', r.cncid);

    // status_info2 and the shared mode/run_state/motion labels: All Data no longer
    // carries machine_state_ext, so this is read through its own function.
    script = [reply('00 01 00 03 00 01 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00'),
              reply('00 00 00 03')];
    r = await poll('status_info2');
    check('status_info2 labels mode/run_state/motion like machine_state does',
          r.mode === 'MEMory' && r.run_state === 'STaRt' && r.motion === 'Moving',
          `${r.mode}/${r.run_state}/${r.motion}`);
    check('status_info2 does not leak raw enums for the shared fields',
          !Number.isInteger(r.mode) && !Number.isInteger(r.run_state) &&
          !Number.isInteger(r.motion),
          JSON.stringify([r.mode, r.run_state, r.motion]));

    // calendar through the node layer, including the formatted strings.
    script = [reply('07 ea 00 0b 00 0d 20 4d 47 34 30 41'),   // type=0: date, stale tail
              reply('07 ea 00 0b 00 0d 00 10 00 38 00 23')];  // type=1: time 16:56:35
    r = await poll('calendar');
    check('calendar formats date and time', r.date === '2026-11-13' && r.time === '16:56:35',
          `${r.date} ${r.time}`);
    check('calendar does not claim a timezone', r.iso_like === '2026-11-13T16:56:35', r.iso_like);

    // program_memory: the percentage needs a denominator.
    script = [reply('00 00 00 81 00 00 03 70 00 02 bd 2c 00 7e ca fc')];
    r = await poll('program_memory');
    check('program_memory reports used_percent from used/(used+unused)',
          r.used_percent === 2.1, r.used_percent);

    // A zero total must be null, not 0 %.
    script = [reply('00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00')];
    r = await poll('program_memory');
    check('a zero total gives null percent, not 0', r.used_percent === null, r.used_percent);

    // The six reads dropped from All Data keep their own functions.
    // maintenance: remain_percent, and null when total is 0.
    script = [{ len: item.length, data: item }];
    r = await poll('maintenance');
    check('maintenance returns one item with a null percent when total is 0',
          r.items.length === 1 && r.items[0].remain_percent === null,
          JSON.stringify(r.items[0]));
    script = [reply('00 00 00 14')];
    r = await poll('sequence_number');
    check('sequence_number still reads through its own function',
          r.sequence_number === 20, JSON.stringify(r));
    script = [reply('00 00 02 85')];
    r = await poll('block_count');
    check('block_count still reads through its own function',
          r.block_count === 645, JSON.stringify(r));

    // command: only present records reach the payload.
    script = [reply(
        '46 00 08 10 00 00 13 88 00 00 00 00' +   // F 5000 present
        '45 00 00 00 00 00 00 00 00 00 00 00' +   // E 0 absent
        '4d 01 08 00 00 00 00 08 00 00 00 00')];  // M1 8 present
    r = await poll('command', 'modal');
    check('command keeps only present records', Object.keys(r.commands).length === 2,
          JSON.stringify(Object.keys(r.commands)));
    check('command keys M codes by number', r.commands.M1 && r.commands.M1.value === 8,
          JSON.stringify(r.commands.M1));
    check('command omits the absent E record', r.commands.E === undefined,
          JSON.stringify(Object.keys(r.commands)));

    // pmc_read: bit specs mask, word/long specs assemble.
    // Each spec reads its own byte range at BYTE width, so the fixtures are one
    // byte for R0.0, one for R0.2, two for D100:word and four for D100:long.
    script = [reply('14'), reply('14'), reply('22 05'), reply('22 05 03 14')];
    r = await poll('pmc_read', '', 'R0.0,R0.2,D100:word,D100:long');
    check('pmc_read returns one entry per spec', r.values.length === 4, r.values.length);
    check('R0.0 masks bit 0 of 0x14 → 0', r.values[0].value === 0, JSON.stringify(r.values[0]));
    check('R0.2 masks bit 2 of 0x14 → 1', r.values[1].value === 1, JSON.stringify(r.values[1]));
    check('D100:word assembles little-endian 0x0522', r.values[2].value === 0x0522,
          r.values[2].hex);
    check('D100:long assembles little-endian 0x14030522', r.values[3].value === 0x14030522,
          r.values[3].hex);

    // A bad spec must raise a message that names it.
    threw = null;
    try { await poll('pmc_read', '', 'R0.9'); } catch (e) { threw = e.message; }
    check('a bit number above 7 raises and names the spec',
          /R0\.9/.test(threw || ''), threw);

    threw = null;
    try { await poll('pmc_read', '', ''); } catch (e) { threw = e.message; }
    check('an empty PMC address list raises', /params is empty/.test(threw || ''), threw);

    // ── 13. All Data: a series without the function degrades only that field ──
    h('13 — All Data: an unsupported function nulls its field, not the snapshot');
    // A queue of fixtures would have to reproduce All Data's exact call order, which
    // makes the test break every time a field is added. Answer by FUNCTION CODE
    // instead: the shape of the reply is a property of the function, not of the
    // order it happens to be called in.
    const byFunc = {
        0x19:  () => reply('00 01 00 03 00 01 00 00 00 00 00 00 00 00'),   // statinfo
        0x8d:  () => reply('00 00 00 00 00 00 00 00'.repeat(33)),          // rdparam3
        0x1c:  () => reply('00 00 1f 42 00 00 1f 42'),                     // rdprgnum
        0x06:  () => reply(''),                                            // rdprogdir
        0x23:  () => reply(''),                                            // rdalmmsg
        0x1a:  () => reply('00 00 00 00'),                                 // alarm
        0x8010:() => reply('00 00 00 00 00 00 00 00'),                     // pmc_rdalmmsg
        0x24:  () => reply('00 00 00 c8 00 0a 00 00'),                     // actf
        0x25:  () => reply('00 00 09 c4 00 0a 00 00'),                     // acts
        0xa4:  () => reply('00 05'),                                       // axis count
        0x89:  () => reply('58 00 6e 10 59 00 6e 10'),                     // axis names
        0x8a:  () => reply('53 00 6e 10'),                                 // spindle names
        0x26:  () => reply('00 00 00 00 00 00 00 00'),                     // dynamic2
        0x56:  () => reply('00 00 00 00 00 00 00 00'),                     // svmeter
        0x40:  () => reply('00 00 00 00 00 00 00 00'),                     // spmeter
        0x48:  () => ({ len: 0, error: 6 }),                               // tool life: no option
        0x4a:  () => ({ len: 0, error: 6 }),
        0x1c1: () => ({ len: 0, error: 6 }),
        0x1c4: () => ({ len: 0, error: 6 }),
        0x0a:  () => ({ len: 0, error: 6 }),                               // tool offsets: no option
        0x08:  () => ({ len: 0, error: 6 }),
        // ── the tier-1/2 reads ────────────────────────────────────────────────
        0x0e8: () => ({ len: 0, error: 1 }),                               // machine id: EW_FUNC
        0x1d:  () => reply('00 00 00 14'),                                 // seqnum
        0x97:  () => reply('46 00 08 10 00 00 13 88 00 00 00 00'),         // command
        0x07:  () => reply('00 00 00 81 00 00 03 70 00 02 bd 2c 00 7e ca fc'), // proginfo
        0xbe:  () => ({ len: 0, error: 1 }),                               // pm_item: EW_FUNC
        0x35:  () => reply('00 00 02 85'),                                 // blkcount
        // gettimer: type=0 fills the date, type=1 the time — answer per type, because
        // the half that was not asked for is stale on the wire.
        0x45:  (args) => args[0] === 0
                   ? reply('07 ea 00 0b 00 0d 20 4d 47 34 30 41')
                   : reply('07 ea 00 0b 00 0d 00 10 00 38 00 23'),
        // statinfo2: sub1 starts at `aut` (11 shorts), sub2 is hdck/tmmode.
        0x0e2: () => reply('00 01 00 03 00 01 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00'),
        0x0e1: () => reply('00 00 00 03'),
        // ── software / PMC title ──────────────────────────────────────────────
        // pmc_title is still read by All Data (it names the machine, which cnc_sysinfo
        // cannot); cnc_rdsyssoft3 no longer is. Both are answered as an *empty success*
        // rather than a well-formed block, because the reader tolerates an empty reply
        // ([] and a blank title) while a malformed shape would throw and put its own
        // name in `errors`, hiding the machine_id degradation asserted below.
        // cnc_rdsyssoft3: `read_num(i16) | all_num(i16)` then records. read_num 0 is
        // the controller saying "no software entries", which the paging loop treats as
        // the end and returns an empty list.
        0x1b8: () => reply('00 00 00 00'),
        // pmc_rdpmctitle: 246 bytes is the minimum the reader accepts (through the last
        // field). All-zero is a blank title, which is what an unconfigured PMC has.
        0x800b:() => reply('00'.repeat(246)),
    };
    Focas.prototype._reqSingle = async function (c1, c2, c3, ...args) {
        sent.push({ c1, c2, c3, args });
        const f = byFunc[c3];
        if (!f) throw new Error(`All Data made an unexpected request func=0x${c3.toString(16)}`);
        return f(args);
    };

    sent = [];
    r = await poll('all');
    check('machine_id is null when the series does not have it', r.machine_id === null,
          JSON.stringify(r.machine_id));
    // `errors` is additive and always present. This fixture set answers several
    // functions with "no option"/"unsupported" on purpose, so the assertion is that
    // machine_id is among them and its field is null — not that it is the only one.
    check('errors is present and lists machine_id',
          r.errors && 'machine_id' in r.errors, JSON.stringify(r.errors));
    check('the reason goes to the node log too',
          warnings.some(w => /machine_id/.test(w) && /EW_FUNC/.test(w)),
          JSON.stringify(warnings));

    // The six reads removed from All Data on 2026-12-06 each still have their own
    // function, so no request for them may go out during a full poll: on 16i/18i/21i
    // cnc_rdcommand does not exist, and block_count / maintenance / statinfo2 /
    // rdsyssoft3 are series-gated or infrequently-fitted options.
    const allFuncs = sent.map(s => '0x' + s.c3.toString(16));
    for (const code of ['0x1d', '0x97', '0xbe', '0x35', '0xe2', '0xe1', '0x1b8'])
        check(`All Data sends no ${code} request`,
              allFuncs.indexOf(code) === -1, allFuncs.join(' '));
    for (const key of ['sequence_number', 'modal_commands', 'maintenance',
                       'block_count', 'machine_state_ext', 'system_software'])
        check(`All Data no longer carries ${key}`, !(key in r), Object.keys(r).join(','));
    check('the rest of the snapshot still populated: calendar',
          r.calendar && r.calendar.date === '2026-11-13', JSON.stringify(r.calendar));
    check('the rest of the snapshot still populated: program_memory',
          r.program_memory && r.program_memory.used_percent === 2.1,
          JSON.stringify(r.program_memory));
    check('a null field is never confused with an empty one',
          r.machine_id === null && r.calendar !== null,
          'machine_id null, calendar present');
    check('All Data carries no operator_message field (that read is not implemented)',
          !('operator_message' in r), Object.keys(r).join(','));

    // ── 14. path=all: meta / device / paths ───────────────────────────────────
    h('14 — path=all puts timestamp and max_path in meta, once');
    // Two paths, so the split has something to verify. `maxpath` is what connect()
    // reads off the open handshake at +22; stubbing it is the only way to reach the
    // path=all branch without a two-path controller.
    const realConnect = Focas.prototype.connect;
    Focas.prototype.connect = async function () {
        await realConnect.call(this);
        this.maxpath = 2;
        // `axes` MUST differ per path: it is the one key that is machine-wide in the
        // header (CONTROLLER_WHOLE) for some fields and per-path in fact. If both paths
        // report the same count, `controller` is never split key by key and the checks
        // below cannot tell a correct split from a `controller` that quietly carries
        // path/max_path into every paths[] entry.
        this.sysinfo = { ...this.sysinfo, axes: this.path === 2 ? '07' : '05' };
    };

    // Answer by function code, this time with values that DIFFER per path: the c2
    // word is the path, so the fixture reads it back out of the request.
    const byPathFunc = {
        0x19:  (a, c2) => reply('00 01 00 03 00 01 00 00 00 00 00 00 00 00'),
        0x8d:  () => reply('00 00 00 00 00 00 00 00'.repeat(33)),
        0x1c:  (a, c2) => reply(c2 === 2
                   ? '00 00 07 08 00 00 07 08'          // rdprgnum: 1800 on path 2
                   : '00 00 03 e8 00 00 03 e8'),          //          1000 on path 1
        0x06:  () => reply(''),
        0x23:  () => reply(''),
        0x1a:  () => reply('00 00 00 00'),
        0x8010:() => reply('00 00 00 00 00 00 00 00'),
        0x24:  () => reply('00 00 00 c8 00 0a 00 00'),
        0x25:  () => reply('00 00 09 c4 00 0a 00 00'),
        0xa4:  (a, c2) => reply(c2 === 2 ? '00 07' : '00 05'),   // 7 axes vs 5
        0x89:  (a, c2) => reply(c2 === 2
                   ? '58 00 6e 10 59 00 6e 10 5a 00 6e 10 42 00 6e 10 58 00 6e 10 59 00 6e 10 5a 00 6e 10'
                   : '58 00 6e 10 59 00 6e 10 5a 00 6e 10 42 00 6e 10 58 00 6e 10'),
        0x8a:  () => reply('53 00 6e 10'),
        0x26:  () => reply('00 00 00 00 00 00 00 00'),
        0x56:  () => reply('00 00 00 00 00 00 00 00'),
        0x40:  () => reply('00 00 00 00 00 00 00 00'),
        0x48:  () => ({ len: 0, error: 6 }),
        0x4a:  () => ({ len: 0, error: 6 }),
        0x1c1: () => ({ len: 0, error: 6 }),
        0x1c4: () => ({ len: 0, error: 6 }),
        0x0a:  () => ({ len: 0, error: 6 }),
        0x08:  () => ({ len: 0, error: 6 }),
        0x0e8: () => ({ len: 0, error: 1 }),
        0x07:  () => reply('00 00 00 81 00 00 03 70 00 02 bd 2c 00 7e ca fc'),
        0x45:  (args) => args[0] === 0
                   ? reply('07 ea 00 0b 00 0d 20 4d 47 34 30 41')
                   : reply('07 ea 00 0b 00 0d 00 10 00 38 00 23'),
        0x800b:() => reply('00'.repeat(246)),
    };
    const realReq = Focas.prototype._reqSingle;
    Focas.prototype._reqSingle = async function (c1, c2, c3, ...args) {
        const f = byPathFunc[c3];
        if (!f) throw new Error(`path=all made an unexpected request func=0x${c3.toString(16)}`);
        return f(args, c2 === null || c2 === undefined ? this.path : c2);
    };
    // readaxes() is the only caller of _reqMulti (one frame, several sub-commands). Its
    // reply decode is pinned by section 7's fixtures, so here it only has to answer
    // non-fatally: an empty reply leaves the position fields null without degrading
    // the whole axes_data block, which is all this section cares about.
    const realMulti = Focas.prototype._reqMulti;
    Focas.prototype._reqMulti = async function () { return { len: 0, data: Buffer.alloc(0) }; };

    const allP = await poll('all', '', '', 0);      // msg.path = 0 → every path
    check('the payload is { meta, device, paths }',
          allP && !!allP.meta && !!allP.device && Array.isArray(allP.paths),
          Object.keys(allP || {}).join(','));
    check('one paths[] entry per controller-reported path',
          allP.paths.length === 2, allP.paths.length);
    // The shape this pins: timestamp and max_path describe the SNAPSHOT, so they live
    // once in meta and are repeated nowhere else.
    check('meta carries timestamp and max_path',
          typeof allP.meta.timestamp === 'string' && allP.meta.max_path === 2,
          JSON.stringify(allP.meta));
    check('device does NOT repeat timestamp or max_path',
          !('timestamp' in allP.device) && !('max_path' in allP.device),
          Object.keys(allP.device).join(','));
    check('no paths[] entry repeats timestamp or max_path',
          allP.paths.every(p => !('timestamp' in p) && !('max_path' in p)),
          allP.paths.map(p => Object.keys(p).join(',')).join(' | '));
    check('every paths[] entry still carries its own path number',
          allP.paths.map(p => p.path).join(',') === '1,2',
          allP.paths.map(p => p.path).join(','));

    // The split still does its job: identity is machine-wide, everything else stays per
    // path. `axes` differs (5 vs 7), so it must be split out of `controller` — and
    // nothing else may follow it into paths[]. A `path` or `max_path` that leaked into
    // controller lands here and is caught by the last check.
    check('controller.axes stays per path (5 then 7)',
          allP.paths[0].controller.axes === 5 && allP.paths[1].controller.axes === 7,
          JSON.stringify(allP.paths.map(p => p.controller)));
    check('controller identity is machine-wide',
          allP.device.controller && allP.device.controller.cnc_type === '31',
          JSON.stringify(allP.device.controller));
    check('no paths[].controller carries path or max_path',
          allP.paths.every(p => !('path' in p.controller) && !('max_path' in p.controller)),
          JSON.stringify(allP.paths.map(p => p.controller)));
    check('per-path readings stay in paths[], not device',
          allP.paths.every(p => p.machine_state && p.axes_data && p.timers && p.active_alarms),
          allP.paths.map(p => ['machine_state','axes_data','timers','active_alarms']
              .filter(k => !p[k]).join('/') || 'all present').join(' | '));

    Focas.prototype.connect = realConnect;
    Focas.prototype._reqSingle = realReq;
    Focas.prototype._reqMulti = realMulti;

    h(failures === 0 ? 'PASS — the tier-1/2 decoders hold against the captured bytes'
                     : `FAIL — ${failures} assertion(s) failed`);
    process.exit(failures === 0 ? 0 : 1);
})().catch(e => { console.error('\nFATAL:', e && e.stack ? e.stack : e); process.exit(1); });
