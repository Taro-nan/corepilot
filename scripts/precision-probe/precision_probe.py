#!/usr/bin/env python3
"""Compare IPPI-FT and HMPPI on 128x128 integer inputs, using an independent reference.

The reference implements exactly the rule recorded in the work draft, so a difference is a
difference from the stated rule, not from another library's output.

    python3 precision_probe.py <ippi-library> <hmppi-library> [libhmpp-dir]
"""

import ctypes
import json
import sys

SIZE = 128
IPPI_STATUS_OK = 0
HMPP_STATUS_OK = 0


class Size(ctypes.Structure):
    _fields_ = [("width", ctypes.c_int32), ("height", ctypes.c_int32)]


# IPPI-FT is built as C++ and exports mangled names; HMPPI exports plain C names.
MANGLED = {
    "ippiMax_16u_C1R": "_Z15ippiMax_16u_C1RPKti8IppiSizePt",
    "ippiMin_8u_C3R": "_Z14ippiMin_8u_C3RPKhi8IppiSizePh",
    "ippiMirror_16s_C1R": "_Z18ippiMirror_16s_C1RPKsiPsi8IppiSize8IppiAxis",
}


def resolve(lib, symbol):
    """ctypes needs the exported name, which differs between the two libraries."""
    try:
        return getattr(lib, symbol)
    except AttributeError:
        return getattr(lib, MANGLED[symbol])


def u16_pattern(kind):
    """Row-major uint16 plane; the boundary case puts the extremes where a wrong loop misses them."""
    rows = []
    for y in range(SIZE):
        row = []
        for x in range(SIZE):
            if kind == "common":
                row.append((y * SIZE + x) % 65536)
            else:
                # Extremes at the corners and a mid-row edge, everything else small.
                if (x, y) in ((0, 0), (SIZE - 1, 0), (0, SIZE - 1), (SIZE - 1, SIZE - 1)) or (x == SIZE - 1 and y == 64):
                    row.append(65535 if (x + y) % 2 == 0 else 0)
                else:
                    row.append((x * 7 + y * 13) % 1000)
        rows.append(row)
    return rows


def u8_c3_pattern(kind):
    """Interleaved 3-channel uint8 plane, 3 samples per pixel."""
    rows = []
    for y in range(SIZE):
        row = []
        for x in range(SIZE):
            for c in range(3):
                if kind == "common":
                    row.append((x * 3 + y * 5 + c * 41) % 256)
                else:
                    if (x, y) == (0, 0) and c == 0:
                        row.append(0)
                    elif (x, y) == (SIZE - 1, SIZE - 1) and c == 2:
                        row.append(255)
                    else:
                        row.append(((x * 11 + y * 7 + c * 29) % 250) + 3)
        rows.append(row)
    return rows


def i16_pattern(kind):
    """Row-major int16 plane with distinct values so a wrong axis mapping cannot pass."""
    rows = []
    for y in range(SIZE):
        row = []
        for x in range(SIZE):
            if kind == "common":
                row.append(((y * SIZE + x) % 4001) - 2000)
            else:
                row.append((x * 3 - y * 5) % 3001 - 1500)
        rows.append(row)
    return rows


def flatten(rows):
    return [value for row in rows for value in row]


def reference_max(rows):
    return max(max(row) for row in rows)


def reference_min_c3(rows):
    mins = [255, 255, 255]
    for row in rows:
        for x in range(0, len(row), 3):
            for c in range(3):
                value = row[x + c]
                if value < mins[c]:
                    mins[c] = value
    return mins


def reference_mirror(rows, flip):
    h, w = len(rows), len(rows[0])
    out = [[0] * w for _ in range(h)]
    for y in range(h):
        for x in range(w):
            if flip == 0:
                sx, sy = x, h - 1 - y
            elif flip == 1:
                sx, sy = w - 1 - x, y
            elif flip == 2:
                sx, sy = w - 1 - x, h - 1 - y
            elif flip == 3:
                sx, sy = y, x
            elif flip == 4:
                sx, sy = h - 1 - y, w - 1 - x
            else:
                raise ValueError("unsupported flip")
            out[y][x] = rows[sy][sx]
    return out


def call_max(lib, symbol, rows):
    flat = (ctypes.c_uint16 * (SIZE * SIZE))(*flatten(rows))
    out = ctypes.c_uint16(0)
    fn = resolve(lib, symbol)
    fn.restype = ctypes.c_int32
    fn.argtypes = [ctypes.POINTER(ctypes.c_uint16), ctypes.c_int32, Size, ctypes.POINTER(ctypes.c_uint16)]
    status = fn(flat, SIZE * 2, Size(SIZE, SIZE), ctypes.byref(out))
    return int(status), int(out.value)


def call_min_c3(lib, symbol, rows):
    flat = (ctypes.c_uint8 * (SIZE * SIZE * 3))(*flatten(rows))
    out = (ctypes.c_uint8 * 3)()
    fn = resolve(lib, symbol)
    fn.restype = ctypes.c_int32
    fn.argtypes = [ctypes.POINTER(ctypes.c_uint8), ctypes.c_int32, Size, ctypes.POINTER(ctypes.c_uint8)]
    status = fn(flat, SIZE * 3, Size(SIZE, SIZE), out)
    return int(status), [int(out[i]) for i in range(3)]


def call_mirror(lib, symbol, rows, flip):
    flat = (ctypes.c_int16 * (SIZE * SIZE))(*flatten(rows))
    dst = (ctypes.c_int16 * (SIZE * SIZE))()
    fn = resolve(lib, symbol)
    fn.restype = ctypes.c_int32
    fn.argtypes = [ctypes.POINTER(ctypes.c_int16), ctypes.c_int32, ctypes.POINTER(ctypes.c_int16),
                   ctypes.c_int32, Size, ctypes.c_int32]
    status = fn(flat, SIZE * 2, dst, SIZE * 2, Size(SIZE, SIZE), flip)
    out = [[int(dst[y * SIZE + x]) for x in range(SIZE)] for y in range(SIZE)]
    return int(status), out


def probe(ippi_path, hmppi_path):
    ippi = ctypes.CDLL(ippi_path)
    hmppi = ctypes.CDLL(hmppi_path)
    results = []

    for kind in ("common", "boundary"):
        rows = u16_pattern(kind)
        want = reference_max(rows)
        a_status, a = call_max(ippi, "ippiMax_16u_C1R", rows)
        b_status, b = call_max(hmppi, "HMPPI_Max_16u_C1R", rows)
        results.append({"interface": "ippiMax_16u_C1R", "case": kind, "reference": want,
                        "ippi": {"status": a_status, "value": a},
                        "hmppi": {"status": b_status, "value": b},
                        "ippi_agrees": a_status == IPPI_STATUS_OK and a == want,
                        "hmppi_agrees": b_status == HMPP_STATUS_OK and b == want,
                        "libraries_agree": a_status == IPPI_STATUS_OK and b_status == HMPP_STATUS_OK and a == b})

        rows = u8_c3_pattern(kind)
        want = reference_min_c3(rows)
        a_status, a = call_min_c3(ippi, "ippiMin_8u_C3R", rows)
        b_status, b = call_min_c3(hmppi, "HMPPI_Min_8u_C3R", rows)
        results.append({"interface": "ippiMin_8u_C3R", "case": kind, "reference": want,
                        "ippi": {"status": a_status, "value": a},
                        "hmppi": {"status": b_status, "value": b},
                        "ippi_agrees": a_status == IPPI_STATUS_OK and a == want,
                        "hmppi_agrees": b_status == HMPP_STATUS_OK and b == want,
                        "libraries_agree": a_status == IPPI_STATUS_OK and b_status == HMPP_STATUS_OK and a == b})

        rows = i16_pattern(kind)
        for flip in (0, 4):
            want = reference_mirror(rows, flip)
            a_status, a = call_mirror(ippi, "ippiMirror_16s_C1R", rows, flip)
            b_status, b = call_mirror(hmppi, "HMPPI_Mirror_16s_C1R", rows, flip)
            results.append({"interface": "ippiMirror_16s_C1R", "case": f"{kind} flip={flip}",
                            "reference": "鍚?ROI 闀滃儚缁撴灉",
                            "ippi": {"status": a_status, "matches_reference": a_status == IPPI_STATUS_OK and a == want},
                            "hmppi": {"status": b_status, "matches_reference": b_status == HMPP_STATUS_OK and b == want},
                            "ippi_agrees": a_status == IPPI_STATUS_OK and a == want,
                            "hmppi_agrees": b_status == HMPP_STATUS_OK and b == want,
                            "libraries_agree": a_status == IPPI_STATUS_OK and b_status == HMPP_STATUS_OK and a == b})

    return results


def main():
    if len(sys.argv) < 3:
        print(__doc__)
        return 2
    ippi_path, hmppi_path = sys.argv[1], sys.argv[2]
    if len(sys.argv) > 3:
        # The vendor library resolves helpers relative to its own directory.
        ctypes.CDLL(sys.argv[3], mode=ctypes.RTLD_GLOBAL)
    results = probe(ippi_path, hmppi_path)
    print(json.dumps(results, ensure_ascii=False, indent=1))
    agreed = sum(1 for one in results if one["libraries_agree"])
    print(f"\n涓€鑷?{agreed} / {len(results)}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())