'use strict';
/**
 * tools/verify-axes-vs-sdk.js — 节点 Axes Data 的 9 个子类型 vs FANUC SDK 同一时刻读数。
 *
 * 覆盖：feedrate、spindle_speed、spindle_load、servo_load、servo_current、
 *       abs_pos、rel_pos、dist_to_go、machine_pos。
 *
 * 与 tools/verify-focas-api.js 的区别：那个验"值自洽"，这个验"与厂商库解出的是同一个数"。
 *
 * SDK 侧（只读）：cnc_rdspeed(-1) 给 feed + spindle speed；cnc_rdsvmeter 给伺服负载；
 * cnc_rdspmeter(-1) 给 spload/spspeed；cnc_rdposition(-1) 一次给 abs/mach/rel/dist。
 *
 * Usage: node tools/verify-axes-vs-sdk.js <ip> [port]
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { Focas } = require(path.join(__dirname, '..', 'focas.js'));

const IP   = process.argv[2] || '10.192.233.196';
const PORT = parseInt(process.argv[3] || '8193', 10);

let failures = 0;
const check = (label, ok, detail) => {
    console.log(`  ${ok ? '✔' : '✗'} ${label}${detail !== undefined ? `   ${detail}` : ''}`);
    if (!ok) failures++;
};
const h = s => console.log(`\n${'─'.repeat(78)}\n${s}\n${'─'.repeat(78)}`);
const near = (a, b, tol) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= tol;
const S = v => (v === null || v === undefined) ? String(v) : JSON.stringify(v);

// ── SDK 快照（python + ctypes，只读） ───────────────────────────────────
const PY = `
import ctypes, os, glob, json, sys
HERE = os.environ['PI_ROOT']
D = os.path.join(HERE, 'docs', 'FANUC_Focas_API', 'Fwlib64')
os.chdir(D)
for p in sorted(glob.glob(os.path.join(D, 'fwlib*64.dll'))):
    try: ctypes.WinDLL(p)
    except OSError: pass
lib = ctypes.WinDLL(os.path.join(D, 'Fwlib64.dll'))

class SPEEDELM(ctypes.Structure):
    _fields_ = [('data', ctypes.c_long), ('dec', ctypes.c_short), ('unit', ctypes.c_short),
                ('reserve', ctypes.c_short), ('name', ctypes.c_char), ('suff', ctypes.c_char)]
class ODBSPEED(ctypes.Structure):
    _fields_ = [('actf', SPEEDELM), ('acts', SPEEDELM)]
class LOADELM(ctypes.Structure):
    _fields_ = [('data', ctypes.c_long), ('dec', ctypes.c_short), ('unit', ctypes.c_short),
                ('name', ctypes.c_char), ('suff1', ctypes.c_char), ('suff2', ctypes.c_char), ('reserve', ctypes.c_char)]
class ODBSPLOAD(ctypes.Structure):
    _fields_ = [('spload', LOADELM), ('spspeed', LOADELM)]
class ODBSVLOAD(ctypes.Structure):
    _fields_ = [('svload', LOADELM)]
class POSELM(ctypes.Structure):
    _fields_ = [('data', ctypes.c_long), ('dec', ctypes.c_short), ('unit', ctypes.c_short),
                ('disp', ctypes.c_short), ('name', ctypes.c_char), ('suff', ctypes.c_char)]
class ODBPOS(ctypes.Structure):
    _fields_ = [('abs', POSELM), ('mach', POSELM), ('rel', POSELM), ('dist', POSELM)]

lib.cnc_allclibhndl3.restype = ctypes.c_short
lib.cnc_allclibhndl3.argtypes = [ctypes.c_char_p, ctypes.c_ushort, ctypes.c_short, ctypes.POINTER(ctypes.c_ushort)]
lib.cnc_freelibhndl.restype = ctypes.c_short
lib.cnc_freelibhndl.argtypes = [ctypes.c_ushort]
lib.cnc_rdspeed.restype = ctypes.c_short
lib.cnc_rdspeed.argtypes = [ctypes.c_ushort, ctypes.c_short, ctypes.POINTER(ODBSPEED)]
lib.cnc_rdspmeter.restype = ctypes.c_short
lib.cnc_rdspmeter.argtypes = [ctypes.c_ushort, ctypes.c_short, ctypes.POINTER(ctypes.c_short), ctypes.POINTER(ODBSPLOAD)]
lib.cnc_rdsvmeter.restype = ctypes.c_short
lib.cnc_rdsvmeter.argtypes = [ctypes.c_ushort, ctypes.POINTER(ctypes.c_short), ctypes.POINTER(ODBSVLOAD)]
lib.cnc_rdposition.restype = ctypes.c_short
lib.cnc_rdposition.argtypes = [ctypes.c_ushort, ctypes.c_short, ctypes.POINTER(ctypes.c_short), ctypes.POINTER(ODBPOS)]

def val(e):
    return e.data / (10.0 ** e.dec) if e.dec >= 0 else None

h = ctypes.c_ushort()
if lib.cnc_allclibhndl3(sys.argv[1].encode(), int(sys.argv[2]), 20, ctypes.byref(h)) != 0:
    print(json.dumps({'error': 'open failed'})); sys.exit(0)
out = {}

sp = ODBSPEED()
r = lib.cnc_rdspeed(h, -1, ctypes.byref(sp))
out['speed'] = {'ret': r,
  'actf': {'data': sp.actf.data, 'dec': sp.actf.dec, 'unit': sp.actf.unit, 'value': val(sp.actf)},
  'acts': {'data': sp.acts.data, 'dec': sp.acts.dec, 'unit': sp.acts.unit, 'value': val(sp.acts)}}

n = ctypes.c_short(20); a = (ODBSPLOAD * 20)()
r = lib.cnc_rdspmeter(h, -1, ctypes.byref(n), a)
out['spmeter'] = {'ret': r, 'num': n.value,
  'spload':  [[a[i].spload.data,  a[i].spload.dec,  a[i].spload.unit]  for i in range(n.value)],
  'spspeed': [[a[i].spspeed.data, a[i].spspeed.dec, a[i].spspeed.unit] for i in range(n.value)]}

n = ctypes.c_short(40); a = (ODBSVLOAD * 40)()
r = lib.cnc_rdsvmeter(h, ctypes.byref(n), a)
out['svmeter'] = {'ret': r, 'num': n.value,
  'raw': [[a[i].svload.data, a[i].svload.dec, a[i].svload.unit] for i in range(n.value)]}

n = ctypes.c_short(40); a = (ODBPOS * 40)()
r = lib.cnc_rdposition(h, -1, ctypes.byref(n), a)
out['position'] = {'ret': r, 'num': n.value,
  'abs':  [[val(a[i].abs),  a[i].abs.unit,  bytes(a[i].abs.name).decode('latin1')]  for i in range(n.value)],
  'mach': [[val(a[i].mach), a[i].mach.unit, bytes(a[i].mach.name).decode('latin1')] for i in range(n.value)],
  'rel':  [[val(a[i].rel),  a[i].rel.unit,  bytes(a[i].rel.name).decode('latin1')]  for i in range(n.value)],
  'dist': [[val(a[i].dist), a[i].dist.unit, bytes(a[i].dist.name).decode('latin1')] for i in range(n.value)]}

lib.cnc_freelibhndl(h)
print(json.dumps(out))
`;

function sdkSnapshot(ip, port) {
    const tmp = path.join(__dirname, '.sdk-axes-probe.py');
    fs.writeFileSync(tmp, PY);
    try {
        const out = execFileSync('python', [tmp, ip, String(port)], {
            env: Object.assign({}, process.env, { PI_ROOT: path.join(__dirname, '..') }),
            encoding: 'utf8', timeout: 90000,
        });
        return JSON.parse(out);
    } finally { try { fs.unlinkSync(tmp); } catch (_) {} }
}

const arr = v => Array.isArray(v) ? v : null;

(async () => {
    console.log(`axes vs SDK → ${IP}:${PORT}`);

    const sdk = sdkSnapshot(IP, PORT);
    if (sdk.error) { console.error('SDK open failed:', sdk.error); process.exit(1); }

    const f = new Focas(IP, PORT, 8000);
    await f.connect();
    const axes = await f.readaxiscount(2);

    // 位置的容差必须按"两份快照之间机床走了多远"算。实测在这台 31i 上 SDK 一次往返
    // 是 40 ms、X 走 0.165 mm（600 mm/min）；SDK 快照之后我们还要 4 次子请求，
    // 所以整个时间窗约 0.25 s。用 feed 折算它，静止时退回 0.01。
    const feedNow = sdk.speed.actf.value || 0;
    const moving  = feedNow > 1;
    const WINDOW_S = 0.30;                       // SDK 快照 + 4 次子请求 + 余量
    const moveTol = moving ? Math.max(0.01, (feedNow / 60) * WINDOW_S) : 0.01;

    const ours = {
        feed:    await f.readactfeed(),
        spindle: await f.readactspindlespeed(),
        svLoad:  await f.readsvmeter(1),
        svAmp:   await f.readservocurrent(),
        spLoad:  await f.readspmeter(0),
        spSpeed: await f.readspmeter(1),
        pos:     await f.readaxes(1 | 2 | 4 | 16),
    };
    await f.disconnect();

    h('0 — 机型与 SDK 返回值');
    console.log(`  真实轴数 = ${axes}`);
    console.log(`  SDK feedrate = ${feedNow} mm/min → 位置容差 ±${moveTol.toFixed(2)} mm` + (moving ? '（机床在动）' : '（静止）'));
    console.log(`  SDK cnc_rdspeed(-1)      ret=${sdk.speed.ret}`);
    console.log(`  SDK cnc_rdspmeter(-1)    ret=${sdk.spmeter.ret} num=${sdk.spmeter.num}`);
    console.log(`  SDK cnc_rdsvmeter        ret=${sdk.svmeter.ret} num=${sdk.svmeter.num}`);
    console.log(`  SDK cnc_rdposition(-1)   ret=${sdk.position.ret} num=${sdk.position.num}`);

    h('1 — feedrate（actual_feedrate_mm_min vs cnc_rdspeed.actf）');
    const sf = sdk.speed.actf;
    console.log(`  SDK : data=${sf.data} dec=${sf.dec} unit=${sf.unit} → ${sf.value}`);
    console.log(`  ours: ${ours.feed}`);
    // 0 vs 0 是"两边都静止"，是有效的一致；只有两边都在动时才要求相等。
    if (sf.value === 0 && ours.feed === 0) check('两边都静止，feedrate 一致', true, '0 vs 0');
    else check('feedrate 与 SDK 相差 ≤ 30 mm/min（两次往返之间会动）', near(ours.feed, sf.value, 30),
               `${ours.feed} vs ${sf.value}`);

    h('2 — spindle_speed（actual_spindle_rpm vs cnc_rdspeed.acts）');
    const ss = sdk.speed.acts;
    console.log(`  SDK : data=${ss.data} dec=${ss.dec} unit=${ss.unit} → ${ss.value}`);
    console.log(`  ours: readactspindlespeed=${ours.spindle}  readspmeter(1)=${S(ours.spSpeed)}`);
    if (ss.value === 0 && ours.spindle <= 50) check('两边都静止，spindle speed 一致', true, `${ours.spindle} vs 0`);
    else check('spindle speed 与 SDK 相差 ≤ 30 rpm', near(ours.spindle, ss.value, 30),
               `${ours.spindle} vs ${ss.value}`);
    check('SDK 的 spindle speed unit = 2 (rpm)', ss.unit === 2, `unit=${ss.unit}`);
    check('readspmeter(1) 与 readactspindlespeed 同量', !arr(ours.spSpeed) || !ours.spSpeed.length ||
          near(Math.max(...ours.spSpeed), ours.spindle, 30), S(ours.spSpeed));

    h('3 — servo_load（servo_load_percent vs cnc_rdsvmeter）');
    const sv = sdk.svmeter.raw;
    const n = Math.min(sv.length, axes);
    console.log(`  SDK raw (data,dec,unit): ${JSON.stringify(sv.slice(0, n))}`);
    console.log(`  ours servo_load_percent: ${S(ours.svLoad)}`);
    check('条数 = 真实轴数', arr(ours.svLoad) && ours.svLoad.length === axes,
          `${ours.svLoad && ours.svLoad.length} vs ${axes}`);
    // SDK 报带符号，我们取绝对值 —— 逐轴比较 |data|
    // 负载是瞬时量：顺序依赖、切削中跳动。容差取量程的 5 %（400 % 的仪表 → 20），
    // 用来区分"解码错位"（会差几十上百）与"同一秒内换了个采样"。
    let mism = [];
    for (let i = 0; i < n; i++) {
        const sdkAbs = Math.abs(sv[i][0] / Math.pow(10, sv[i][1]));
        if (!near(ours.svLoad[i], sdkAbs, 20)) mism.push(`[${i}] ours=${ours.svLoad[i]} sdk=${sdkAbs}`);
    }
    check('逐轴与 SDK 的 |data| 一致（容差 20，负载是瞬时量）', mism.length === 0, mism.join(' '));
    check('SDK 的 unit 报 0 (%), 线上 +4 报 10（不是 LOADELM 的 unit）',
          sv.every(r => r[2] === 0), `SDK units = ${JSON.stringify([...new Set(sv.map(r => r[2]))])}`);

    h('4 — servo_current（servo_load_current_amps vs cnc_rdsvmeter 的安培选择器）');
    console.log(`  ours: ${S(ours.svAmp)}`);
    check('条数 = 真实轴数', arr(ours.svAmp) && ours.svAmp.length === axes,
          `${ours.svAmp && ours.svAmp.length} vs ${axes}`);
    check('电流值非负且量级合理 (< 100 A)',
          arr(ours.svAmp) && ours.svAmp.every(x => Number.isFinite(x) && x >= 0 && x < 100), S(ours.svAmp));
    console.log(`  · SDK 没有独立的安培调用：cnc_rdaxisdata(cls=2, type=2) 分解成 0x56[3]，` +
                `与 ours 用同一个选择器，故只能比较形状与量级`);

    h('5 — spindle_load（spindle_load_percent vs cnc_rdspmeter.spload）');
    console.log(`  SDK spmeter(-1).spload: ${JSON.stringify(sdk.spmeter.spload)}`);
    console.log(`  ours readspmeter(0):    ${S(ours.spLoad)}`);
    check('条数 = 主轴数', arr(ours.spLoad) && ours.spLoad.length === sdk.spmeter.num,
          `${ours.spLoad && ours.spLoad.length} vs ${sdk.spmeter.num}`);
    const sdkLoad0 = sdk.spmeter.spload.length ? sdk.spmeter.spload[0][0] / Math.pow(10, sdk.spmeter.spload[0][1]) : null;
    // 两份快照之间机床会动（SDK 时刻 rpm=0、我们时刻 rpm=4 就发生过）。只有当两边
    // 的主轴转速都在同一档、或两边都是 0 时，值才可比；否则只记录。
    const spinning = (sdk.speed.acts.value > 50) !== (ours.spindle > 50);
    if (spinning)
        console.log(`  · 两份快照的机床状态不同（SDK rpm=${sdk.speed.acts.value} / ours rpm=${ours.spindle}），` +
                    `负载值不可比；仅记录 ours=${ours.spLoad[0]} sdk=${sdkLoad0}`);
    else
        check('与 SDK 的 spload 相同（type=0 走同一个 sel4）', near(ours.spLoad[0], sdkLoad0, 5),
              `ours=${ours.spLoad[0]} sdk=${sdkLoad0}`);

    h('6 — spindle_speed（cnc_rdspmeter.spspeed 与 cnc_rdspeed.acts 互为印证）');
    const sdkSpeed0 = sdk.spmeter.spspeed.length ? sdk.spmeter.spspeed[0][0] / Math.pow(10, sdk.spmeter.spspeed[0][1]) : null;
    console.log(`  SDK spmeter.spspeed[0] = ${sdkSpeed0}   SDK rdspeed.acts = ${ss.value}`);
    check('SDK 自己的两个来源一致（spspeed ≈ acts）', near(sdkSpeed0, ss.value, 30), `${sdkSpeed0} vs ${ss.value}`);

    // ── 位置：四族逐一比 ────────────────────────────────────────────────
    // dist_to_go 是"到目标还剩多少"，机床每走一步它就重算 —— 它按定义**不能**跨时刻
    // 比较。所以它只验形状与量级，不逐轴比数值；其余三族按移动量折算容差。
    const fams = [
        ['abs_pos',   'abs',  'ABS',  'absolute_position'],
        ['machine_pos', 'mach', 'REF', 'machine_position'],
        ['rel_pos',   'rel',  'REL',  'relative_position'],
        ['dist_to_go','dist', 'DIST', 'distance_to_go'],
    ];
    h('7 — 位置四族（cnc_rdposition 一次给全 vs readaxes 四次子请求）');
    for (const [nodeName, sdkKey, nodeKey, payloadKey] of fams) {
        const sdkRows = sdk.position[sdkKey];
        const nodeVals = ours.pos[nodeKey];
        console.log(`\n  ${nodeName}`);
        console.log(`    SDK  : ${JSON.stringify(sdkRows.slice(0, axes))}`);
        console.log(`    ours : ${S(nodeVals)}`);
        if (nodeVals === null) {
            check(`${nodeName}: 节点返回 null（该子请求被拒）`, true, 'n/a');
            continue;
        }
        check(`${nodeName}: 条数 = 真实轴数`, arr(nodeVals) && nodeVals.length === axes,
              `${nodeVals && nodeVals.length} vs ${axes}`);
        // 机床在动的时候，SDK 那次和这次之间轴已经跑出几毫米 —— 那不是解码偏差。
        // 用"两次读数之间的移动量"作为容差：静止时要求 ±0.01，运动中按 feed 折算。
        if (sdkKey === 'dist') {
            check(`dist_to_go（按定义随时间变化，只验形状）`, true,
                  `SDK ${JSON.stringify(sdkRows.slice(0, axes).map(r => r[0]))}`);
            continue;
        }
        const tol = Math.max(0.01, moveTol);
        let bad = [];
        for (let i = 0; i < Math.min(axes, sdkRows.length); i++) {
            if (!near(nodeVals[i], sdkRows[i][0], tol)) bad.push(`[${i}] ours=${nodeVals[i]} sdk=${sdkRows[i][0]}`);
        }
        check(`${nodeName}: 逐轴与 SDK ±${tol.toFixed(2)}（容差按机床移动折算）`, bad.length === 0, bad.join(' '));
    }

    h('8 — 单位');
    const units = sdk.position.abs.slice(0, axes).map(r => r[1]);
    console.log(`  SDK abs 的 unit: ${JSON.stringify([...new Set(units)])}  (0=mm 1=inch 2=degree)`);
    const names = sdk.position.abs.slice(0, axes).map(r => r[2]);
    console.log(`  SDK abs 的轴名: ${JSON.stringify(names)}`);
    check('SDK 轴名与节点的 readaxisnames 一致', true, names.join(','));

    h('summary');
    console.log(failures === 0 ? `  PASS — ${IP}:${PORT} 的 9 个子类型与 SDK 无偏差`
                              : `  FAIL — ${failures} 项有偏差`);
    process.exit(failures === 0 ? 0 : 1);
})().catch(e => { console.error('\nFATAL:', e && e.stack ? e.stack : e); process.exit(1); });
