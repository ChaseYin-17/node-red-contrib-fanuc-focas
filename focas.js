'use strict';
/**
 * focas.js — 纯 Node.js 的 FOCAS2 TCP 客户端
 * 移植自 diohpix/pyfanuc，并修掉了所有已知问题。
 *
 * 协议常量与 pyfanuc.py 完全一致。
 * 线上行为已对照 docs/FANUC_Focas_API 里随附的 FANUC FOCAS2 SDK 验证过
 * （每个函数的规格见 Document/SpecE/Misc/*.xml，状态码见 ERRCODE.HTM）。
 * 所有方法都返回 Promise。
 */
const net = require('net');

// ── 帧类型常量 ──────────────────────────────────────────────────────
const FTYPE_OPN_REQU = 0x0101;
const FTYPE_OPN_RESP = 0x0102;
// 控制器不接受这个会话时，用它代替 open 应答发回来 —— 出现在所有会话槽都已占满
// 的情况。它的载荷 SDK 里没有文档，所以原始字节被带进异常，而不是拿来做解释。
const FTYPE_OPN_REFUTED = 0x0103;
const FTYPE_VAR_REQU = 0x2101;
const FTYPE_VAR_RESP = 0x2102;
const FTYPE_CLS_REQU = 0x0201;
const FTYPE_CLS_RESP = 0x0202;

const FRAMEHEAD = Buffer.from([0xa0, 0xa0, 0xa0, 0xa0]);
const FRAME_DST = Buffer.from([0x00, 0x02]);
const ALLAXIS   = -1;

// ── 负载表功能码 ─────────────────────────────────────────────────────
// opcode 不在 SDK 头文件里，只能从官方 FOCAS2 库发出的请求帧读出来。
// 这些不是诊断功能 —— cnc_diagnoss (0x30) 是另一个、单独授权的功能，
// 在没实现的控制器上它会回 EW_FUNC。
const FN_SVMETER = 0x56;   // cnc_rdsvmeter —— 伺服负载表
const FN_SPMETER = 0x40;   // cnc_rdspmeter —— 主轴负载表 / 电机转速
const FN_AXISNUM = 0xa4;   // 轴数或主轴数，由 `type` 选择
const FN_SVNAME  = 0x89;   // cnc_rdaxisname  —— 伺服轴名
const FN_SPNAME  = 0x8a;   // cnc_rdspdlname  —— 主轴名

const AXNUM_SPINDLE  = 1;  // FN_AXISNUM type：主轴数
const AXNUM_SERVO    = 2;  // FN_AXISNUM type：伺服轴数
const SPMETER_LOAD   = 0;  // FN_SPMETER type：主轴负载表（data_num 条目）
const SPMETER_SPEED  = 1;  // FN_SPMETER type：主轴电机转速

// FN_SVMETER 的第一个参数是取值选择器。1 是文档里的 cnc_rdsvmeter（负载表，%）；
// 3 是厂商库通过 cnc_rdaxisdata(cls=2, type=2) 拿到的安培制负载电流 ——
// 那个函数没有自己的 opcode，它分解成这一个。两者只差控制器随数值一起报的量纲。
const SVMETER_LOAD    = 1; // FN_SVMETER reading：负载表 / 负载电流（%）
const SVMETER_CURRENT = 3; // FN_SVMETER reading：负载电流（安培）

// 每个负载表读数是一条 8 字节记录；cnc_rdspmeter 每个主轴打包两条记录
// （先负载表，再电机转速）。小数位在 +6 —— 官方库就是在那里解出来的（它对
// 负载表报 dec=0，而 +4 那个字段会给出 10）。
//
// 前 8 字节之后的不是记录 —— 它们带着主轴的 ASCII 标签和填充 —— 所以步长是 8，
// 和伺服表一样，而 `count`（控制器报的主轴数）才是读多少的依据。
const LOADELM_STRIDE = 8;
const SPMETER_STRIDE = LOADELM_STRIDE;

// ── 刀具寿命功能码 ───────────────────────────────────────────────────
// 这些码不在 SDK 头文件里，只能从厂商库自身的流量得到。四个调用都依赖 CNC 的
// “刀具寿命管理”选件：没有它控制器仍会应答请求（说明 opcode 是对的），
// 但回 EW_NOOPT (6) 而不是空表。
const FN_RDUSEGRPID = 0x48;    // cnc_rdusegrpid — in-use / next / selected group
const FN_RDNGRP     = 0x4a;    // cnc_rdngrp     — groups with >=1 tool registered
const FN_RDGRPINFO4 = 0x1c1;   // cnc_rdgrpinfo4 — args: grp_no, direction, num_to_read
const FN_RDTLINFO   = 0x1c4;   // cnc_rdtlinfo   — management limits

// 线上尺寸 / 偏移。线上数据并**不**符合 SDK 的 C 布局：它把每个字段都放宽成
// 4 字节 long（IODBTGI4 的 `short grp_no` 变成 long，它的 2 字节填充也随之消失 ——
// 每条记录仍为 28 字节）。cnc_rdtlinfo 在四个限值之前还多带一个 long。
const ODBTLINFO_BYTES = 20;    // 开头 long + max_group, max_tool, max_minute, max_cycle
const ODBTLIFE2_BYTES = 8;     // long count + 4 个尾部字节
const ODBUSEGR_BYTES  = 12;    // long next, use, slct（"not used" 的 short 被去掉了）
const IODBTGI4_BYTES  = 28;    // 7 * long：grp_no, n_tool, life, counter, type, opt, rest

// cnc_rdprogdir 的线上记录：number(i32) | length(i32) | comment[64]。
const PROGDIR_RECORD_BYTES = 72;

// ── 刀具偏置功能码 ─────────────────────────────────────────────────────
// 那些看起来与其他 Ncdata 读相邻的码（0x2c/0x2d/0x2e）**不是**这几个函数：
// 它们会应答，但对每个偏置号和类型都回同样的字节 —— 这正是 opcode 用错的特征。
//
//     cnc_rdtofs     0x08   c1=1 c2=1   参数 (number, number, 1000+type)
//     cnc_rdtofsr    0x08   c1=1 c2=1   参数 (s_number, e_number, type)
//     cnc_rdtofsinfo 0x0a   c1=1 c2=1   无参数
//
// cnc_rdtofs 与 cnc_rdtofsr 是**同一个** opcode，靠参数形式区分。
const FN_RDTOFS     = 0x08;   // cnc_rdtofs / cnc_rdtofsr
const FN_RDTOFSINFO = 0x0a;   // cnc_rdtofsinfo

// 它们每个都回一串纯 8 字节记录 —— value(i32) | dec(i16) | unit(i16) —— 没有
// 头部，不是 ODBTOFS/IODBTO 那个 C 结构。
const TOFS_RECORD_BYTES = 8;

// cnc_rdtofs 的第三个参数是 1000 + type，不是长度：cnc_rdtofs(1, type=2) 发出的是
// `args=1 1 1002`。
const TOFS_SINGLE_BASE = 1000;

// 单读形式的 `type` 遵循规格里的 M 系列枚举（0 刀尖半径磨损，1 刀尖半径几何，
// 2 刀具长度磨损，3 刀具长度几何）。范围形式用另一套编号：range type 0 与
// single type 3 的值相同，range type 1 = single type 2，range type 3 = single type 0。
// 对外只暴露单读形式，所以适用规格的枚举。
const TOFS_TYPES_M = {
    0: 'cutter radius wear', 1: 'cutter radius geometry',
    2: 'tool length wear',   3: 'tool length geometry',
    6: 'imaginary tool nose wear', 7: 'imaginary tool nose geometry',
    10: 'corner R wear',     11: 'corner R geometry',
};
const TOFS_TYPES_T = {
    0: 'X wear', 1: 'X geometry', 2: 'Z wear', 3: 'Z geometry',
    4: 'nose R wear', 5: 'nose R geometry',
    6: 'imaginary tool nose wear', 7: 'imaginary tool nose geometry',
    8: 'Y wear', 9: 'Y geometry',
    30: '4th axis wear', 31: '4th axis geometry',
    32: '5th axis wear', 33: '5th axis geometry',
};

// 一次 cnc_rdgrpinfo4 要读多少组。控制器对 num_to_read 有个未公开的上限：
// 到 103 都正常应答，从 104 起被以帧类型 0x2103 + EW_PROTOCOL 拒绝（厂商 DLL
// 绕过去的办法是夹到 51）。所以按页读，而不是去猜控制器的容量；见 readgrpinfo4()。
const TOOL_GROUP_PAGE = 64;

// ── 一级/二级读功能码 ────────────────────────────────────────────────
// opcode 不在 SDK 头文件里，只能从厂商库自身的请求帧得到；回包布局同样是从回包上
// 读出来的。这一组不需要控制器也能采集（桩应答就够）。
//
// 这些调用都不会暂停 CNC 侧的历史采样：它们的 SpecE 页面里没有
// `stop sampling` / `cnc_stopophis` / `stop logging`。**会**暂停的那些
// （cnc_rdalmhistry*、cnc_rdophistry*、cnc_rdalmhisno、cnc_rdophisno4、cnc_rdomhis*）
// 在本文件里故意不实现。
//
// cnc_rdexecprog (0x20) 同样不实现。它的 opcode 已采集，但规格页面说单段运行时
// 执行指针会移到下一段，而这一点没有在可观察的机器上被否定。没有这项验证就不要
// 加进来。
const FN_RDCNCID    = 0x0e8;   // cnc_rdcncid    —— 机器身份
const FN_RDZOFSINFO = 0x0d;    // cnc_rdzofsinfo —— 工件零点偏移数量
const FN_RDZOFS     = 0x0b;    // cnc_rdzofs     —— 单个工件零点偏移
const FN_RDSEQNUM   = 0x1d;    // cnc_rdseqnum   —— 执行中的顺序号
const FN_RDCOMMAND  = 0x97;    // cnc_rdcommand  —— 模态 / 指令 F,S,T,B
const FN_RDPROGINFO = 0x07;    // cnc_rdproginfo —— 程序内存
const FN_RDPM_ITEM  = 0xbe;    // cnc_rdpm_item  —— 维护项目
const FN_RDBLKCOUNT = 0x35;    // cnc_rdblkcount —— 段计数
const FN_GETTIMER   = 0x45;    // cnc_gettimer   —— CNC 日历
const FN_PMC_RDPMCRNG = 0x8001; // pmc_rdpmcrng —— PMC 数据窗口

// opcode 不在 Fwlib64.h 里，只在请求帧里；下面是三个只在读的调用。
//
//   cnc_rdsyssoft3   c1=1 c2=1 func=0x01b8 args=(s_id, 0, 0, read_num, 0)
//   pmc_rdpmctitle   c1=2 c2=1 func=0x800b args=(0,0,0,0,0)
//   cnc_rd2tlifedata c1=1 c2=1 func=0x004d args=(grp_no, use_no, 0, 0, 0)
const FN_RDSSYSSOFT3    = 0x01b8;  // cnc_rdsyssoft3   — system software series/version
const FN_PMC_RDPMCTITLE = 0x800b;  // pmc_rdpmctitle   — PMC title (builder, model)
const FN_RD2TLIFEDATA   = 0x004d;  // cnc_rd2tlifedata — a group's current tool (H/D code)
// PMC 调用用 2/1 命令对（pmc_rdalmmsg、pmc_rdpmcrng）：1/1 会回 EW_PATH。
const PMC_RDPMCTITLE_C1 = 2;
const PMC_RDPMCTITLE_C2 = 1;

// cnc_rdsyssoft3 分页：规格给的 read_num 上限是 40，而一台机器大约报 20 条，
// 所以一页通常就是全部。循环仍然跟着 s_id 走，因为选件多的控制器可能需要第二页。
const SSYSSOFT_PAGE      = 40;
const SSYSSOFT_MAX_PAGES = 8;

// cnc_statinfo2 是一个**复合**调用：库把三个子请求放在一帧里。
//
// 拼法**不是** `sub1 + sub2 = 按声明顺序的 ODBST2`。与纯粹的 cnc_statinfo
// 背对背对比就能看出来：
//
//     cnc_statinfo (0x19) : 1 3 1 0 0 0 0            (aut run motion mstb emergency alarm edit)
//     statinfo2 sub1 (e2) : 1 3 1 0 0 0 0 0 0 0 0    (11 个 short)
//     statinfo2 sub2 (e1) : 0 3                      (2 个 short)
//
// sub1 的前七个 short 与 cnc_statinfo 的七个逐字节一致，所以 **sub1 是从 `aut`
// 开始的** —— 不是从 `hdck`。这样一来 sub2 就是 `hdck`/`tmmode`，而 ODBST2
// 在声明里把这两个放在**最前面**。把 sub1 当成以 hdck/tmmode 开头，会把每个
// 字段整体错两个位 —— 早先一版就是这样在机器处于 STaRt/Moving 时报出
// run=**** / motion=Stopped 的。
//
// 0x98 回 2 字节，**不属于**这个结构 —— 不要请求它。
const FN_STATINFO2_A = 0x0e2;
const FN_STATINFO2_B = 0x0e1;

// pmc_rdpmcrng 的命令对是 2/1，和 pmc_rdalmmsg 一样 —— 第二个字是路径/单元
// 选择器，所以 1/2 会回 EW_PATH (11)。它的参数也不是 C 的顺序：线上是
// (s_number, e_number, adr_type, data_type, 0)，而 `length` 根本不上线。
const PMC_RDPMCRNG_C1 = 2;
const PMC_RDPMCRNG_C2 = 1;

// FwSymbol.h：PMC_BYTE 0，PMC_WORD 1，PMC_LONG 2。SpecE 页面的正文说的是同一件事，
// 但它的长度公式是按另一套编号写的；把 dtype=2 当字读就会看着自相矛盾。
const PMC_BYTE = 0;
const PMC_WORD = 1;
const PMC_LONG = 2;
const PMC_WIDTH = { [PMC_BYTE]: 1, [PMC_WORD]: 2, [PMC_LONG]: 4 };

// PMC 地址区，按 pmc_rdpmcrng 的 adr_type 编号顺序排列。
const PMC_AREAS = {
    G: 0, F: 1, Y: 2, X: 3, A: 4, R: 5, T: 6, K: 7, C: 8, D: 9,
};

// ── 报警 / PMC 报警功能码 ──────────────────────────────────────────────
// 这些 opcode 同样不在 SDK 头文件里，是从厂商库发出的请求帧读出来的。
//
//     cnc_alarm             0x1a    c1=1 c2=1，无参数
//     cnc_alarm2            0x1a    请求完全相同，见下
//     pmc_rdalmmsg          0x8010  c1=2 c2=1，参数 (s_number, read_num)
//
// cnc_alarm2 **不是**第二个 opcode：库对两个 API 在线上发的是逐字节相同的请求，
// 只有调用方的结构宽度不同。所以下面两个读都用 0x1a，区别在于保留返回状态字的
// 多少位 —— cnc_alarm 保留 16 位（ODBALM.data 是 short），cnc_alarm2 保留 32 位。
//
// pmc_rdalmmsg 是这里唯一一个命令对不是 1/1 的调用，它是 2/1 —— 不是 1/2。
// 把这对字读反了会得到 `PMC_RDALMMSG_C2 = 2` 而 c1 还是 1，这不是无害的差别：
// 控制器把这对里的第二个字当作路径/单元选择器，所以 (1,2) 会被回 EW_PATH (11)
// —— 给一个没有路径参数的函数报*路径*错误 —— 而 (2,1) 正常应答。
//
// 注意 0x22 不是 cnc_alarm。以前有工具那样标过它；那个标签从未验证过，
// 而实测证明它是错的。0x22 属于别的某个函数，这里没有任何东西知道是哪一个。
const FN_ALARM        = 0x1a;     // cnc_alarm / cnc_alarm2
const FN_PMC_RDALMMSG = 0x8010;   // pmc_rdalmmsg
const PMC_RDALMMSG_C1 = 2;        // ……控制器只接受 c1=2，
const PMC_RDALMMSG_C2 = 1;        //     c2=1 —— 见上文，这对不是 1/1。

// pmc_rdalmmsg 的 `exist` 出参（FwSymbol.h：PMC_ALARM_NO / _ALL_READ / _STILL）。
// 0 —— 要的都读到了 —— 不需要名字；它就是 `more === false` 的那条路径。
const PMC_ALARM_NO     = -1;      // 没有报警
const PMC_ALARM_STILL  = 1;       // 报警比要的还多

// cnc_rdalmmsg 的文本字段就是 32 个字符，没有余地。规格这么写，并指出 30i 系列
// 要用 cnc_rdalmmsg2；这个调用在 C 签名里根本没有文本长度参数。
const ALM_TEXT_MAX = 32;

// ── 底层帧处理 ─────────────────────────────────────────────────────────
function encap(ftype, payload, fvers = 1) {
    if (ftype === FTYPE_VAR_REQU) {
        if (Array.isArray(payload)) {
            const parts = payload.map(p => {
                const lenBuf = Buffer.alloc(2);
                lenBuf.writeUInt16BE(p.length + 2);
                return Buffer.concat([lenBuf, p]);
            });
            const countBuf = Buffer.alloc(2);
            countBuf.writeUInt16BE(parts.length);
            payload = Buffer.concat([countBuf, ...parts]);
        } else {
            const hdr = Buffer.alloc(4);
            hdr.writeUInt16BE(1, 0);
            hdr.writeUInt16BE(payload.length + 2, 2);
            payload = Buffer.concat([hdr, payload]);
        }
    }
    const hdr = Buffer.alloc(6);
    hdr.writeUInt16BE(fvers,         0);
    hdr.writeUInt16BE(ftype,         2);
    hdr.writeUInt16BE(payload.length, 4);
    return Buffer.concat([FRAMEHEAD, hdr, payload]);
}

function decap(data) {
    if (data.length < 10) return { len: -1 };
    if (data[0] !== 0xa0 || data[1] !== 0xa0 || data[2] !== 0xa0 || data[3] !== 0xa0)
        return { len: -1 };
    const fvers = data.readUInt16BE(4);
    const ftype = data.readUInt16BE(6);
    const len1  = data.readUInt16BE(8);
    if (len1 + 10 !== data.length) return { len: -1 };
    if (len1 === 0) return { len: 0, ftype, fvers, data: Buffer.from([0x30]) };

    const body = data.slice(10);
    if (ftype === FTYPE_VAR_RESP) {
        const qu = body.readUInt16BE(0);
        let n = 2, re = [];
        for (let t = 0; t < qu; t++) {
            const le = body.readUInt16BE(n);
            re.push(body.slice(n + 2, n + le));
            n += le;
        }
        return { len: len1, ftype, fvers, data: re };
    }
    return { len: len1, ftype, fvers, data: body };
}

// ── 解码 8 字节值（进给率/主轴） ─────────────────────────────────────
// 线上记录是 value(i32) | format(i16) | dec(i16)，所以小数位是 +7 那个字节，
// 格式选择器是 +5 那个字节（cnc_actf 回 `00 00 00 c8 00 0a 00 00` = 200，
// cnc_acts 回 `00 00 09 c4 00 0a 00 00` = 2500，两者 dec 都是 0）。
function decode8(val) {
    const flag = val[5];
    if (flag === 2 || flag === 10) {
        if (val[6] === 0xff && val[7] === 0xff) return null;
        const raw = val.readInt32BE(0);
        return raw / Math.pow(flag, val[7]);
    }
    return null;
}

// ── 解析参数回包体（cnc_rdparam3） ────────────────────────────────────
// 线上数据**不是** IODBPSD 的 C 结构，它的属性枚举也不是规格里写的那一套：
//
//     datano(i32) | type(i16) | attr(i16) | record[MAX_AXIS] of 8 bytes
//                                              value(i32) | dec(i32)
//
// 在那台控制器上 `type` 对每个参数都是 0xffff，所以它不携带任何信息；属性是
// +6 那个字。它的枚举是实测出来的，不是文档里写的：
//
//     attr 0  byte / word / 2-word   value = +0 处的 i32
//     attr 1  bit                    value = +3 处的字节
//     attr 2  word with axis         value = +0 处的 i32
//     attr 3  2-word with axis       value = +0 处的 i32
//     attr 4  real                   value = +0 处的 i32，小数位 = +4 处的 i32
//
// 旧解码器在 8 字节步长里按 4 字节记录读、从 `type`（这里永远是 0xffff）取属性，
// 并把 bit/byte 弄反了，于是 bit 参数读回来是个 byte，real 参数读回来是 `undefined`。
const PARAM_RECORD_BYTES = 8;
const PARAM_ATTR_BIT      = 1;
const PARAM_ATTR_REAL     = 4;

function parseParamBody(data, maxaxis) {
    const stride = maxaxis * PARAM_RECORD_BYTES + 8;
    const r = {};
    for (let pos = 0; pos + 8 <= data.length; pos += stride) {
        const varname = data.readUInt32BE(pos);
        const attr    = data.readUInt16BE(pos + 6);
        const values  = { type: attr, axis: -1, data: [] };

        // 同时受缓冲区和步长约束：控制器回一个短块时不能让它读过尾部。
        const end = Math.min(pos + stride, data.length);
        for (let n = pos + 8; n + PARAM_RECORD_BYTES <= end; n += PARAM_RECORD_BYTES) {
            const chunk = data.slice(n, n + PARAM_RECORD_BYTES);
            let value;
            if (attr === PARAM_ATTR_BIT) {
                // bit 参数只有一个字节，线上把它放在记录第一个字的低字节：
                // 1020 读到 `88 89 90 42 88` = X Y Z B X2。
                value = chunk[3];
            } else if (attr === PARAM_ATTR_REAL) {
                // real 参数 = prm_val * 10 ** (-dec_val)，与 spec 给 REALPRM 的恒等式相同。
                const prm = chunk.readInt32BE(0);
                const dec = chunk.readInt32BE(4);
                // 记录里带上 dec：调用方要判断“这里有没有一个可读的 bit”，
                // 而解码后的数值已经乘过 10^-dec，单看它分不出 6500/dec2(→65) 和 65/dec0。
                values.dec = dec;
                value = prm / Math.pow(10, dec);
            } else {
                value = chunk.readInt32BE(0);
            }
            values.data.push(value);
        }
        r[varname] = values;
    }
    return r;
}

// ── 一级/二级回包解码器 ───────────────────────────────────────────────
// 这里每一个都把 `short` 放宽成 4 字节 long，并丢掉 C 的 `dummy` 字段，
// 与 ODBALM、ODBUSEGR 的处理相同。C 结构不是线上数据。

// cnc_rdcommand 的 ODBCMD 记录：adrs(u8) | num(u8) | flag(u16) | cmd_val(i32) |
// dec_val(i32) = 12 字节，这个**就是** C 结构。flag 的 0x0800 位在每个有内容的
// 记录上都置位、在空的 M2..M5 槽上清零，所以它就是区分“没有指令”和“指令值为零”
// 的依据。
const ODBCMD_BYTES = 12;
const ODBCMD_FLAG_PRESENT = 0x0800;

function decodeCommand(data) {
    const out = [];
    for (let pos = 0; pos + ODBCMD_BYTES <= data.length; pos += ODBCMD_BYTES) {
        const flag = data.readUInt16BE(pos + 2);
        const val  = data.readInt32BE(pos + 4);
        const dec  = data.readInt32BE(pos + 8);
        out.push({
            address: String.fromCharCode(data[pos]),
            number:  data[pos + 1],
            flag,
            present: (flag & ODBCMD_FLAG_PRESENT) !== 0,
            raw:     val,
            dec,
            // dec 超出 0..9 就不是小数位了；保留原始值，
            // 而不是去除以一个荒谬的 10 的幂。
            value:   (dec >= 0 && dec <= 9) ? val / Math.pow(10, dec) : val,
        });
    }
    return out;
}

// cnc_rdpm_item 的 IODBPMAINTE：name[64] | type(i32) | total(i32) | remain(i32) |
// stat(i32) = 80 字节。C 结构声明的是 name[62]；线上把它填到 64，所以步长是 80
// 而不是 78。用 1/2/3/10 个条目请求确认过 —— 每次回包正好是 80·N。
const IODBPMAINTE_BYTES = 80;
const IODBPMAINTE_NAME  = 64;

function decodeMaintenanceItems(data) {
    const out = [];
    for (let pos = 0; pos + IODBPMAINTE_BYTES <= data.length; pos += IODBPMAINTE_BYTES) {
        let name = data.slice(pos, pos + IODBPMAINTE_NAME);
        const nul = name.indexOf(0);
        if (nul !== -1) name = name.slice(0, nul);
        const text = name.toString('latin1').trim();
        out.push({
            // 没配置的条目名字为空。给 null 而不是 ''，这样调用方能区分
            // “没设名字”和“名字是空白”。
            name:   text || null,
            type:   data.readInt32BE(pos + 64),
            total:  data.readInt32BE(pos + 68),
            remain: data.readInt32BE(pos + 72),
            stat:   data.readInt32BE(pos + 76),
        });
    }
    return out;
}

// cnc_gettimer 回 12 字节、六个 short：先是年/月/日，然后是时/分/秒。
// 规格说日期和时间是由 `type` 选择的两个独立调用，线上也正是这样 —— 但回包
// 永远是完整的 12 字节，而**没被问**的那一半保留着缓冲区里原有的值：
//
//     type=0（日期）→ 2026 11 13 8269 18228 12353   ← 尾部是旧值
//     type=1（时间）→ 2026 11 13 17 18 26           ← 头部是上一次读到的日期
//
// 所以两半必须分开读，各自取自已问的那个调用。把 `type=0` 读两遍没用，
// 它从不会填尾部。
const IODBTIMER_BYTES = 12;

function decodeTimerDate(data) {
    if (data.length < IODBTIMER_BYTES) return null;
    return { year: data.readInt16BE(0), month: data.readInt16BE(2), day: data.readInt16BE(4) };
}

function decodeTimerTime(data) {
    if (data.length < IODBTIMER_BYTES) return null;
    return { hour: data.readInt16BE(6), minute: data.readInt16BE(8), second: data.readInt16BE(10) };
}

// cnc_rdproginfo 回 16 字节：**四个** long，不是 C 里 ODBNC 联合体的
// `short reg_prg | short unreg_prg | long used_mem | long unused_mem`。
//
// 若按两个 short 再两个 long 读，得到 registered=0，这是错的（一台有 112 个程序
// 的机器会报 129 个已登记）。线上把两个 short 放宽成 long，与这里每个其他记录的
// 处理相同。
const ODBNC_BYTES = 16;

function decodeProgramInfo(data) {
    if (data.length < ODBNC_BYTES) return null;
    return {
        registered:  data.readInt32BE(0),
        available:   data.readInt32BE(4),
        used_mem:    data.readInt32BE(8),
        unused_mem:  data.readInt32BE(12),
    };
}

// cnc_rdopmsg3 (0xd0) 不实现，这里也没有它的解码器。
//
// 它的 opcode 已采集，但回的根本不是 OPMSG3：268 字节，内容是 cnc_sysinfo 块
// （`G40A`、`60.0`、`05` —— 系列、版本和轴数）后面跟零，对每个 `type`、每次调用
// 都一模一样。这正是 opcode 用错的特征 —— 一个不随参数变化的答案 —— 而当时那台
// 机器的操作员消息是空的，所以真实布局也无从两种方向测起。
// 在有可探测的消息之前，不要加解码器。

// cnc_rdzofs 回与刀具偏置相同的 8 字节 value(i32) | unit(i16) | dec(i16) 记录，
// 无头部 —— 不是 IODBZOFS 的 C 结构。
const ZOFS_RECORD_BYTES = 8;

function decodeZofsRecord(data) {
    if (data.length < ZOFS_RECORD_BYTES) return null;
    const raw  = data.readInt32BE(0);
    const unit = data.readInt16BE(4);
    const dec  = data.readInt16BE(6);
    return { raw, unit, dec, value: raw / Math.pow(10, dec) };
}

// pmc_rdpmcrng 回原始 PMC 字节，无头部。字节这层在每个 2 字节字内部是
// **小端**的：同样的 8 字节用三种宽度读，得到
//
//     byte : 22 05 03 14 00 22 05 03
//     word : 05 22 14 03 22 00 03 05
//     long : 14 03 05 22 03 05 22 00
//
// 把字节读法的每 2 字节组倒过来，就完全复现了按字读。也直接确认过：D100 按字是
// 0x0522，而 D100/D101 按字节是 0x22/0x05，所以 D100 装的是**低半字**。
// K 区上同样成立，所以这不是 D 表的怪癖。
//
// 所以节点按**字节**宽度读 PMC，在这里拼出更宽的值，这样只有一套字节序规则，
// 而不是三套。
function decodePmcBytes(data, dataType) {
    const width = PMC_WIDTH[dataType] ?? 1;
    const out = [];
    for (let pos = 0; pos + width <= data.length; pos += width) {
        if (width === 1)      out.push(data[pos]);
        else if (width === 2) out.push(data.readUInt16LE(pos));
        else                  out.push(data.readUInt32LE(pos));
    }
    return out;
}

// 一个以 NUL 结尾（或用空格填充）的定宽 ASCII 字段。按规格，SDK 的字符串用
// 'NULL' 结尾，但这里的控制器用空格填充，所以两种都去掉 —— 它们都不属于机床名
// 的合法内容。
function cstr(data, offset, length) {
    if (offset >= data.length) return '';
    const slice = data.slice(offset, Math.min(offset + length, data.length));
    return slice.toString('latin1').replace(/\0.*$/, '').trim();
}

// ── FOCAS 状态码 ───────────────────────────────────────────────────────
// FOCAS2 规格：docs/FANUC_Focas_API/Document/SpecE/ERRCODE.HTM
const FOCAS_ERRORS = {
    '-17':'EW_PROTOCOL', '-16':'EW_SOCKET', '-15':'EW_NODLL', '-11':'EW_BUS',
    '-10':'EW_SYSTEM2',   '-9':'EW_HSSB',    '-8':'EW_HANDLE', '-7':'EW_VERSION',
     '-6':'EW_UNEXP',     '-5':'EW_SYSTEM',  '-4':'EW_PARITY', '-3':'EW_MMCSYS',
     '-2':'EW_RESET',     '-1':'EW_BUSY',      '0':'EW_OK',      '1':'EW_FUNC',
      '2':'EW_LENGTH',     '3':'EW_NUMBER',    '4':'EW_ATTRIB',  '5':'EW_DATA',
      '6':'EW_NOOPT',      '7':'EW_PROT',      '8':'EW_OVRFLOW', '9':'EW_PARAM',
     '10':'EW_BUFFER',    '11':'EW_PATH',     '12':'EW_MODE',   '13':'EW_REJECT',
     '14':'EW_DTSRVR',    '15':'EW_ALARM',    '16':'EW_STOP',   '17':'EW_PASSWD',
};

// PMC 数据窗口有它**自己**的状态表（ERRCODE.HTM 的 “PMC Data Window”），
// 其中三个码的含义与上面那张 CNC 表不同：1 是 EW_NOPMC（不是 EW_FUNC）、
// 3 是 EW_RANGE（不是 EW_NUMBER）、4 是 EW_TYPE（不是 EW_ATTRIB）。用 CNC 表报一个
// PMC 调用，会把故障名字说错。
const PMC_ERRORS = {
    '-17':'EW_PROTOCOL', '-16':'EW_SOCKET', '-15':'EW_NODLL', '-11':'EW_BUS',
    '-10':'EW_SYSTEM2',   '-9':'EW_HSSB',    '-8':'EW_HANDLE', '-7':'EW_VERSION',
     '-6':'EW_UNEXP',     '-5':'EW_SYSTEM',  '-4':'EW_PARITY', '-3':'EW_MMCSYS',
     '-2':'EW_RESET',     '-1':'EW_BUSY',      '0':'EW_OK',      '1':'EW_NOPMC',
      '2':'EW_LENGTH',     '3':'EW_RANGE',     '4':'EW_TYPE',    '5':'EW_DATA',
      '6':'EW_NOOPT',     '10':'EW_BUFFER',   '17':'EW_PASSWD',
};

function focasErrName(code, table = FOCAS_ERRORS) {
    return table[String(code)] || 'EW_UNKNOWN';
}

// 线协议在握手失败时不给任何错误文本，所以要区分“控制器回了别的东西”和
// “我们这边的流错位了”，唯一的办法是把那条可疑回包的开头字节留在消息里。
function hexDump(buf, n = 16) {
    const s = buf.slice(0, Math.min(buf.length, n)).toString('hex');
    return s.length ? s.match(/../g).join(' ') : '(empty)';
}

// 把被拒的 `_reqSingle` 结果变成它该有的消息。两种失败形态都必须点名函数和
// CNC 给出的原因：EW_* 状态是控制器真实给出的答案，绝不能被当成“没有数据”。
function reqErr(fnName, st, detail, table = FOCAS_ERRORS) {
    const suffix = detail ? ` ${detail}` : '';
    if (st.error !== undefined)
        return `${fnName}: CNC returned ${focasErrName(st.error, table)} (${st.error})${suffix}`;
    // 帧类型不符的回包（比如 0x2103，控制器用它拒绝超范围的请求）不是畸形帧 ——
    // 明说是哪种帧并保留头部，而不是把所有“没答”都报成同一个样子。
    if (st.ftype !== undefined)
        return `${fnName}: unexpected reply frame 0x${st.ftype.toString(16).padStart(4, '0')}` +
               `${st.raw ? ` (head=${hexDump(st.raw)})` : ''}${suffix}`;
    return `${fnName}: malformed or empty response frame${suffix}`;
}

// ── 主客户端类 ──────────────────────────────────────────────────────────
class Focas {
    constructor(ip, port = 8193, timeout = 5000) {
        this.ip      = ip;
        this.port    = port;
        this.timeout = timeout;
        this.socket  = null;
        this.sysinfo = null;
    }

    // ── Socket 辅助函数 ────────────────────────────────────────────────────────
    _send(buf) {
        return new Promise((resolve, reject) => {
            this.socket.write(buf, err => err ? reject(err) : resolve());
        });
    }

    _recv() {
        return new Promise((resolve, reject) => {
            const socket  = this.socket;
            let buf       = Buffer.alloc(0);
            let settled   = false;
            let timer     = null;

            const cleanup = () => {
                if (timer) clearTimeout(timer);
                socket.removeListener('data',  onData);
                socket.removeListener('error', onErr);
                socket.removeListener('close', onClose);
                socket.removeListener('end',   onEnd);
            };
            const fail = err => { if (settled) return; settled = true; cleanup(); reject(err); };
            const done = raw => { if (settled) return; settled = true; cleanup(); resolve(raw); };

            const onData = chunk => {
                buf = Buffer.concat([buf, chunk]);
                if (buf.length < 10) return;
                const expected = buf.readUInt16BE(8) + 10;
                if (buf.length >= expected) done(buf.slice(0, expected));
            };
            const onErr   = err => fail(err);
            // 把会话拒掉的控制器通常直接断连接而不是回包。没有这两个监听，
            // 那就是一个静默的等满超时，报成普通超时，把真正的原因盖住了。
            const onClose = () => fail(new Error('FOCAS connection closed by controller'));
            const onEnd   = () => fail(new Error('FOCAS connection ended by controller'));

            timer = setTimeout(() => {
                fail(new Error('FOCAS recv timeout'));
                // 可能已经消费了半帧，所以流已错位，这个 socket 不能再用。在这里
                // 销毁也避免一次超时的轮询把控制器上的一个会话占住。
                this.destroy();
            }, this.timeout);

            socket.on('data',  onData);
            socket.on('error', onErr);
            socket.on('close', onClose);
            socket.on('end',   onEnd);
        });
    }

    // ── 连接 / 断开 ────────────────────────────────────────────────────────
    // 不做 CLS 握手直接丢掉 socket。可重复调用，对已经死掉的 socket 也安全。
    destroy() {
        const sock = this.socket;
        this.socket = null;
        if (!sock) return;
        sock.setTimeout(0);
        sock.unref();
        sock.destroy();
    }

    connect() {
        return new Promise((resolve, reject) => {
            let settled = false;
            // 每条失败路径都必须把 socket 拆掉。握手被拒后仍处于 ESTABLISHED 的
            // socket 依然占着控制器的一个会话槽，而这些槽在本进程释放之前不会回来 ——
            // 而每个轮询都新开一个会话，那就意味着后面几次轮询也会失败，
            // 原因却与它们本身无关。
            const done = err => {
                if (settled) return;
                settled = true;
                if (err) { this.destroy(); reject(err); }
                else     { resolve(); }
            };

            this.socket = new net.Socket();
            this.socket.setTimeout(this.timeout);
            this.socket.connect(this.port, this.ip, async () => {
                try {
                    await this._send(encap(FTYPE_OPN_REQU, FRAME_DST));
                    const raw = await this._recv();
                    const res = decap(raw);
                    if (res.ftype === FTYPE_OPN_REFUTED) {
                        return done(new Error(
                            'Open refused by controller — every FOCAS session is in use' +
                            ` (ftype 0x0103, bytes=${raw.length}, head=${hexDump(raw)})`
                        ));
                    }
                    if (res.ftype !== FTYPE_OPN_RESP) {
                        const got = res.ftype === undefined
                            ? 'no valid frame'
                            : `0x${res.ftype.toString(16).padStart(4, '0')}`;
                        return done(new Error(
                            `Open handshake failed — expected ftype 0x0102, got ${got}` +
                            ` (bytes=${raw.length}, head=${hexDump(raw)})`
                        ));
                    }
                    await this._getsysinfo();
                    done();
                } catch (e) { done(e); }
            });
            // 故意在连接成功后继续挂着：没有监听器的 'error' 会变成未捕获异常，
            // 而一旦 settled 它就是空操作。
            this.socket.on('error', done);
            this.socket.on('timeout', () => {
                if (settled) return;      // 已建立 —— 超时现在归 _recv 管
                done(new Error('Connection timeout'));
            });
        });
    }

    async disconnect() {
        if (!this.socket) return;
        const sock = this.socket;
        this.socket = null;       // ← 先清引用 —— 新轮询到来时防止重复断开
        try {
            sock.write(encap(FTYPE_CLS_REQU, Buffer.alloc(0)));
            // ← 不 await recv —— 控制器的应答留在内核缓冲区里不读
        } catch (_) {}
        sock.setTimeout(0);       // 取消待处理的超时
        sock.setKeepAlive(false); // 退出时不做 keepalive 探测
        sock.unref();             // 不阻塞进程退出
        sock.destroy();           // 缓冲区里有未读数据时 close(fd) → Linux 发 RST → 没有 TIME_WAIT
    }

    // ── 请求原语 ──────────────────────────────────────────────────────────
    async _reqSingle(c1, c2, c3, v1=0, v2=0, v3=0, v4=0, v5=0, pl=Buffer.alloc(0)) {
        const cmd = Buffer.alloc(6);
        cmd.writeUInt16BE(c1, 0); cmd.writeUInt16BE(c2, 2); cmd.writeUInt16BE(c3, 4);
        const args = Buffer.alloc(20);
        args.writeInt32BE(v1,  0); args.writeInt32BE(v2,  4);
        args.writeInt32BE(v3,  8); args.writeInt32BE(v4, 12); args.writeInt32BE(v5, 16);
        await this._send(encap(FTYPE_VAR_REQU, Buffer.concat([cmd, args, pl])));
        const raw = await this._recv();
        const t   = decap(raw);
        // 把帧类型和头部带进失败结果，让 reqErr 能点名一个控制器用我们不处理的
        // 帧类型发回的回包（超范围请求时的 0x2103），而不是把它叫作畸形。
        if (t.len === 0)                return { len: -1, ftype: t.ftype, raw: t.data };
        if (t.ftype !== FTYPE_VAR_RESP) return { len: -1, ftype: t.ftype, raw: t.data };
        const d = t.data[0];
        if (d.slice(0, 6).equals(cmd) && d[6] === 0 && d[7] === 0 && d[8] === 0 && d[9] === 0 && d[10] === 0 && d[11] === 0) {
            return { len: d.readUInt16BE(12), data: d.slice(14) };
        }
        if (d.slice(0, 6).equals(cmd)) {
            return { len: 0, data: d.slice(6), error: d.readInt16BE(6) };
        }
        return { len: -1 };
    }

    async _reqMulti(list) {
        await this._send(encap(FTYPE_VAR_REQU, list));
        const raw = await this._recv();
        const t   = decap(raw);
        if (t.len === 0 || t.ftype !== FTYPE_VAR_RESP) return { len: -1 };
        if (list.length !== t.data.length) return { len: -1 };
        for (let x = 0; x < t.data.length; x++) {
            if (t.data[x].slice(0, 6).equals(list[x].slice(0, 6))) {
                // 与 _reqSingle 相同的子载荷布局：echo(6) | status(6) | len(2) | data。
                // 这里去掉长度前缀，好让 `data` 在两个请求助手里含义一致 ——
                // 把它当记录数读是不可能的。
                const zeros = t.data[x].slice(6, 12).every(b => b === 0);
                t.data[x] = zeros
                    ? [0, t.data[x].slice(14)]
                    : [t.data[x].readInt16BE(6), t.data[x].slice(14)];
            } else {
                return { len: -1 };
            }
        }
        return t;
    }

    // ── 公开 API ──────────────────────────────────────────────────────────

    async _getsysinfo() {
        const st = await this._reqSingle(1, 1, 0x18);
        if (st.len !== 0x12) throw new Error('getsysinfo: unexpected response length');
        this.sysinfo = {
            addinfo: st.data.readUInt16BE(0),
            maxaxis: st.data.readUInt16BE(2),
            cnctype: st.data.slice(4,  6).toString('ascii'),
            mttype:  st.data.slice(6,  8).toString('ascii'),
            series:  st.data.slice(8,  12).toString('ascii'),
            version: st.data.slice(12, 16).toString('ascii'),
            axes:    st.data.slice(16, 18).toString('ascii'),
        };
    }

    async statinfo() {
        const st = await this._reqSingle(1, 1, 0x19, 0);
        const t  = this.sysinfo.cnctype.trim();
        // 15/15i 系列有它自己的 ODBST：`dummy[2]` 然后是 aut, manual, run, edit,
        // motion, mstb, emergency, write, labelskip, alarm, warning, battery —— C 结构里
        // 26 字节。它与 16/18/21/0i/30i 的块形状不同，所以单独解码，
        // 而不是硬套同一组偏移。
        if (t === '15') {
            // 下面最后一个字段 `battery` 在 +18，所以短于 20 字节的回包会让 statinfo()
            // 抛出 ERR_OUT_OF_RANGE —— 而这个错误不是 All Data 能降级的读取失败，
            // 它是每轮轮询都会崩一次。
            if (st.len < 0x14) return null;
            const d = st.data;
            return {
                aut:       d.readUInt16BE(0),
                manual:    d.readUInt16BE(2),
                run:       d.readUInt16BE(4),
                edit:      d.readUInt16BE(6),
                motion:    d.readUInt16BE(8),
                mstb:      d.readUInt16BE(10),
                emegency:  d.readUInt16BE(12),
                alarm:     d.readUInt16BE(14),
                warning:   d.readUInt16BE(16),
                battery:   d.readUInt16BE(18),
            };
        }
        // 除 15/15i 外每个系列都回这 14 个字节；判断依据是回包长度，不是 cnc_type 字符串。
        // `cnc_type` 取值比这里能列的清单多（cnc_sysinfo 里 `'21'`、`'32'`、`'35'`、
        // `'PM'`、`'PD'`、`'PH'` 都存在），白名单漏掉一个就会静默地完全报不出机床状态。
        if (st.len === 0x0e) {
            // 线上丢掉了 ODBST 开头两个 `hdck`/`tmmode`（C 结构里 18 字节，这里 14），
            // 所以剩下的 7 个 short 从 `aut` 开始 —— 而 C 结构把 aut 放在 +4，不是 +0（
            // `00 01 00 03 00 01 00 00 00 00 00 00 00 00` = MEMory / STaRt / motion）。
            const d = st.data;
            return {
                aut:       d.readUInt16BE(0),
                run:       d.readUInt16BE(2),
                motion:    d.readUInt16BE(4),
                mstb:      d.readUInt16BE(6),
                emegency:  d.readUInt16BE(8),
                alarm:     d.readUInt16BE(10),
                edit:      d.readUInt16BE(12),
            };
        }
        return null;
    }

// cnc_rdprgnum（0x001c）—— 正在运行的程序号（run）与主程序号（main）。
// 本文件里只有这一个调用的 opcode 不是采集来的，而是跟着最初的 pyfanuc 移植
// 一起进来的；已用一个按字节填充的桩请求把发出帧钉下来：
// DLL 自己发出的请求是 `c1=1 c2=1 func=0x001c`，无参数。
//
// 回包是 8 字节，两个号按 int32 读（+0 和 +4）—— 8 位程序号只能这么读。
//
// 但这一点比“线上就是两个 long”要窄：4 位版 DLL（`short data; short mdata`）会把
// 两个 short 分别从线上 +2 和 +6 填进去 —— 也就是 long 位于 +0 和 long 位于 +4 的
// 低半字。两种布局都同样符合这个现象：`data(i32)|mdata(i32)`（本文件选的，也是本文件每个
// 解码器看到的形状：线上把 `short` 放宽成 4 字节 long，并丢掉 C 的 `dummy`），或者
// `dummy(i16)|data(i16)|dummy(i16)|mdata(i16)`。按字节填充的回包分不出这两种，因为两者
// 都吃掉同样的 8 字节。一次真实的回包就能定下来：运行程序号读回来是个正常小数，说明 i32 那版
// 对；读回来是 ~65536 倍的乱数，说明是短整型打包那版。在那之前，按放宽的 long 读是与
// 本文件其余内容一致的解法。
    async readprognum() {
        const st = await this._reqSingle(1, 1, 0x1c);
        if (st.len < 8) return null;
        return {
            run:  st.data.readInt32BE(0),
            main: st.data.readInt32BE(4),
        };
    }

    // cnc_rdprogdir —— 程序目录。线上数据**不是**规格里描述的 PRGDIR ASCII 文本：
    // 它是每个程序一条固定的 72 字节记录，
    //
    //     number(i32) | length(i32) | comment[64]
    //
    // 参数是 (start, count, format)，而不是 C 的 (type, datano_s, datano_e, length)；
    // 按 C 的参数顺序会被回 EW_ATTRIB。
    //
    // 循环有三重边界，因为一个总是回短块或畸形块的控制器否则会死循环：
    // 畸形帧结束它，空页结束它，不推进 `start` 的页也结束它。
    async listprog(start = 1) {
        const ret = {};
        const PAGE = 19;                 // 节点一直用的就是这个值
        for (;;) {
            const st = await this._reqSingle(1, 1, 0x06, start, PAGE, 2);
            // 畸形帧是 `len: -1`。旧的判断是 `st.len < -1`，永远不成立，于是一个畸形
            // 回包会落到记录循环，循环不执行，`start` 停在原处 —— 变成无限请求循环。
            if (st.len < 0) return Object.keys(ret).length ? ret : null;
            if (st.len === 0) return ret;

            const records = Math.floor(st.len / PROGDIR_RECORD_BYTES);
            let advanced = false;
            for (let t = 0; t + PROGDIR_RECORD_BYTES <= st.len; t += PROGDIR_RECORD_BYTES) {
                const number = st.data.readUInt32BE(t);
                let comment  = st.data.slice(t + 8, t + PROGDIR_RECORD_BYTES);
                const nullIdx = comment.indexOf(0);
                if (nullIdx !== -1) comment = comment.slice(0, nullIdx);
                // 用 latin1 而不是 ascii：注释是 CNC 语言设置写出来的任何字符，
                // 而 ascii 解码会把每个非 ASCII 字节变成 '?'。
                ret[number] = { comment: comment.toString('latin1') };
                if (number + 1 > start) { start = number + 1; advanced = true; }
            }
            // 没有把 `start` 往前推的页会重复请求同一块。
            if (!advanced) return ret;
            // 短页就是最后一页。这里必须按记录数判断，而不是字节长度：
            // 19 条记录的一页是 1368 字节，拿字节长度去和 PAGE 比永远不会相等。
            if (records < PAGE) return ret;
        }
    }

    async readparam3(axis, first, last = 0) {
        if (last === 0) last = first;
        // 先试 0x8d（0i/30i），应答为空则回退到 0x0e（16/18/21i）
        let st = await this._reqSingle(1, 1, 0x8d, first, last, axis);
        if (st.len <= 0) {
            st = await this._reqSingle(1, 1, 0x0e, first, last, axis);
        }
        if (st.len <= 0) return null;
        return parseParamBody(st.data, this.sysinfo.maxaxis);
    }

    async readactfeed() {
        const st = await this._reqSingle(1, 1, 0x24);
        return (st.len === 8) ? decode8(st.data) : null;
    }

    async readactspindlespeed() {
        const st = await this._reqSingle(1, 1, 0x25);
        return (st.len === 8) ? decode8(st.data) : null;
    }

    /**
     * cnc_rdalmmsg (0x23) —— CNC 上当前产生的报警消息。
     *
     * `type` 是报警**类别**，不是位掩码，而且枚举在每个 CNC 系列都不一样
     * （FOCAS2 规格：Document/SpecE/Misc/cnc_rdalmmsg.xml）。在所有系列上 -1 都表示
     * “全部类型”，这也是调用方几乎总是想要的。
     *
     * 线上记录是 (16 + textlength) 字节 —— alm_no(i32) type(i32) axis(i32)
     * msg_len(i32) text。C 的 ODBALMMSG 结构只有 44 字节，因为三个 short 属性字段
     * 在线上被放宽为 4 字节，而 `dummy` 被丢掉。
     *
     * **文本字段上限是 32 个字符。** 规格写得很直白，并指出 30i 系列要用
     * cnc_rdalmmsg2；这个调用在 C 签名里根本没有文本长度参数。旧代码传了第四个参数
     * 要 64，并据此算出 80 字节步长 —— 如果控制器忽略该参数而回 32，每条记录都会
     * 错位，而且是在无声无息中错位，因为没有任何地方校验“载荷能被步长整除”。
     * 现在改为校验步长。
     *
     * 遇到真正的 FOCAS 错误（例如 type 超范围的 EW_ATTRIB）就抛异常，而不是返回 []
     * —— 空数组的含义只有“没有报警”，没有别的。
     */
    async readalarmcode(type = -1, withtext = 1, maxmsgs = -1, textlength = ALM_TEXT_MAX) {
        if (maxmsgs <= 0) maxmsgs = (this.sysinfo && this.sysinfo.maxaxis) || 32;
        // 夹紧而不是信任调用方：超过 32 就不是这个函数了。
        const textlen = Math.min(Math.max(1, textlength | 0), ALM_TEXT_MAX);
        const st = await this._reqSingle(1, 1, 0x23, type, maxmsgs, withtext, textlen);
        if (st.len < 0)
            throw new Error(reqErr('cnc_rdalmmsg', st));
        if (st.len === 0) {
            // _reqSingle 对“成功但没有数据”的情况会完全不带 `error` 字段。
            if (st.error !== undefined)
                throw new Error(reqErr('cnc_rdalmmsg', st, `for type=${type}`));
            return [];
        }
        const stride = 4 * 4 + textlen;
        // 载荷不是整数条记录，说明布局不是这个解码器假设的那样。
        // 直接说出来，而不是去切一段看起来合理的垃圾。
        if (st.len % stride !== 0)
            throw new Error(
                `cnc_rdalmmsg: ${st.len} bytes is not a whole number of ` +
                `${stride}-byte alarm records (type=${type}, textlen=${textlen})`
            );
        const ret = [];
        for (let pos = 0; pos + stride <= st.len; pos += stride) {
            const entry = {
                alarmcode: st.data.readInt32BE(pos),
                alarmtype: st.data.readInt32BE(pos + 4),
                axis:      st.data.readInt32BE(pos + 8),
            };
            const txlen = st.data.readInt32BE(pos + 12);
            if (txlen > 0 && withtext > 0) {
                let text = st.data.slice(pos + 16, pos + 16 + textlen);
                const nullIdx = text.indexOf(0);
                if (nullIdx !== -1) text = text.slice(0, nullIdx);
                // 用 latin1 而不是 ascii：规格说这条消息根据 CNC 的语言设置可能是
                // Shift-JIS、GB2312、Code Page 949/1251/1254 或西欧编码，
                // 而 ascii 解码会把其中任何一个都变成 '?'。
                entry.text = text.toString('latin1').trim();
            } else {
                entry.text = '';
            }
            ret.push(entry);
        }
        return ret;
    }

    /**
     * cnc_alarm (0x1a) —— CNC 的报警**状态**字，与 readalarmcode() 返回的报警消息不同。
     * 这是那个便宜的“有没有出事”轮询：一次请求，不带文本。
     *
     * 位的含义是按系列分的，而且就是 cnc_rdalmmsg 的 `type` 索引的那张表
     * （SpecE/Misc/cnc_alarm.xml）—— 例如 15i 系列上 #07 是 PMC 错误 (PC)、#08 是
     * 外部报警消息 (EX)，而 30i 把 EX 放在 #15、PMC 错误放在 #19。这里不给它们贴标签；
     * 那套表归节点层管。
     *
     * 线上块是 4 字节 —— ODBALM 的 `short dummy[2]` 被丢掉，`data` 被放宽为 long，
     * 与 readalarmcode 里 ODBALMMSG 的处理相同。只保留低 16 位，因为 ODBALM.data
     * 是个 short；高位重要时用 readalarmstatus2()。
     */
    async readalarmstatus() {
        return this._readalmstat('cnc_alarm', 0xffff);
    }

    /**
     * cnc_alarm2 —— 同一个状态字，全部 32 位。
     *
     * 15i、30i、0i-D/F 和 PMi-A 系列上要用这个：cnc_alarm 的 16 位结构在这些机器上
     * 装不下高位的报警位（SpecE/Misc/cnc_alarm2.xml），而这正是第二个 API 存在的全部
     * 理由。在线线上它不是第二个函数 —— 库对两者发的是完全相同的 0x1a 请求，
     * 差别只在于调用方要的宽度。
     */
    async readalarmstatus2() {
        return this._readalmstat('cnc_alarm2', 0xffffffff);
    }

    async _readalmstat(fnName, mask) {
        const st = await this._reqSingle(1, 1, FN_ALARM);
        if (st.len < 0) throw new Error(reqErr(fnName, st));
        if (st.len === 0) {
            // 与 readalarmcode 一样：成功但没有数据时，`error` 字段是缺席的。
            if (st.error !== undefined) throw new Error(reqErr(fnName, st));
            return { status: 0, bits: [] };
        }
        // 2 字节的块是 C 的宽度，但线上一般不是这个宽度 ——
        // 仍然接受它，而不是把 short 误当成低半字。
        const word = st.len >= 4
            ? st.data.readUInt32BE(st.len - 4)
            : st.data.readUInt16BE(0);
        const status = (word & mask) >>> 0;
        const bits = [];
        for (let i = 0; i < 32; i++) if (status & (1 << i)) bits.push(i);
        return { status, bits };
    }

    /**
     * pmc_rdalmmsg (0x8010) — the PMC's *own* alarm messages: the ERxx/WNxx rows of
     * the vendor library's fwpmcalm.ini (ROM parity, I/O allocation errors, ladder
     * size errors, …). These are the PMC software/hardware failing, NOT the ladder's
     * external (EX) messages — those arrive as alarms on the CNC and are read with
     * readalarmcode(). The text is served by the library from that ini, so the
     * message bodies live on the PC, not on the machine.
     *
     * `sNumber` is the 1-based alarm to start at and `readNum` how many to ask for.
     * The reply opens with the two in/out parameters the C API hands back, as two
     * longs: read_num (how many records follow) and `exist`. Records are sliced out
     * of whatever is left, so their width never has to be assumed — but the width is
     * also not confirmed, because the capture machine had no PMC alarm to read.
     *
     * Returns { alarms, read_num, exist, more }. Page by calling again with
     * `sNumber + read_num` while `more` is true (FwSymbol.h: PMC_ALARM_STILL).
     */
    async readpmcalarm(sNumber = 1, readNum = 10) {
        const st = await this._reqSingle(PMC_RDALMMSG_C1, PMC_RDALMMSG_C2,
                                        FN_PMC_RDALMMSG, sNumber, readNum);
        // PMC 调用回的是 PMC 状态表，不是 CNC 那张 —— EW_NOPMC (1)、
        // EW_RANGE (3) 和 EW_TYPE (4) 在那里含义不同。
        if (st.len < 0) throw new Error(reqErr('pmc_rdalmmsg', st, '', PMC_ERRORS));
        if (st.len === 0) {
            if (st.error !== undefined) throw new Error(reqErr('pmc_rdalmmsg', st, '', PMC_ERRORS));
            return { alarms: [], read_num: 0, exist: PMC_ALARM_NO, more: false };
        }
        if (st.len < 8)
            throw new Error(`pmc_rdalmmsg: ${st.len}-byte reply, expected at least the ` +
                            '8-byte read_num/exist header');
        const readNumGot = st.data.readInt32BE(0);
        const exist      = st.data.readInt32BE(4);
        const body       = st.data.slice(8);
        const stride     = readNumGot > 0 ? Math.floor(body.length / readNumGot) : 0;

        const alarms = [];
        for (let i = 0; i < readNumGot && stride > 0; i++) {
            let text = body.slice(i * stride, (i + 1) * stride);
            const nullIdx = text.indexOf(0);
            if (nullIdx !== -1) text = text.slice(0, nullIdx);
            // latin1：这条消息来自 fwpmcalm.ini，那个文件不是纯 ASCII 的。
            alarms.push({ message: text.toString('latin1').trim() });
        }
        return { alarms, read_num: readNumGot, exist, more: exist === PMC_ALARM_STILL };
    }

    // ── 轴位置数据 ───────────────────────────────────────────────────────
    // what 位掩码：ABS=1，REL=2，REF=4（机床位置），DIST=16
    async readaxes(what = 1, axis = ALLAXIS) {
        const axvalues = [
            { name:'ABS',  flag:1,  sub:4 },
            { name:'REL',  flag:2,  sub:6 },
            { name:'REF',  flag:4,  sub:1 },
            { name:'SKIP', flag:8,  sub:8 },
            { name:'DIST', flag:16, sub:7 },
        ];
        const cmds = axvalues
            .filter(a => what & a.flag)
            .map(a => {
                const b = Buffer.alloc(26);
                b.writeUInt16BE(1, 0); b.writeUInt16BE(1, 2); b.writeUInt16BE(0x26, 4);
                b.writeInt32BE(a.sub, 6); b.writeInt32BE(axis, 10);
                return b;
            });
        if (cmds.length === 0) return null;
        const st = await this._reqMulti(cmds);
        if (!st || st.len < 0) return null;

        // CNC 按最大轴数分配每个块的大小，实际控制轴之外的那些槽是未定义的 ——
        // 规格只说了“当前控制轴的数据是有效的”。那些槽仍带着小数标志位，
        // 所以解出来会得到看起来合理、但并不是位置的数字（官方库在相同下标返回
        // 相同的整数，并把它留给调用方自己不去看）。用**真实轴数**限制扫描范围，
        // 永远不要用缓冲区长度。
        const recs = axis === ALLAXIS ? await this.readaxiscount(AXNUM_SERVO) : 1;

        const result = {};
        let idx = 0;
        for (const a of axvalues) {
            if (!(what & a.flag)) continue;
            const d = st.data[idx++];
            if (!d || d[0] !== 0) { result[a.name] = null; continue; }
            const body = d[1];
            const vals = [];
            for (let p = 0; p + 8 <= body.length && vals.length < recs; p += 8)
                vals.push(decode8(body.slice(p, p + 8)));
            result[a.name] = vals;
        }
        return result;
    }

    // ── 宏变量 ──────────────────────────────────────────────────────────
    // cnc_rdmacro 的第二个参数是结束变量号，不是个数：厂商库单次读取时发的是
    // `0x15 args=<number> <number>`，而原始线上，`(100, 100)` 回一条记录、
    // `(100, 101)` 回两条。改传个数 —— `(100, 10)` —— 会得到一个畸形帧。
    //
    // 记录就是 decode8() 处理的同样 8 字节形状：mcr_val(i32) | format(i16) |
    // dec_val(i16)。`07 27 0e 00 00 0a 00 05` = dec 5 下的 120000000 = 1200，
    // 而空变量是 `00 00 00 00 00 0a ff ff` = dec -1，decode8() 已经把它报成 null。
    async readmacro(first, last = 0) {
        if (last === 0) last = first;
        const st = await this._reqSingle(1, 1, 0x15, first, last);
        if (st.len <= 0) return null;
        const r = {};
        let n = first;
        for (let pos = 0; pos + 8 <= st.len; pos += 8) {
            r[n++] = decode8(st.data.slice(pos, pos + 8));
        }
        return r;
    }

    // ── 负载表 ──────────────────────────────────────────────────────────
    // 每条 8 字节记录装 value(i32 BE)，然后是 +6 处的小数位(i16 BE)，
    // 所以读数是 value / 10^dec —— 官方库对负载表报 dec=0
    // （单位：0 = %，1 = rpm）。回包总是按最大轴数分配大小、而不是当前轴数，
    // 真实轴之后的尾部是旧的缓冲区内容，所以循环的边界用的是 cnc_rdaxisnum 拿到的
    // 数量 —— 永远不是 maxaxis。
    _loadReadings(data, stride, count) {
        const out = [];
        for (let i = 0; i < count && (i + 1) * stride <= data.length; i++) {
            const value = data.readInt32BE(i * stride);
            const dec   = data.readInt16BE(i * stride + 6);
            out.push(value / Math.pow(10, dec));
        }
        return out;
    }

    async readaxiscount(type) {
        const st = await this._reqSingle(1, 1, FN_AXISNUM, type);
        if (st.len < 2) throw new Error(reqErr('cnc_rdaxisnum', st, `for type=${type}`));
        return st.data.readInt16BE(0);
    }

    // 每个伺服轴一条记录，按量值报告。取值选择器决定单位，控制器会随值报告对应的
    // 小数位 —— LOAD 给 dec 0（百分比），CURRENT 给 dec 2，所以安培值以百分之一的
    // 形式到达。
    async readsvmeter(reading = SVMETER_LOAD) {
        const count = await this.readaxiscount(AXNUM_SERVO);
        const st = await this._reqSingle(1, 1, FN_SVMETER, reading);
        if (st.len <= 0) throw new Error(reqErr('cnc_rdsvmeter', st, `for reading=${reading}`));
        return this._loadReadings(st.data, LOADELM_STRIDE, count).map(Math.abs);
    }

    // `type` 选择的是**哪个量**回来，不是哪条记录：0 回负载表，1 回电机转速，
    // 每个回包从记录 0 开始、每个主轴一条 8 字节记录。（头部说的“每主轴两条记录”
    // 是 C 的 ODBSPLOAD 结构；在线线上是分别问 cnc_rdspmeter 两次。）测得的载荷
    // 见 SPMETER_STRIDE 的注释。
    //
    // 与伺服表一样按量值报告：线上读数是带符号的（`0x56[1]` 回 -12, 33, -10, 0, -24），
    // 而伺服表读正数时，再生的主轴不应该在这里读成负数。
    async readspmeter(type = SPMETER_LOAD) {
        const count = await this.readaxiscount(AXNUM_SPINDLE);
        const st = await this._reqSingle(1, 1, FN_SPMETER, type, ALLAXIS);
        if (st.len <= 0) throw new Error(reqErr('cnc_rdspmeter', st, `for type=${type}`));
        return this._loadReadings(st.data, SPMETER_STRIDE, count).map(Math.abs);
    }

    // ── 刀具偏置（只读） ──────────────────────────────────────────────────
    // 刀具补偿在部分机器上是单独的选件；没有它时这些调用回 EW_NOOPT (6)，
    // 调用方看到的是这个错误，而不是一张全零的表。
    //
    // 只实现了**读**这一侧。写调用（cnc_wrtofs 0x09、cnc_wrtofsr、cnc_wrzofs 0x0c）
    // 故意不实现：写 opcode 一旦错了会改变机器的偏置，而它们一个都没采集过。

    // cnc_rdtofsinfo —— 偏置表的形状。线上是 8 字节的四个 short，
    // **不是**两个 long：`00 00 00 63 00 02 00 00` 读作 ofs_type 0（memory A）和
    // use_no 99，这正是规格枚举允许的值。若按两个 long 读，得到 ofs_type 99 ——
    // 枚举里没有这个值 —— 所以 short 才是对的读法。
    async readtofsinfo() {
        const st = await this._reqSingle(1, 1, FN_RDTOFSINFO);
        if (st.error !== undefined || st.len < 4)
            throw new Error(reqErr('cnc_rdtofsinfo', st));
        const ofsType = st.data.readInt16BE(0);
        const useNo   = st.data.readInt16BE(2);
        return {
            ofs_type: ofsType,
            // 0 = memory A，1 = memory B，2 = memory C，10 = 铣削+车削（30i）。
            memory:   ofsType === 10 ? 'milling+turning' : `memory ${'ABC'[ofsType] ?? '?'}`,
            use_no:   useNo,
        };
    }

    // cnc_rdtofs —— 单个偏置值。第三个参数是 1000 + type，不是长度：
    // 厂商库对 cnc_rdtofs(1, type=2) 发的是 `args=1 1 1002`。
    //
    // 回包是**一条** 8 字节记录 —— value(i32) | dec(i16) | unit(i16) —— 无头部，
    // 不是 ODBTOFS 的 `short datano | short type | long data`（number=1 type=3 →
    // 129.907 mm，刀具长度几何）。
    async readtofs(number, type = 0) {
        const st = await this._reqSingle(1, 1, FN_RDTOFS, number, number,
                                         TOFS_SINGLE_BASE + type);
        if (st.error !== undefined)
            throw new Error(reqErr('cnc_rdtofs', st, `for number=${number} type=${type}`));
        if (st.len < TOFS_RECORD_BYTES)
            throw new Error(reqErr('cnc_rdtofs', st, `for number=${number} type=${type}`));
        return this._tofsRecord(st.data, 0);
    }

    // cnc_rdtofsr —— 一段偏置，同一个 opcode 0x08，用 (s, e, type) 参数形式。
    // 回包是一串纯 8 字节记录，**没有**头部 —— IODBTO 的
    // `datano_s | type | datano_e` 前缀不在线上。从第一条记录里读一个头部出来，
    // 会把第一个偏置变成“datano”，并把后面每个值整体错位，而且数字看着还是合理的，
    // 所以记录数只能从载荷长度取，别的都不算。
    //
    // 注意：范围形式的 `type` 编号**不是**单读形式那一套：range type 0 返回的值
    // 与 single type 3 相同。想要规格枚举的调用方应该按号调 readtofs()。
    async readtofsr(sNumber, eNumber, type = 0) {
        const st = await this._reqSingle(1, 1, FN_RDTOFS, sNumber, eNumber, type);
        if (st.error !== undefined)
            throw new Error(reqErr('cnc_rdtofsr', st,
                `for s=${sNumber} e=${eNumber} type=${type}`));
        if (st.len < TOFS_RECORD_BYTES)
            throw new Error(reqErr('cnc_rdtofsr', st,
                `for s=${sNumber} e=${eNumber} type=${type}`));
        const n = Math.floor(st.len / TOFS_RECORD_BYTES);
        const out = [];
        for (let i = 0; i < n; i++) out.push(this._tofsRecord(st.data, i * TOFS_RECORD_BYTES));
        return out;
    }

    // 一条 8 字节偏置记录：value(i32) | dec(i16) | unit(i16)。测过的每条记录上
    // unit 字都是 10，这不是 LOADELM 的单位枚举 —— 所以它原样传递，不做解释。
    _tofsRecord(data, off) {
        const raw  = data.readInt32BE(off);
        const unit = data.readInt16BE(off + 4);
        const dec  = data.readInt16BE(off + 6);
        return { value: raw / Math.pow(10, dec), raw, dec, unit };
    }

    // 这台机器的 M/T 模式实际具有的偏置类型，用来给载荷贴标签。
    // 枚举是按系列的（cnc_rdtofs.xml）；由控制器的 mt_type 选表。
    tofsTypeName(type) {
        const t = String((this.sysinfo && this.sysinfo.mttype) || '').trim();
        const table = t === 'T' || t === 'TT' || t === 'MT' ? TOFS_TYPES_T : TOFS_TYPES_M;
        return table[type] ?? `type ${type}`;
    }

    // ── 轴 / 主轴名 ───────────────────────────────────────────────────────
    // 4 字节记录，名字在第 0 个字节（"X"、"S"）；其余字节在线上没有用。
    //
    // `data_num` 发的是 0，这正是厂商库对两个调用放在线上的值
    // （`0x89 args=0 0 0 0 0`）。规格说 0 或更小是 EW_LENGTH，但对 0 会回全部名字、
    // 反而拒绝真实个数 —— 5 轴机器上 `0x89[5]` 是 EW_ATTRIB (4) —— 所以 0 才是
    // 能用的形式。个数只用来限制保留多少条记录。
    _names(st, count) {
        if (!st || st.len <= 0) return [];
        const n = Math.min(count, Math.floor(st.data.length / 4));
        const out = [];
        for (let i = 0; i < n; i++)
            out.push(st.data.slice(i * 4, i * 4 + 4).toString('latin1').split('\0')[0].trim());
        return out;
    }

    async readaxisnames(count) {
        return this._names(await this._reqSingle(1, 1, FN_SVNAME, 0), count);
    }

    async readspindlenames(count) {
        return this._names(await this._reqSingle(1, 1, FN_SPNAME, 0), count);
    }

    async readservoload() {
        return this.readsvmeter();
    }

    async readservocurrent() {
        return this.readsvmeter(SVMETER_CURRENT);
    }

    async readspindleload() {
        const values = await this.readspmeter();
        return values.length ? values[0] : null;
    }

    // ── 刀具寿命 ─────────────────────────────────────────────────────────
    // 刀具寿命管理是单独的 CNC 选件。关掉时，下面每个调用都会回 EW_NOOPT (6) ——
    // 而且是“应答”这个错误，而不是返回零 —— 所以这些调用抛异常而不是降级成空表，
    // 这也正是“没有选件”与“没登记刀具”能被区分开的原因。

    // cnc_rdtlinfo —— 管理限值，用来定组读取的尺寸、计算使用百分比。
    // 这个块开头有一个不属于 ODBTLINFO 的 long，所以四个限值从 +4 开始
    // （只有这么摆，30/128/8/60000 这组值才对得上）。
    //
    // 16 字节回包是没带开头 long 的 C ODBTLINFO。接受它，而不是报畸形帧 ——
    // 两种布局只差那一个前缀。
    async readtlinfo() {
        const st = await this._reqSingle(1, 1, FN_RDTLINFO);
        if (st.error !== undefined || st.len < 16)
            throw new Error(reqErr('cnc_rdtlinfo', st));
        const d = st.data;
        const off = st.len >= ODBTLINFO_BYTES ? 4 : 0;
        return {
            max_group:  d.readInt32BE(off),
            max_tool:   d.readInt32BE(off + 4),
            max_minute: d.readInt32BE(off + 8),
            max_cycle:  d.readInt32BE(off + 12),
        };
    }

    // cnc_rdngrp —— 有多少刀具组至少登记了一把刀。数量是第一个 long；在 +4 处读
    // （C 结构 `dummy[2]` 的偏移）会返回最大组号 —— 两者回的是同一个 20 字节块。
    //
    // C 的 ODBTLIFE2 是 `short dummy[2]` + `long data`，即 8 字节、数量在 +4。
    // 回这种形状的控制器在这里会把数量读成 0，所以 8 字节形式改在 +4 处解，
    // 而不是默默地报成“没有组”。
    async readngrp() {
        const st = await this._reqSingle(1, 1, FN_RDNGRP);
        if (st.error !== undefined || st.len < ODBTLIFE2_BYTES)
            throw new Error(reqErr('cnc_rdngrp', st));
        return st.data.readInt32BE(st.len >= ODBTLINFO_BYTES ? 0 : 4);
    }

    // cnc_rdusegrpid —— 当前在用的组、下一个、以及选中的组。
    // 线上就是三个 long：ODBUSEGR 开头的 `datano`/`type` 文档标为 “not used”
    // 且不发送，所以 next/use/slct 从 +0 开始（用 +4/+8/+12 会越过 12 字节载荷的尾巴）。
    //
    // 16 字节回包是带两个开头 short 的 C ODBUSEGR。在 +0 处解会把
    // `datano|type` 报成下一个组，所以用宽度来决定偏移。
    async readusegrpid() {
        const st = await this._reqSingle(1, 1, FN_RDUSEGRPID);
        if (st.error !== undefined || st.len < ODBUSEGR_BYTES)
            throw new Error(reqErr('cnc_rdusegrpid', st));
        const d = st.data;
        const off = st.len >= 16 ? 4 : 0;
        return {
            next: d.readInt32BE(off),
            use:  d.readInt32BE(off + 4),
            slct: d.readInt32BE(off + 8),
        };
    }

    // cnc_rdgrpinfo4 —— 从 grpNo 起升序，每组一条 IODBTGI4 记录。结构是定长的
    // （尾部没有变长数组），所以一次读整块是安全的。numToRead 保持在
    // TOOL_GROUP_PAGE 或以下：控制器会直接拒掉大读取（见那个常量），
    // 所以想要全部组的调用方应该用 grpNo 逐页往下，而不是一次要一个大数。
    async readgrpinfo4(grpNo = 1, numToRead = TOOL_GROUP_PAGE) {
        const st = await this._reqSingle(1, 1, FN_RDGRPINFO4, grpNo, 0, numToRead);
        if (st.error !== undefined || st.len <= 0)
            throw new Error(reqErr('cnc_rdgrpinfo4', st));
        if (st.len % IODBTGI4_BYTES !== 0)
            throw new Error(
                `cnc_rdgrpinfo4: ${st.len} bytes is not a whole number of ` +
                `${IODBTGI4_BYTES}-byte group records`
            );
        const groups = [];
        for (let p = 0; p + IODBTGI4_BYTES <= st.data.length; p += IODBTGI4_BYTES) {
            groups.push({
                // grp_no 在线上是 4 字节 long，不是 C 结构的 short：在那里只读 16 位
                // 会拿到数字的高半字（组 1..255 时是 0）。
                grp_no:      st.data.readInt32BE(p),
                n_tool:      st.data.readInt32BE(p + 4),
                count_value: st.data.readInt32BE(p + 8),
                counter:     st.data.readInt32BE(p + 12),
                count_type:  st.data.readInt32BE(p + 16),
                opt_grpno:   st.data.readInt32BE(p + 20),
                life_rest:   st.data.readInt32BE(p + 24),
            });
        }
        return groups;
    }

    // ── 一级/二级读 ────────────────────────────────────────────────────────
    // 全部只读。没有一个会暂停 CNC 侧的历史采样 —— 依据是本文件顶部那段功能码
    // 附近的审计。

    /**
     * cnc_rdcncid (0x0e8) —— 机器的稳定标识：四个无符号 long。
     *
     * 这是这里唯一一个能在软件升级后存活的标识，所以多机部署应该以它为键。
     * `cnc_sysinfo` 的 series/version 在同型号的每台机器上都一样。
     *
     * 线上是 16 字节，而且**确实**与 C 结构一致 —— 在本项目里这不常见。
     */
    async readcncid() {
        const st = await this._reqSingle(1, 1, FN_RDCNCID);
        if (st.error !== undefined) throw new Error(reqErr('cnc_rdcncid', st));
        if (st.len < 16)
            throw new Error(`cnc_rdcncid: ${st.len}-byte reply, expected 16`);
        const id = [0, 1, 2, 3].map(i => st.data.readUInt32BE(i * 4));
        return {
            // 十六进制是工单里引用的形式；十进制是 SDK 返回的形式。
            hex:     id.map(v => v.toString(16).padStart(8, '0')).join('-'),
            values:  id,
        };
    }

    /**
     * cnc_rdzofsinfo (0x0d) —— 表里有多少个工件零点偏移。
     *
     * 线上回 4 字节（一个 long），不是 `sizeof(short)`：和 cnc_rdtofsinfo 一样的放宽。
     */
    async readzofsinfo() {
        const st = await this._reqSingle(1, 1, FN_RDZOFSINFO);
        if (st.error !== undefined || st.len < 4)
            throw new Error(reqErr('cnc_rdzofsinfo', st));
        return { use_no: st.data.readInt32BE(0) };
    }

    /**
     * cnc_rdzofs (0x0b) —— 单个工件零点偏移值。
     *
     * 线上参数是 (number, number, axis)：第二个位置**重复**偏置号，与
     * cnc_rdparam3 用的形状相同。按 C 的顺序发 (number, axis, length) 会被回
     * EW_ATTRIB，这就是为什么在采集揭示这个重复之前，它看起来无法实现。
     *
     * 回包是一条 8 字节的 value(i32) | unit(i16) | dec(i16) 记录，无头部，
     * 不是 IODBZOFS 的 C 结构。
     */
    async readzofs(number, axis) {
        const st = await this._reqSingle(1, 1, FN_RDZOFS, number, number, axis);
        if (st.error !== undefined)
            throw new Error(reqErr('cnc_rdzofs', st, `for number=${number} axis=${axis}`));
        const rec = decodeZofsRecord(st.data || Buffer.alloc(0));
        if (!rec)
            throw new Error(reqErr('cnc_rdzofs', st, `for number=${number} axis=${axis}`));
        return { number, axis, ...rec };
    }

    /**
     * cnc_rdzofs (0x0b)，用 ALL_AXES —— 一次往返拿到一个偏移的全部轴。
     *
     * axis=-1 回 256 字节 = 32 × 8 字节记录，前 `axes` 条与逐轴读法逐字节一致，
     * 超出控制轴数之后的尾部是零填充，所以有多少条记录是真的，由调用方的轴数
     * （不是载荷长度）决定。
     *
     * 它存在的原因是：大表上逐轴形式要每轴一次往返，而这种形式每个偏移只需
     * 一次（实际差距在几十倍）。
     *
     * 每个轴返回一个条目（下标 0 = 轴 1）；控制器拒绝 ALL_AXES 时返回 null，
     * 让调用方回退到逐轴路径。
     */
    async readzofsall(number) {
        const st = await this._reqSingle(1, 1, FN_RDZOFS, number, number, ALLAXIS);
        // 这里的 EW_ATTRIB 意味着这个系列在这个调用上不接受 ALL_AXIS ——
        // 是控制器的一种属性，不是失败。调用方回退。
        if (st.error !== undefined || st.len < ZOFS_RECORD_BYTES) return null;
        const out = [];
        for (let off = 0; off + ZOFS_RECORD_BYTES <= st.data.length; off += ZOFS_RECORD_BYTES)
            out.push(decodeZofsRecord(st.data.slice(off, off + ZOFS_RECORD_BYTES)));
        return out;
    }

    /**
     * cnc_rdseqnum (0x1d) —— 正在执行的那段的顺序号。
     *
     * 没有 N 号的程序会让它停在最后一个见到的值，所以它只是个进度提示，不是精确
     * 位置。线上是一个 long；ODBSEQ 的 `dummy[2]` 被丢掉。
     */
    async readseqnum() {
        const st = await this._reqSingle(1, 1, FN_RDSEQNUM);
        if (st.error !== undefined || st.len < 4)
            throw new Error(reqErr('cnc_rdseqnum', st));
        return st.data.readInt32BE(0);
    }

    /**
     * cnc_rdcommand (0x97) —— 模态或指令的 F/S/T/B。
     *
     * `type` -1 读全部模态数据，-2 读全部指令数据；0..29 和 100..129 各读一项。
     * `block` 0/1/2 是 上一段/当前段/下一段。
     *
     * 每条记录带 `present`，取自 flag 的 0x0800 位：它在每个有内容的记录上置位、
     * 在空的 M2..M5 槽上清零。这就是区分“没有指令”和“指令值为零”的依据 ——
     * 载荷契约要求的区分，也是这里返回记录数组而不是扁平映射的原因。
     *
     * 15、16i/18i/21i、0i-A/B/C 或 Power Mate i 系列上不可用；那些要用 cnc_modal，
     * 它是另一个结构、另一套类型枚举。
     */
    async readcommand(type = -1, block = 1) {
        const st = await this._reqSingle(1, 1, FN_RDCOMMAND, type, block);
        if (st.error !== undefined) throw new Error(reqErr('cnc_rdcommand', st, `for type=${type}`));
        if (st.len <= 0) return [];
        if (st.len % ODBCMD_BYTES !== 0)
            throw new Error(
                `cnc_rdcommand: ${st.len} bytes is not a whole number of ` +
                `${ODBCMD_BYTES}-byte ODBCMD records (type=${type})`
            );
        return decodeCommand(st.data);
    }

    /**
     * cnc_rdproginfo (0x07) —— 程序内存：已登记/可用程序数，以及已用/未用内存。
     *
     * 请求在线上**不带任何参数** —— 类型和长度都在库这一侧。回包 16 字节：
     * 4 字节前缀，然后是 reg_prg(i16) | unreg_prg(i16) | used_mem(i32) | unused_mem(i32)。
     */
    async readproginfo() {
        const st = await this._reqSingle(1, 1, FN_RDPROGINFO);
        if (st.error !== undefined) throw new Error(reqErr('cnc_rdproginfo', st));
        const info = decodeProgramInfo(st.data || Buffer.alloc(0));
        if (!info) throw new Error(`cnc_rdproginfo: ${st.len}-byte reply, expected ${ODBNC_BYTES}`);
        return info;
    }

    /**
     * cnc_rdpm_item (0xbe) —— CNC 的维护项目（1..10）。
     *
     * 每条记录是 name[64] | type | total | remain | stat = 80 字节。C 结构声明的是
     * name[62]；线上把它填到 64，这就是步长是 80 的原因。
     *
     * `total`/`remain` 的单位由 `type` 选择（0 无效，1 总计，2 上电，…），而接口
     * 不返回那个单位，所以保留原始数字。
     */
    async readpm_item(start = 1, num = 10) {
        const st = await this._reqSingle(1, 1, FN_RDPM_ITEM, start, num);
        if (st.error !== undefined) throw new Error(reqErr('cnc_rdpm_item', st));
        if (st.len <= 0) return [];
        if (st.len % IODBPMAINTE_BYTES !== 0)
            throw new Error(
                `cnc_rdpm_item: ${st.len} bytes is not a whole number of ` +
                `${IODBPMAINTE_BYTES}-byte IODBPMAINTE records`
            );
        return decodeMaintenanceItems(st.data);
    }

    /**
     * cnc_rdblkcount (0x35) —— 段计数器。
     *
     * 需要程序重启选件；没有它时控制器回 EW_NOOPT (6)，那是“没装”，不是故障。
     */
    async readblkcount() {
        const st = await this._reqSingle(1, 1, FN_RDBLKCOUNT);
        if (st.error !== undefined || st.len < 4)
            throw new Error(reqErr('cnc_rdblkcount', st));
        return st.data.readInt32BE(0);
    }

    /**
     * cnc_gettimer (0x45) —— CNC 日历。
     *
     * 日期和时间是两个调用，各自只填 12 字节回包里属于自己的那一半；另一半保留
     * 缓冲区里原有的内容。所以这里 `type=0` 读日期、`type=1` 读时间，各自取自
     * 问它的那个调用。把同一个 type 读两遍没用 —— 没问的那一半永远不会被填。
     *
     * CNC 时钟不带时区。不要把它标成 UTC 或本地。
     */
    async gettimer() {
        const d = await this._reqSingle(1, 1, FN_GETTIMER, 0);
        if (d.error !== undefined) throw new Error(reqErr('cnc_gettimer', d, 'for type=0 (date)'));
        const t = await this._reqSingle(1, 1, FN_GETTIMER, 1);
        if (t.error !== undefined) throw new Error(reqErr('cnc_gettimer', t, 'for type=1 (time)'));

        const date = decodeTimerDate(d.data || Buffer.alloc(0));
        const time = decodeTimerTime(t.data || Buffer.alloc(0));
        if (!date || !time)
            throw new Error(`cnc_gettimer: ${d.len}/${t.len}-byte reply, expected ${IODBTIMER_BYTES}`);
        return { ...date, ...time };
    }

    /**
     * cnc_statinfo2 (0xe2 + 0xe1) —— 扩展运行状态。
     *
     * 一个**复合**调用：库把三个子请求放在一帧里。**sub1 从 `aut` 开始**，
     * 不是从 `hdck` —— 它的前七个 short 与 cnc_statinfo 的七个逐字节一致，顺序就是
     * 这样钉下来的。sub2 提供 `hdck`/`tmmode`，也就是 ODBST2 声明在最前面的两个
     * 字段。0x98 不属于这个结构，也不请求。
     *
     * 只有 0i-D/F 和 30i-A/B 支持；在 15/16/18/21/0i-A/B/C 上是 EW_FUNC。
     */
    async statinfo2() {
        const a = await this._reqSingle(1, 1, FN_STATINFO2_A);
        if (a.error !== undefined) throw new Error(reqErr('cnc_statinfo2', a, 'sub 0xe2'));
        const b = await this._reqSingle(1, 1, FN_STATINFO2_B);
        if (b.error !== undefined) throw new Error(reqErr('cnc_statinfo2', b, 'sub 0xe1'));
        if (a.len < 22 || b.len < 4)
            throw new Error(`cnc_statinfo2: ${a.len}+${b.len} bytes, expected 22+4`);

        // sub1：aut run motion mstb emergency alarm edit warning o3dchk ext_opt restart
        const w = [];
        for (let o = 0; o + 2 <= 22; o += 2) w.push(a.data.readInt16BE(o));
        const [aut, run, motion, mstb, emergency, alarm, edit,
               warning, o3dchk, ext_opt, restart] = w;
        // sub2：hdck tmmode —— ODBST2 声明在最前面的两个。
        const hdck   = b.data.readInt16BE(0);
        const tmmode = b.data.readInt16BE(2);

        return { hdck, tmmode, aut, run, motion, mstb, emergency,
                 alarm, edit, warning, o3dchk, ext_opt, restart };
    }

    /**
     * pmc_rdpmcrng (0x8001) —— PMC 数据窗口。
     *
     * 命令对是 2/1，和 pmc_rdalmmsg 一样：第二个字是路径/单元选择器，所以 1/2 会
     * 回 EW_PATH (11) —— 给一个没有路径参数的函数报路径错误。线上参数是
     * (s_number, e_number, adr_type, data_type, 0)，`length` 从不上线；由库自己算。
     *
     * `s`/`e` 在任何宽度下都是**字节**地址，元素数是 (e - s + 1) / width。这里总是
     * 按字节宽度读，并在 decodePmcBytes 里拼出更宽的值，因为字节这层在每个 2 字节
     * 字内部是小端，混用宽度就意味着要维护三套字节序规则而不是一套。
     *
     * `area` 是 PMC_AREAS 的一个键（G F Y X A R T K C D）。`dataType` 是
     * PMC_BYTE / PMC_WORD / PMC_LONG。
     */
    async readpmc(area, s, e, dataType = PMC_BYTE) {
        const adr = PMC_AREAS[area];
        if (adr === undefined)
            throw new Error(`pmc_rdpmcrng: unknown area ${JSON.stringify(area)}`);
        const width = PMC_WIDTH[dataType];
        if (width === undefined)
            throw new Error(`pmc_rdpmcrng: unknown data type ${dataType}`);
        if (!Number.isInteger(s) || !Number.isInteger(e) || s < 0 || e < s)
            throw new Error(`pmc_rdpmcrng: bad range ${s}..${e}`);
        if ((e - s + 1) % width !== 0)
            throw new Error(
                `pmc_rdpmcrng: ${e - s + 1} bytes is not a whole number of ` +
                `${width}-byte ${dataType === PMC_BYTE ? 'byte' : dataType === PMC_WORD ? 'word' : 'long'} values`
            );

        const st = await this._reqSingle(PMC_RDPMCRNG_C1, PMC_RDPMCRNG_C2,
                                         FN_PMC_RDPMCRNG, s, e, adr, PMC_BYTE, 0);
        // PMC 调用回的是 PMC 状态表，不是 CNC 那张。
        if (st.error !== undefined) throw new Error(reqErr('pmc_rdpmcrng', st, '', PMC_ERRORS));
        if (st.len <= 0) return [];
        if (st.len !== e - s + 1)
            throw new Error(
                `pmc_rdpmcrng: ${st.len} bytes for ${e - s + 1} addresses ` +
                `(${area}${s}..${area}${e})`
            );
        return decodePmcBytes(st.data, dataType);
    }

    // ── 软件 / PMC 标题 / 刀具组数据 ─────────────────────────────────────────
    // 三个只读调用。下面的线上布局是从回包上读出来的，不是从 C 结构猜的，
    // 并用一个按字节填充应答的桩交叉核对过。

    /**
     * cnc_rdsyssoft3 (0x01b8) —— 每个系统软件 id 的系列/版本。
     *
     * 回包是 `read_num(i16) | all_num(i16)`，然后 read_num 条记录，每条
     * `soft_id(i16) | soft_series[5] | soft_edition[5]` = 12 字节，这个**确实**与
     * C 结构一致（20 条时回 read=20 all=20，4+20*12 = 244 字节）。
     *
     * 分页遵循规格 —— 从 s_id = 0 开始，然后从 last + 1 继续 —— 因为选件软件多的
     * 控制器会回满一页。`all_num` 是控制器宣称的数量；循环在一页回短时也会停。
     */
    async readsyssoft3() {
        const out = [];
        let sId = 0;
        for (let page = 0; page < SSYSSOFT_MAX_PAGES; page++) {
            // 请求参数是 (s_id, read_num, 0, 0, 0) —— read_num 在**第二个**位置，
            // 不是第四个。采集到的请求是 `args=0 40 0 0 0`；把它放到第四个位置会
            // 回 EW_LENGTH (2)，看起来像长度不对，而不是参数放错了。
            const st = await this._reqSingle(1, 1, FN_RDSSYSSOFT3, sId, SSYSSOFT_PAGE, 0, 0, 0);
            if (st.error !== undefined) throw new Error(reqErr('cnc_rdsyssoft3', st));
            if (st.len < 4) throw new Error(`cnc_rdsyssoft3: ${st.len}-byte reply, expected >= 4`);

            const readNum = st.data.readUInt16BE(0);
            const allNum  = st.data.readUInt16BE(2);
            if (readNum === 0) break;

            const body = st.len - 4;
            if (body % SSYSSOFT_RECORD_BYTES !== 0 || body / SSYSSOFT_RECORD_BYTES < readNum)
                throw new Error(
                    `cnc_rdsyssoft3: ${body} bytes is not ${readNum} ` +
                    `${SSYSSOFT_RECORD_BYTES}-byte records`
                );

            let last = sId;
            for (let i = 0; i < readNum; i++) {
                const p = 4 + i * SSYSSOFT_RECORD_BYTES;
                last = st.data.readUInt16BE(p);
                out.push({
                    id:      last,
                    series:  cstr(st.data, p + 2, 5),
                    edition: cstr(st.data, p + 7, 5),
                });
            }
            // 短页就是最后一页；达到控制器宣称的总数也是。
            if (readNum < SSYSSOFT_PAGE) break;
            // `allNum` 是控制器**拥有**的软件条目数量，不是最大的 soft_id，
            // 所以只有拿它和 out.length 比才是对的。（像 20 个条目里出现 0x0a18
            // 这样的高 id 是正常现象。）
            if (allNum > 0 && out.length >= allNum) break;
            // 不要越过规格定义的最高 id：一个回的满页全是高于它的 id 的控制器，
            // 否则会让循环一直跑到页数上限，而每次多余往返都是这次 30 分钟一次的
            // 读取所不需要的请求。
            if (last >= SSYSSOFT_MAX_ID) break;
            if (last + 1 <= sId) break;      // 控制器忽略了 s_id —— 不要死循环
            sId = last + 1;
        }
        return out;
    }

    /**
     * pmc_rdpmctitle (0x800b) —— PMC 标题：机床厂名、型号，以及 NC/PMC 类型串。
     *
     * **线上数据不是 ODBPMCTITLE。** C 结构是 380 字节、厂名 48 字节；
     * 这台控制器回 **256 字节**，宽度如下：
     *
     *     mtb[32] machine[32] type[32] prgno[4] prgvers[2]
     *     prgdraw[32] date[16] design[32] written[32] remarks[32]
     *
     * 通过解码一个按字节填充的桩回包确认：DLL 把线上偏移 0 映射到结构字节 0，
     * 步长是 32，每个字段结构的 32..47 字节留零。按头文件里的
     * 48/48/48/8/4/48/32/48/48/48 宽度解码，能读出厂名、型号和程序号，但
     * `prgvers` 之后所有字段都错两个字段 —— 日期会从设计者名字里读出来。
     *
     * 256 是这个函数报告的长度；回包更长的控制器仍然会读，只是每个字段都在
     * 这些偏移上取。
     */
    async readpmctitle() {
        const st = await this._reqSingle(PMC_RDPMCTITLE_C1, PMC_RDPMCTITLE_C2,
                                         FN_PMC_RDPMCTITLE);
        if (st.error !== undefined) throw new Error(reqErr('pmc_rdpmctitle', st, '', PMC_ERRORS));
        if (st.len < PMCTITLE_MIN_BYTES)
            throw new Error(`pmc_rdpmctitle: ${st.len}-byte reply, expected >= ${PMCTITLE_MIN_BYTES}`);

        const t = {};
        for (const [name, off, len] of PMCTITLE_FIELDS)
            t[name] = cstr(st.data, off, len);
        return t;
    }

    /**
     * cnc_rd2tlifedata (0x004d) —— 刀具寿命组里当前那把刀。
     *
     * `tld2.h_code` 是刀具**长度**补偿号：机器实际调用那把刀时用的号，
     * Z 几何偏置必须从这个号上读。`tool_num` 只是刀座/刀具号，不是同一个值 ——
     * H 为什么优先，见 makeToolGroup 的调用方。
     *
     * grp_no=1 回 `datano=1 type=1 tool_num=1 h_code=0 d_code=0 tool_info=1`。
     * 控制器拒绝的 grp_no 会回 EW_NUMBER，调用方把它转成“没有数据”而不是故障 ——
     * 大多数组在这里都报不出东西。
     */
    async read2tlifedata(grpNo, useNo = 0) {
        const st = await this._reqSingle(1, 1, FN_RD2TLIFEDATA, grpNo, useNo, 0, 0, 0);
        if (st.error !== undefined) throw new Error(reqErr('cnc_rd2tlifedata', st));
        if (st.len < IODBTD_BYTES)
            throw new Error(`cnc_rd2tlifedata: ${st.len}-byte reply, expected ${IODBTD_BYTES}`);
        // 线上是**六个** 4 字节字 —— datano 和 type 被放宽成 long，不是 C 结构的
        // 两个 short（组 1 回
        // `00 00 00 01 | 00 00 00 01 | 00 00 00 01 | 0 0 0 0 | 0 0 0 0 | 00 00 00 01`
        // = grp 1, use 1, tool 1, h 0, d 0, info 1）。把前两个按 short 读会得到
        // grp_no=0 use_no=1 —— 一个看着合理但错了一对的组合。
        //
        // 记录从 4 字节前缀之后开始，所以取的是尾部。
        const d = st.data, p = st.len - IODBTD_BYTES;
        return {
            grp_no:    d.readInt32BE(p),
            use_no:    d.readInt32BE(p + 4),
            tool_num:  d.readInt32BE(p + 8),
            h_code:    d.readInt32BE(p + 12),
            d_code:    d.readInt32BE(p + 16),
            tool_info: d.readInt32BE(p + 20),
        };
    }
}

// pmc_rdpmctitle 的线上布局 —— 见 readpmctitle()。字段宽度来自按字节填充的
// 回包，**不是**来自 Fwlib64.h。
const PMCTITLE_FIELDS = [
    ['mtb',     0, 32],
    ['machine', 32, 32],
    ['type',    64, 32],
    ['prgno',   96, 4],
    ['prgvers', 100, 2],
    ['prgdraw', 102, 32],
    ['date',    134, 16],
    ['design',  150, 32],
    ['written', 182, 32],
    ['remarks', 214, 32],
];
const PMCTITLE_MIN_BYTES = 246;   // 到 remarks 字段的起点 + 32
const SSYSSOFT_RECORD_BYTES = 12;
// 规格定义的最高 soft_id（FS30i/31i/32i-A、0i-D）：列出的最后一个块是 0x0a18。
// 越过它的回包就不是软件条目了；分页循环在那里停下，而不是一直走到页数上限。
const SSYSSOFT_MAX_ID = 0x0a18;
const IODBTD_BYTES = 24;   // 六个放宽的 long，不是 C 结构的 20 字节

module.exports = {
    Focas, ALLAXIS, TOOL_GROUP_PAGE, ALM_TEXT_MAX, PMC_ERRORS, FOCAS_ERRORS,
    PMC_AREAS, PMC_BYTE, PMC_WORD, PMC_LONG,
};
