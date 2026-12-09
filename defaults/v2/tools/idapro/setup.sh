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
if [ -x "$root/app/idapyswitch" ]; then
  # Prefer python3-dev's config; fall back to an installed shared library for
  # sandbox images that ship python3 without the -dev package.
  "$root/app/idapyswitch" --auto-apply >/dev/null 2>&1 || true
  python_lib=$(ls /usr/lib/*/libpython3*.so* /usr/lib/libpython3*.so* 2>/dev/null |
    sort -V | tail -1)
  if [ -n "$python_lib" ]; then
    "$root/app/idapyswitch" --force-path "$python_lib" >/dev/null 2>&1 || true
  fi
fi
rm -rf "$root/payload"
