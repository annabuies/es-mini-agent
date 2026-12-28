#!/bin/bash
# Runs once at boot, before anyone logs in (LaunchDaemon com.es.obs-preboot, which
# runs it as the Mini's own user, never as root: it works only inside that user's
# home, so it needs no more rights than the user has). It moves the OBS crash
# markers written before this boot into the archive, so OBS has nothing to ask
# about, whoever opens it. Markers are moved, never deleted.
# Usage: obs-preboot.sh /Users/<user>   (the path comes from the root-owned plist)
set -u
export LC_ALL=C
export PATH="${PATH:-/usr/bin:/bin}:/usr/sbin:/sbin"

log() { printf '%s [es-obs-preboot] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*"; }
stop() { log "$*"; exit 0; }

home="${1:-}"
# Tests run it on a temp folder, given as the allowed prefix.
prefix="${ES_PREBOOT_HOME_PREFIX:-/Users}"
[ "$(id -u)" -ne 0 ] || stop "refused: this script must not run as root"
case "$home" in
  "$prefix"/*) name="${home#"$prefix"/}" ;;
  *) stop "refused: not a user home folder" ;;
esac
case "$name" in ''|*/*|.*) stop "refused: not a user home folder" ;; esac

support="$home/Library/Application Support"
sentinel="$support/obs-studio/.sentinel"
archive="$support/es-mini-agent/obs-sentinel-archive"
for d in "$home" "$home/Library" "$support" "$support/obs-studio" "$sentinel" "$support/es-mini-agent" "$archive"; do
  [ ! -L "$d" ] || stop "refused: a folder on the way is a symlink"
done
[ -r "$home" ] && [ -x "$home" ] || stop "cannot read the home folder (FileVault locked?); nothing moved"
[ -d "$sentinel" ] || stop "nothing to do: no OBS marker folder"
[ -r "$sentinel" ] || stop "cannot read the OBS marker folder; nothing moved"

boot="$(sysctl -n kern.boottime 2>/dev/null | sed -n 's/^{ sec = \([0-9][0-9]*\),.*/\1/p')"
[ -n "$boot" ] || stop "cannot read the boot time; nothing moved"

dest="$archive/$(date '+%Y%m%d-%H%M%S')-preboot"
moved=0
for f in "$sentinel"/run_*; do
  [ -f "$f" ] && [ ! -L "$f" ] || continue
  m="$(stat -f %m "$f" 2>/dev/null)"
  [ -n "$m" ] && [ "$m" -lt "$boot" ] || continue
  mkdir -p "$dest" || stop "cannot create the archive folder; nothing more moved"
  if mv -n "$f" "$dest/"; then moved=$((moved + 1)); log "archived ${f##*/}"; else log "could not archive ${f##*/}"; fi
done
log "done: $moved marker(s) from before this boot archived"
