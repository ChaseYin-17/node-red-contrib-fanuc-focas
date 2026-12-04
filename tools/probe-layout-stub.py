#!/usr/bin/env python3
"""
tools/probe-layout-stub.py — pin a response layout with a byte-pattern stub.

WHY
    One real sample cannot prove a decode. A shifted layout still produces plausible
    values: pmc_rdpmctitle decoded with the C header's 48-byte fields looked right for
    the builder and model and was two fields off from `prgvers` onward, so the date read
    out of the designer's name. Nothing about the numbers said which field width was wrong.

METHOD
    A stub "controller" answers each function with a payload whose byte i is (i & 0xff).
    The REAL DLL decodes it, and the struct it fills is dumped byte by byte: every struct
    byte then names the wire offset it came from, so each field's width and offset is read
    off directly, and padding shows up as zeros. Offsets are unique mod 256, so the mapping
    is exact for payloads shorter than 256 bytes.

    --target picks which function to probe. cnc_rdspmeter and cnc_rdsvmeter are included
    because their record stride (8 bytes) is the kind of thing this method settles and a
    real sample does not.

READ-ONLY
    The stub never contacts a controller. With --target on a live machine use
    tools/probe-context-opcodes.py instead; this script has no upstream.

Usage:
    python tools/probe-layout-stub.py --target pmctitle
    python tools/probe-layout-stub.py --target spmeter
    python tools/probe-layout-stub.py --target syssoft3
    python tools/probe-layout-stub.py --target rd2tlifedata
    python tools/probe-layout-stub.py --target rdprgnum

Result (2026-11-16, replayed against the DLL shipped in docs/):
    pmc_rdpmctitle   wire is 256 bytes, widths 32/32/32/4/2/32/16/32/32/32
                     (NOT the C struct's 48/48/48/8/4/48/32/48/48/48 = 380)
    cnc_rdsyssoft3   4-byte header + 12-byte records (matches the C struct)
    cnc_rd2tlifedata six widened longs = 24 bytes (NOT the C struct's 20)

Result (2026-12-03, --target rdprgnum):
    cnc_rdprgnum     request is `c1=1 c2=1 func=0x001c`, no arguments.
                     The DLL fills its ODBPRO shorts from wire +2 and +6, i.e. the
                     low halves of a long at +0 and a long at +4. Two layouts
                     consume those 8 bytes equally well (widened longs, or
                     dummy/data/dummy/mdata shorts), so this target pins the choice
                     in focas.js rather than the wire. See readprognum().
"""

import argparse
import ctypes
import glob
import os
import socket
import struct
import threading
import time

LISTEN = 9205

# The open handshake reply body, replayed from the 31i capture — see
# tools/probe-dll-opcode.py, which explains why this cannot be synthesised.
STUB_OPEN_BODY = bytes.fromhex(
    '00080005000200200008000a00030003'
    '00030003000100010001000000010000'
    '0000000000000000204d000100000003'
    '0003000100010001') + bytes(360 - 56)
STUB_SYSINFO = struct.pack('>HH', 0, 32) + b'31' + b' M' + b'G11Z' + b'13.0' + b'03'

# What each target function is asked to answer with. The length matters: it must be long
# enough to hold every field the DLL will write, or the tail reads as zero.
TARGETS = {
    'pmctitle':     (0x800b, 256),
    'syssoft3':     (0x01b8, 4 + 20 * 12),
    'rd2tlifedata': (0x004d, 24),
    'spmeter':      (0x0040, 64),
    'svmeter':      (0x0056, 256),
    # cnc_rdprgnum：focas.js 里唯一一个 opcode 背后没有任何采集记录的调用。
    # 64 字节足够容纳任何 ODBPRO 变体；字段落在哪由 dump 直接看。
    'rdprgnum':     (0x001c, 64),
    # cnc_rdtofsinfo：C 的 ODBTLINF 只有两个 short（4 字节），线上却回 8 字节，
    # 多出的两个 short 在哪一段就是这个 target 要钉的（见 PROJECT_NOTE.md）。
    'rdtofsinfo':   (0x000a, 8),
}


def pattern(n):
    return bytes(i & 0xff for i in range(n))


def frame(ftype, body):
    return b'\xa0\xa0\xa0\xa0' + struct.pack('>HHH', 3, ftype, len(body)) + body


def sub(cmd, data=b''):
    return cmd + b'\x00' * 6 + struct.pack('>H', len(data)) + data


def make_answer(target_fn, target_len):
    def answer(body):
        if len(body) < 2:
            return None
        count = struct.unpack('>H', body[0:2])[0]
        subs, off = [], 2
        for _ in range(count):
            le = struct.unpack('>H', body[off:off + 2])[0]
            subs.append(body[off + 2:off + le])
            off += le
        out = []
        for s in subs:
            fn = struct.unpack('>H', s[4:6])[0] if len(s) >= 6 else -1
            # rdprgnum 这个 target 真正要看的就是请求帧：它给出 opcode 和 c1/c2 组合，
            # 而这正是本探针要钉下来的东西。其他 target 都是解回包，所以只给这一个
            # 没有回包可读的 target 回显。
            if target_fn == 0x001c and len(s) >= 6:
                print('  request: c1=%d c2=%d func=0x%04x args=%s' % (
                    struct.unpack('>H', s[0:2])[0], struct.unpack('>H', s[2:4])[0],
                    fn,
                    ' '.join('%d' % v for v in (
                        struct.unpack('>i', s[6:10])[0], struct.unpack('>i', s[10:14])[0],
                        struct.unpack('>i', s[14:18])[0], struct.unpack('>i', s[18:22])[0],
                        struct.unpack('>i', s[22:26])[0])) if len(s) >= 26 else '-'))
            if   fn == 0x18:     data = STUB_SYSINFO
            elif fn == 0xa4:     data = struct.pack('>H', 2)        # say 2 spindles/axes
            elif fn == 0x8a:     data = b'S1\x00\x00S2\x00\x00'
            elif fn == target_fn: data = pattern(target_len)
            else:                data = b''
            out.append(sub(s[:6], data))
        return frame(0x2102, struct.pack('>H', len(out)) + b''.join(
            struct.pack('>H', len(o) + 2) + o for o in out))
    return answer


def serve(client, answer):
    buf = b''
    while True:
        try:
            data = client.recv(65536)
        except OSError:
            break
        if not data:
            break
        buf += data
        while len(buf) >= 10:
            ln = struct.unpack('>H', buf[8:10])[0]
            if len(buf) < 10 + ln:
                break
            f, buf = buf[:10 + ln], buf[10 + ln:]
            ft = struct.unpack('>H', f[6:8])[0]
            if   ft == 0x0101: r = frame(0x0102, STUB_OPEN_BODY)
            elif ft == 0x0201: r = frame(0x0202, b'')
            elif ft == 0x2101: r = answer(f[10:])
            else:              r = None
            if r:
                try:
                    client.sendall(r)
                except OSError:
                    return
    client.close()


def start(answer):
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(('127.0.0.1', LISTEN))
    srv.listen(4)

    def loop():
        while True:
            try:
                c, _ = srv.accept()
            except OSError:
                return
            threading.Thread(target=serve, args=(c, answer), daemon=True).start()

    threading.Thread(target=loop, daemon=True).start()
    return srv


def load_dll():
    here = os.path.dirname(os.path.abspath(__file__))
    dll_dir = os.environ.get('FOCAS_DLL_DIR') or os.path.join(
        here, '..', 'docs', 'FANUC_Focas_API', 'Fwlib64')
    dll_dir = os.path.abspath(dll_dir)
    if not os.path.isfile(os.path.join(dll_dir, 'Fwlib64.dll')):
        raise SystemExit('Fwlib64.dll not found under %s — set FOCAS_DLL_DIR.' % dll_dir)
    os.add_dll_directory(dll_dir)
    for p in sorted(glob.glob(os.path.join(dll_dir, 'fwlib*64.dll'))):
        try:
            ctypes.WinDLL(p)
        except OSError:
            pass
    os.chdir(dll_dir)
    return ctypes.WinDLL(os.path.join(dll_dir, 'Fwlib64.dll'))


def dump(label, buf, size):
    raw = ctypes.string_at(ctypes.addressof(buf), size)
    print('\n  %s raw struct (%d bytes):' % (label, size))
    for i in range(0, len(raw), 16):
        chunk = raw[i:i + 16]
        print('    %04x  %s' % (i, ' '.join('%02x' % c for c in chunk)))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--target', default='pmctitle', choices=sorted(TARGETS))
    args = ap.parse_args()
    target_fn, target_len = TARGETS[args.target]

    answer = make_answer(target_fn, target_len)
    fw = load_dll()

    fw.cnc_allclibhndl3.restype = ctypes.c_short
    fw.cnc_allclibhndl3.argtypes = [ctypes.c_char_p, ctypes.c_ushort, ctypes.c_short,
                                    ctypes.POINTER(ctypes.c_ushort)]
    fw.cnc_freelibhndl.restype = ctypes.c_short
    fw.cnc_freelibhndl.argtypes = [ctypes.c_ushort]

    srv = start(answer)
    h = ctypes.c_ushort(0)
    print('open ->', fw.cnc_allclibhndl3(b'127.0.0.1', LISTEN, 20, ctypes.byref(h)))
    if h.value == 0:
        raise SystemExit('stub handshake refused')

    if args.target == 'pmctitle':
        class TITLE(ctypes.Structure):
            _pack_ = 4
            _fields_ = [('mtb', ctypes.c_char * 48), ('machine', ctypes.c_char * 48),
                        ('type', ctypes.c_char * 48), ('prgno', ctypes.c_char * 8),
                        ('prgvers', ctypes.c_char * 4), ('prgdraw', ctypes.c_char * 48),
                        ('date', ctypes.c_char * 32), ('design', ctypes.c_char * 48),
                        ('written', ctypes.c_char * 48), ('remarks', ctypes.c_char * 48)]
        fw.pmc_rdpmctitle.restype = ctypes.c_short
        fw.pmc_rdpmctitle.argtypes = [ctypes.c_ushort, ctypes.c_void_p]
        buf = ctypes.create_string_buffer(512)
        print('\npmc_rdpmctitle ->', fw.pmc_rdpmctitle(h, buf))
        dump('pmc_rdpmctitle', buf, 280)

    elif args.target == 'syssoft3':
        fw.cnc_rdsyssoft3.restype = ctypes.c_short
        fw.cnc_rdsyssoft3.argtypes = [ctypes.c_ushort, ctypes.c_short,
                                      ctypes.POINTER(ctypes.c_short),
                                      ctypes.POINTER(ctypes.c_short), ctypes.c_void_p]
        buf = ctypes.create_string_buffer(512)
        rn, an = ctypes.c_short(20), ctypes.c_short(0)
        print('\ncnc_rdsyssoft3 ->', fw.cnc_rdsyssoft3(h, 0, ctypes.byref(rn), ctypes.byref(an), buf))
        print('  read=%d all=%d' % (rn.value, an.value))
        dump('cnc_rdsyssoft3', buf, 80)

    elif args.target == 'rd2tlifedata':
        fw.cnc_rd2tlifedata.restype = ctypes.c_short
        fw.cnc_rd2tlifedata.argtypes = [ctypes.c_ushort, ctypes.c_short, ctypes.c_short,
                                        ctypes.c_void_p]
        buf = ctypes.create_string_buffer(128)
        print('\ncnc_rd2tlifedata ->', fw.cnc_rd2tlifedata(h, 1, 0, buf))
        dump('cnc_rd2tlifedata', buf, 32)

    elif args.target == 'rdprgnum':
        # ODBPRO 按 SDK 声明的样子：dummy[2] | data | mdata。
        # 这是 4 位版的 C 结构；8 位版是 dummy[2] | data(long) | mdata(long)。
        class ODBPRO(ctypes.Structure):
            _pack_ = 4
            _fields_ = [('dummy0', ctypes.c_short), ('dummy1', ctypes.c_short),
                        ('data', ctypes.c_short), ('mdata', ctypes.c_short)]
        fw.cnc_rdprgnum.restype = ctypes.c_short
        fw.cnc_rdprgnum.argtypes = [ctypes.c_ushort, ctypes.POINTER(ODBPRO)]
        p = ODBPRO()
        print('\ncnc_rdprgnum ->', fw.cnc_rdprgnum(h, ctypes.byref(p)))
        print('  struct size %d, values as the SDK fields:' % ctypes.sizeof(ODBPRO))
        print('    dummy=%d,%d data=%d mdata=%d'
              % (p.dummy0, p.dummy1, p.data, p.mdata))
        raw = ctypes.string_at(ctypes.byref(p), ctypes.sizeof(ODBPRO))
        print('  struct bytes: %s' % ' '.join('%02x' % c for c in raw))
        print('  The stub answered byte i with (i & 0xff), so a struct byte equal to')
        print('  its own index came from that wire offset. A field whose bytes are not')
        print('  consecutive is padded or reordered - read it off the dump above.')

    elif args.target == 'rdtofsinfo':
        # ODBTLINF 是 `short ofs_type; short use_no;` —— 4 字节，但线上回 8。
        # dump 整个 8 字节的 struct buffer，看哪两个 short 被填了。
        class ODBTLINF(ctypes.Structure):
            _fields_ = [('ofs_type', ctypes.c_short), ('use_no', ctypes.c_short)]
        fw.cnc_rdtofsinfo.restype = ctypes.c_short
        fw.cnc_rdtofsinfo.argtypes = [ctypes.c_ushort, ctypes.POINTER(ODBTLINF)]
        t = ODBTLINF()
        print('\ncnc_rdtofsinfo ->', fw.cnc_rdtofsinfo(h, ctypes.byref(t)))
        print('  ofs_type=%d  use_no=%d' % (t.ofs_type, t.use_no))
        print('  The stub answered byte i with (i & 0xff): 00 01 02 03 04 05 06 07')
        print('  So a field reading 0..1 came from wire +0, 2..3 from +2, 4..5 from +4.')
    else:   # spmeter / svmeter
        class LOADELM(ctypes.Structure):
            _fields_ = [('data', ctypes.c_long), ('dec', ctypes.c_short),
                        ('unit', ctypes.c_short), ('name', ctypes.c_char),
                        ('suff1', ctypes.c_char), ('suff2', ctypes.c_char),
                        ('reserve', ctypes.c_char)]
        fn = 0x40 if args.target == 'spmeter' else 0x56
        buf = ctypes.create_string_buffer(512)
        if args.target == 'spmeter':
            class ODBSPLOAD(ctypes.Structure):
                _fields_ = [('spload', LOADELM), ('spspeed', LOADELM)]
            fw.cnc_rdspmeter.restype = ctypes.c_short
            fw.cnc_rdspmeter.argtypes = [ctypes.c_ushort, ctypes.c_short,
                                         ctypes.POINTER(ctypes.c_short),
                                         ctypes.POINTER(ODBSPLOAD)]
            num = ctypes.c_short(1)
            print('\ncnc_rdspmeter ->', fw.cnc_rdspmeter(h, 0, ctypes.byref(num), buf))
            print('  num=%d' % num.value)
        else:
            fw.cnc_rdsvmeter.restype = ctypes.c_short
            fw.cnc_rdsvmeter.argtypes = [ctypes.c_ushort, ctypes.POINTER(ctypes.c_short),
                                         ctypes.c_void_p]
            num = ctypes.c_short(2)
            print('\ncnc_rdsvmeter ->', fw.cnc_rdsvmeter(h, ctypes.byref(num), buf))
            print('  num=%d' % num.value)
        print('  LOADELM size %d — a record is 8 bytes on the wire, 12 in the struct'
              % ctypes.sizeof(LOADELM))
        dump(args.target, buf, 64)

    print('\nclose ->', fw.cnc_freelibhndl(h))
    time.sleep(0.2)
    srv.close()


if __name__ == '__main__':
    if os.name != 'nt':
        raise SystemExit('This script drives Fwlib64.dll — Windows only.')
    main()
