#!/usr/bin/env bash
set -u
STUBDIR=/tmp/kml_stub
mkdir -p "$STUBDIR"
HMPP=/home/chenmn/ippi/hmpp/BoostKit-hmpp_2.5.2/HMPP/lib
NOARCH=/home/chenmn/ippi/kml/lib/noarch
KM=$NOARCH/libkm.so.1.26.1.RC1
CORE=/home/chenmn/ippi/erode_fourway_s5000c_20261019/runtime/lib/libHMPP_core.so.2.5.2
SIG=$HMPP/libsignal_kml.so

# What the bridge needs versus what the shipped libraries actually define.
nm -D --undefined-only "$SIG" 2>/dev/null | awk '$1=="U"{print $2}' | sed 's/@.*//' | sort -u > "$STUBDIR/need.txt"
cat "$HMPP"/*.so.2.5.2 /dev/null >/dev/null 2>&1 || true
{
  nm -D --defined-only /usr/lib64/libm.so.6 /usr/lib64/libc.so.6 "$KM" 2>/dev/null | awk '{print $NF}'
  for f in "$HMPP"/libHMPP_*.so.2.5.2 "$HMPP"/libsignal_base.so "$CORE"; do
    nm -D --defined-only "$f" 2>/dev/null | awk '{print $NF}'
  done
} | sed 's/@.*//' | sort -u > "$STUBDIR/have.txt"
comm -23 "$STUBDIR/need.txt" "$STUBDIR/have.txt" > "$STUBDIR/missing.txt"
echo "== still unresolved: $(wc -l < "$STUBDIR/missing.txt")"
cat "$STUBDIR/missing.txt" | head -20

{
  echo '/* Compatibility stubs for KML entry points the neutral build omits.'
  echo ' * Resolved at load time only; the kernels under test never call them.'
  echo ' * Each returns -1 so a real caller fails visibly. */'
  while read -r sym; do
    [ -n "$sym" ] && echo "long $sym(void) { return -1; }"
  done < "$STUBDIR/missing.txt"
} > "$STUBDIR/stub.c"
gcc -shared -fPIC -o "$STUBDIR/libkmlstub.so" "$STUBDIR/stub.c" 2>&1 | head -3

export LD_LIBRARY_PATH="$HMPP:$NOARCH:${LD_LIBRARY_PATH:-}"
export LD_PRELOAD="/usr/lib64/libm.so.6:$CORE:$KM:$STUBDIR/libkmlstub.so"
echo "== load image library"
python3 - <<'PY' 2>&1 | tail -8
import ctypes
h = ctypes.CDLL('/home/chenmn/ippi/hmpp/BoostKit-hmpp_2.5.2/HMPP/lib/libHMPP_image.so.2.5.2')
print('loaded OK')
for name in ('HMPPI_Max_16u_C1R', 'HMPPI_Min_8u_C3R', 'HMPPI_Mirror_16s_C1R'):
    print(' ', name, hasattr(h, name))
PY