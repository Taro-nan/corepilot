#!/usr/bin/env bash
set -u
HMPP=/home/chenmn/ippi/hmpp/BoostKit-hmpp_2.5.2/HMPP/lib
NOARCH=/home/chenmn/ippi/kml/lib/noarch
KM=$NOARCH/libkm.so.1.26.1.RC1
CORE=/home/chenmn/ippi/erode_fourway_s5000c_20261019/runtime/lib/libHMPP_core.so.2.5.2
STUB=/tmp/kml_stub/libkmlstub.so
IPPI=/home/chenmn/ippi-ft/build-precision/lib/libftppi.so
HIMG=$HMPP/libHMPP_image.so.2.5.2

export LD_LIBRARY_PATH="$HMPP:$NOARCH:${LD_LIBRARY_PATH:-}"
export LD_PRELOAD="/usr/lib64/libm.so.6:$CORE:$KM:$STUB"
export OMP_NUM_THREADS=1
cd /tmp || exit 1
python3 precision_probe.py "$IPPI" "$HIMG"