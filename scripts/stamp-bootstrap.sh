#!/bin/bash
# Stamp bootstrap.sh with one release's values.
#
# Usage: scripts/stamp-bootstrap.sh <template> <out> <version> <commit> <tar_sha256> <installer_sha256> <relay_sha256|none>
#
# Replaces exactly the five ES_BOOT_* lines of the stamped block, checks every value's
# shape first (so nothing but hex, digits and the version characters reaches sed), and
# refuses if a placeholder is left or the result does not parse under /bin/bash.
# Used by scripts/build-mini-package.sh and by the tests. bash 3.2 safe.
set -euo pipefail
export LC_ALL=C LANG=C

if [ "$#" -ne 7 ]; then
  echo "usage: $0 <template> <out> <version> <commit> <tar_sha256> <installer_sha256> <relay_sha256|none>" >&2
  exit 2
fi
IN="$1"; OUT="$2"; V="$3"; C="$4"; TAR="$5"; INST="$6"; RELAY="$7"

[[ "$V" =~ ^[0-9A-Za-z][0-9A-Za-z.-]*$ ]] || { echo "bad version: $V" >&2; exit 2; }
[[ "$C" =~ ^[0-9a-f]{40}$ ]] || { echo "commit must be 40 lower-case hex" >&2; exit 2; }
[[ "$TAR" =~ ^[0-9a-f]{64}$ ]] || { echo "tar sha256 must be 64 lower-case hex" >&2; exit 2; }
[[ "$INST" =~ ^[0-9a-f]{64}$ ]] || { echo "installer sha256 must be 64 lower-case hex" >&2; exit 2; }
[[ "$RELAY" =~ ^([0-9a-f]{64}|none)$ ]] || { echo "relay sha256 must be 64 lower-case hex or none" >&2; exit 2; }

for k in VERSION COMMIT TAR_SHA256 INSTALLER_SHA256 RELAY_SHA256; do
  n="$(grep -c "^ES_BOOT_$k=\"__ES_BOOT_${k}__\"\$" "$IN" || true)"
  [ "$n" = 1 ] || { echo "template must have exactly one placeholder line for ES_BOOT_$k (found $n)" >&2; exit 1; }
done

TMP="$OUT.tmp.$$"
sed -e "s/^ES_BOOT_VERSION=\"__ES_BOOT_VERSION__\"\$/ES_BOOT_VERSION=\"$V\"/" \
    -e "s/^ES_BOOT_COMMIT=\"__ES_BOOT_COMMIT__\"\$/ES_BOOT_COMMIT=\"$C\"/" \
    -e "s/^ES_BOOT_TAR_SHA256=\"__ES_BOOT_TAR_SHA256__\"\$/ES_BOOT_TAR_SHA256=\"$TAR\"/" \
    -e "s/^ES_BOOT_INSTALLER_SHA256=\"__ES_BOOT_INSTALLER_SHA256__\"\$/ES_BOOT_INSTALLER_SHA256=\"$INST\"/" \
    -e "s/^ES_BOOT_RELAY_SHA256=\"__ES_BOOT_RELAY_SHA256__\"\$/ES_BOOT_RELAY_SHA256=\"$RELAY\"/" \
    "$IN" > "$TMP"
if grep '__ES_BOOT_' "$TMP" >/dev/null; then rm -f "$TMP"; echo "a placeholder is left after stamping" >&2; exit 1; fi
/bin/bash -n "$TMP" || { rm -f "$TMP"; echo "stamped script does not parse" >&2; exit 1; }
chmod 644 "$TMP"
mv "$TMP" "$OUT"
