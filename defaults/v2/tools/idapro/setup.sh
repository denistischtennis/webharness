#!/bin/sh
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
if [ ! -x "$root/app/ida" ]; then
  chmod 700 "$root/payload/ida-pro_94_x64linux.run"
  "$root/payload/ida-pro_94_x64linux.run" --mode unattended --prefix "$root/app"
fi
cp -f "$root/payload/libida.so" "$root/payload/libida32.so" "$root/app/"
cp -f "$root/payload/idapro.hexlic" "$root/app/"
HOME=${HOME:?} IDADIR="$root/app" \
  PYTHONPATH="$root/app/idalib/python:$root/app/python" \
  python3 -c 'import idapro,ida_registry; ida_registry.reg_write_int("EULA 90", 1)'
rm -rf "$root/payload"
