#!/usr/bin/env python3
"""
tools/probe-context-opcodes.py — capture the wire form of three READ-ONLY FOCAS calls:

    cnc_rdsyssoft3   (System Software — series/version per software id)
    pmc_rdpmctitle   (PMC Title — machine builder, model, NC/PMC type)
    cnc_rd2tlifedata (Tool Life — the group's current tool, for the Z geometry offset)

WHY
    A FOCAS opcode is not in the SDK headers. Fwlib64.h declares only the C signature; the
    2-byte function number lives inside the request frame, and the only faithful source is
    the vendor library's own traffic. Same technique as tools/probe-dll-opcode.py: drive
    Fwlib64.dll through a local TCP proxy that forwards to the controller and log both
    directions.

    cnc_rdtofsinfo runs FIRST as a control. Its opcode is already known to be 0x0a, so the
    capture must show func=0x000a. If it does not, the capture is lying about which bytes
    carry the opcode and nothing else it prints can be trusted.

READ-ONLY
    The three calls above only read. Nothing here writes to the controller.

Usage:
    python tools/probe-context-opcodes.py <ip> [port] [listen_port]
    python tools/probe-context-opcodes.py 10.192.232.189 8193 9100

Result (31i at 10.192.232.189, 2026-11-16):
    cnc_rdsyssoft3   c1=1 c2=1 func=0x01b8 args=(s_id, read_num, 0, 0, 0)
    pmc_rdpmctitle   c1=2 c2=1 func=0x800b args=(0,0,0,0,0)
    cnc_rd2tlifedata c1=1 c2=1 func=0x004d args=(grp_no, use_no, 0, 0, 0)
"""

import ctypes
import glob
import os
import socket
import struct
import sys
import threading
import time

ARGV = [a for a in sys.argv[1:] if not a.startswith('--')]
IP = ARGV[0] if len(ARGV) > 0 else '10.192.232.189'
CNC_PORT = int(ARGV[1]) if len(ARGV) > 1 else 8193
LISTEN_PORT = int(ARGV[2]) if len(ARGV) > 2 else 9100


def find_dll_dir():
    here = os.path.dirname(os.path.abspath(__file__))
    env = os.environ.get('FOCAS_DLL_DIR')
    cands = ([env] if env else []) + [
        os.path.join(here, '..', 'docs', 'FANUC_Focas_API', 'Fwlib64'),
        os.path.join(here, '..', 'lib', 'FOCAS2 Library', 'Fwlib64'),
    ]
    for c in cands:
        c = os.path.abspath(c)
        if os.path.isfile(os.path.join(c, 'Fwlib64.dll')):
            return c
    return None


def load_dll():
    dll_dir = find_dll_dir()
    if dll_dir is None:
        raise SystemExit('Fwlib64.dll not found. Set FOCAS_DLL_DIR to the folder that holds it.')
    os.add_dll_directory(dll_dir)
    # Fwlib64.dll is a dispatcher: it picks the series driver with a bare-name
    # LoadLibrary("fwlib30i64.dll"), which does NOT search AddDllDirectory paths.
    # Preload each driver by absolute path or cnc_allclibhndl3 answers EW_NODLL (-15).
    for p in sorted(glob.glob(os.path.join(dll_dir, 'fwlib*64.dll'))):
        try:
            ctypes.WinDLL(p)
            print('  preloaded %s' % os.path.basename(p))
        except OSError as e:
            print('  (driver %s did not preload: %s)' % (os.path.basename(p), e))
    os.chdir(dll_dir)
    return ctypes.WinDLL(os.path.join(dll_dir, 'Fwlib64.dll'))


FOCAS_ERRORS = {
    -17: 'EW_PROTOCOL', -16: 'EW_SOCKET', -15: 'EW_NODLL', -11: 'EW_BUS',
    -10: 'EW_SYSTEM2', -9: 'EW_HSSB', -8: 'EW_HANDLE', -7: 'EW_VERSION',
    -6: 'EW_UNEXP', -5: 'EW_SYSTEM', -4: 'EW_PARITY', -3: 'EW_MMCSYS',
    -2: 'EW_RESET', -1: 'EW_BUSY', 0: 'EW_OK', 1: 'EW_FUNC',
    2: 'EW_LENGTH', 3: 'EW_NUMBER', 4: 'EW_ATTRIB', 5: 'EW_DATA',
    6: 'EW_NOOPT', 7: 'EW_PROT', 8: 'EW_OVRFLOW', 9: 'EW_PARAM',
}


def err_name(r):
    return '%s (%d)' % (FOCAS_ERRORS.get(r, 'EW_UNKNOWN'), r)


def hexdump(buf):
    out = []
    for i in range(0, len(buf), 16):
        chunk = buf[i:i + 16]
        hexs = ' '.join('%02x' % b for b in chunk).ljust(47)
        asc = ''.join(chr(b) if 0x20 <= b < 0x7f else '.' for b in chunk)
        out.append('    %04x  %s  |%s|' % (i, hexs, asc))
    return '\n'.join(out)


# ── local TCP proxy ──────────────────────────────────────────────────────────

_lock = threading.Lock()


def _log(direction, data):
    tag = 'DLL->CNC' if direction == '>' else 'CNC->DLL'
    print('\n  -- frame %s (%d bytes) --' % (tag, len(data)))
    print(hexdump(data))


def describe_request(frame):
    """Decode one DLL->CNC frame into c1/c2/func/args — the form to compare against."""
    body = frame[10:]
    if len(body) < 2:
        return []
    count = struct.unpack('>H', body[0:2])[0]
    lines, off = [], 2
    for i in range(count):
        if off + 2 > len(body):
            break
        le = struct.unpack('>H', body[off:off + 2])[0]
        sub = body[off + 2:off + le]
        off += le
        if len(sub) < 6:
            lines.append('      sub[%d] short (%d bytes): %s' % (i, len(sub), sub.hex(' ')))
            continue
        c1, c2, func = struct.unpack('>HHH', sub[0:6])
        args = [struct.unpack('>i', sub[o:o + 4])[0] for o in range(6, min(len(sub), 26), 4)]
        lines.append('      sub[%d] c1=%d c2=%d func=0x%04x args=%s'
                     % (i, c1, c2, func, ' '.join(str(a) for a in args) or '(none)'))
    return lines


def _pump(src, dst, direction):
    try:
        while True:
            data = src.recv(65536)
            if not data:
                break
            _log(direction, data)
            dst.sendall(data)
    except OSError:
        pass
    finally:
        try:
            dst.shutdown(socket.SHUT_WR)
        except OSError:
            pass


def _serve(client):
    try:
        upstream = socket.create_connection((IP, CNC_PORT), timeout=10)
    except OSError as e:
        print('  proxy: cannot reach %s:%d -- %s' % (IP, CNC_PORT, e))
        client.close()
        return
    print('\n  proxy: upstream %s:%d open' % (IP, CNC_PORT))
    t1 = threading.Thread(target=_pump, args=(client, upstream, '>'), daemon=True)
    t2 = threading.Thread(target=_pump, args=(upstream, client, '<'), daemon=True)
    t1.start(); t2.start(); t1.join(); t2.join()


def start_proxy():
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(('127.0.0.1', LISTEN_PORT))
    srv.listen(8)

    def loop():
        while True:
            try:
                c, _ = srv.accept()
            except OSError:
                return
            threading.Thread(target=_serve, args=(c,), daemon=True).start()

    threading.Thread(target=loop, daemon=True).start()
    return srv


# ── structures (pack=4, matching the SDK) ────────────────────────────────────

class ODBSYSS3(ctypes.Structure):
    _pack_ = 4
    _fields_ = [('soft_id', ctypes.c_short),
                ('soft_series', ctypes.c_char * 5),
                ('soft_edition', ctypes.c_char * 5)]


class ODBPMCTITLE(ctypes.Structure):
    # NOTE: the C struct is 380 bytes. The WIRE is 256 and the field widths differ — see
    # tools/probe-layout-stub.py. This declaration is what the DLL expects, not the wire.
    _pack_ = 4
    _fields_ = [('mtb', ctypes.c_char * 48),
                ('machine', ctypes.c_char * 48),
                ('type', ctypes.c_char * 48),
                ('prgno', ctypes.c_char * 8),
                ('prgvers', ctypes.c_char * 4),
                ('prgdraw', ctypes.c_char * 48),
                ('date', ctypes.c_char * 32),
                ('design', ctypes.c_char * 48),
                ('written', ctypes.c_char * 48),
                ('remarks', ctypes.c_char * 48)]


class IODBTD(ctypes.Structure):
    _pack_ = 4
    _fields_ = [('datano', ctypes.c_short), ('type', ctypes.c_short),
                ('tool_num', ctypes.c_long), ('h_code', ctypes.c_long),
                ('d_code', ctypes.c_long), ('tool_info', ctypes.c_long)]


def mark(label):
    print('\n' + '=' * 70)
    print('  ' + label)
    print('=' * 70)


def main():
    print('struct sizes: ODBSYSS3=%d ODBPMCTITLE=%d IODBTD=%d'
          % (ctypes.sizeof(ODBSYSS3), ctypes.sizeof(ODBPMCTITLE), ctypes.sizeof(IODBTD)))
    fw = load_dll()

    fw.cnc_allclibhndl3.restype = ctypes.c_short
    fw.cnc_allclibhndl3.argtypes = [ctypes.c_char_p, ctypes.c_ushort, ctypes.c_short,
                                    ctypes.POINTER(ctypes.c_ushort)]
    fw.cnc_freelibhndl.restype = ctypes.c_short
    fw.cnc_freelibhndl.argtypes = [ctypes.c_ushort]
    fw.cnc_rdsyssoft3.restype = ctypes.c_short
    fw.cnc_rdsyssoft3.argtypes = [ctypes.c_ushort, ctypes.c_short,
                                  ctypes.POINTER(ctypes.c_short),
                                  ctypes.POINTER(ctypes.c_short),
                                  ctypes.POINTER(ODBSYSS3)]
    fw.pmc_rdpmctitle.restype = ctypes.c_short
    fw.pmc_rdpmctitle.argtypes = [ctypes.c_ushort, ctypes.POINTER(ODBPMCTITLE)]
    fw.cnc_rd2tlifedata.restype = ctypes.c_short
    fw.cnc_rd2tlifedata.argtypes = [ctypes.c_ushort, ctypes.c_short, ctypes.c_short,
                                    ctypes.POINTER(IODBTD)]
    fw.cnc_rdtofsinfo.restype = ctypes.c_short
    fw.cnc_rdtofsinfo.argtypes = [ctypes.c_ushort, ctypes.c_void_p]

    proxy = start_proxy()
    print('proxy on 127.0.0.1:%d -> %s:%d' % (LISTEN_PORT, IP, CNC_PORT))

    handle = ctypes.c_ushort(0)
    ret = fw.cnc_allclibhndl3(b'127.0.0.1', LISTEN_PORT, 20, ctypes.byref(handle))
    print('\ncnc_allclibhndl3 -> %s handle=%d' % (err_name(ret), handle.value))
    if ret != 0:
        print('cannot open handle; capture would be worthless. stopping.')
        proxy.close()
        return

    mark('CONTROL  cnc_rdtofsinfo  (must show func=0x000a)')
    buf = (ctypes.c_short * 4)()
    ret = fw.cnc_rdtofsinfo(handle, ctypes.byref(buf))
    print('  -> %s   ofs_type=%d use_no=%d' % (err_name(ret), buf[0], buf[1]))

    mark('TARGET  cnc_rdsyssoft3')
    s_id, pages = 0, 0
    while pages < 12:
        arr = (ODBSYSS3 * 40)()
        read_num = ctypes.c_short(40)
        all_num = ctypes.c_short(0)
        ret = fw.cnc_rdsyssoft3(handle, s_id, ctypes.byref(read_num), ctypes.byref(all_num), arr)
        print('\n  cnc_rdsyssoft3(s_id=%d) -> %s read=%d all=%d'
              % (s_id, err_name(ret), read_num.value, all_num.value))
        if ret != 0 or read_num.value <= 0:
            break
        for i in range(read_num.value):
            e = arr[i]
            print('     soft_id=0x%04x series=%r edition=%r' % (e.soft_id, e.soft_series, e.soft_edition))
        last = arr[read_num.value - 1].soft_id
        pages += 1
        if read_num.value < 40 or (all_num.value and s_id + read_num.value >= all_num.value):
            break
        s_id = last + 1

    mark('TARGET  pmc_rdpmctitle')
    title = ODBPMCTITLE()
    ret = fw.pmc_rdpmctitle(handle, ctypes.byref(title))
    print('  -> %s' % err_name(ret))
    if ret == 0:
        for f in ('mtb', 'machine', 'type', 'prgno', 'prgvers', 'date'):
            print('     %-8s = %r' % (f, getattr(title, f)))

    mark('TARGET  cnc_rd2tlifedata')
    for grp in (1, 2, 3):
        td = IODBTD()
        ret = fw.cnc_rd2tlifedata(handle, grp, 0, ctypes.byref(td))
        print('\n  cnc_rd2tlifedata(grp=%d, use=0) -> %s' % (grp, err_name(ret)))
        if ret == 0:
            print('     datano=%d type=%d tool_num=%d h_code=%d d_code=%d tool_info=%d'
                  % (td.datano, td.type, td.tool_num, td.h_code, td.d_code, td.tool_info))

    mark('Closing')
    print('  cnc_freelibhndl -> %s' % err_name(fw.cnc_freelibhndl(handle)))
    time.sleep(0.3)
    proxy.close()


if __name__ == '__main__':
    if os.name != 'nt':
        raise SystemExit('This script drives Fwlib64.dll — Windows only.')
    main()
