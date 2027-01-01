#!/bin/sh
root=${0%/*}/..
recorder="$root/bin/cache-tax-record"
if [ -f "$recorder" ] && [ -x "$recorder" ]; then
    "$recorder" 2>/dev/null && exit 0
fi
exec python3 -I -B "$root/cache_tax.py" record
