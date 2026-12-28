#!/usr/bin/env bash

set -euo pipefail
export LC_ALL=C
# sysctl lives in /usr/sbin, which a LaunchAgent's PATH may not include.
export PATH="${PATH:-/usr/bin:/bin}:/usr/sbin:/sbin"

log() { printf '%s [es-obs-launcher] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*"; }
# An alert also goes to stderr, so obs-launcher.error.log is no longer empty.
alert() { LAST_ALERT="$*"; log "ALERT: $*"; printf '%s [es-obs-launcher] ALERT: %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >&2; }

# OBS 32 removed --disable-shutdown-check (obsproject/obs-studio#12650): the
# Safe Mode dialog now comes only from crash markers. Each OBS run creates
# obs-studio/.sentinel/run_<uuid> and a clean quit deletes them all; on start,
# any run_* that is not its own makes OBS log "Crash or unclean shutdown
# detected" and wait at the dialog before it loads obs-websocket
# (frontend/utility/CrashHandler.cpp, frontend/OBSApp.cpp in 32.1.0).
#
# Policy (Anna, 10-05): after a reboot, unattended recovery wins. On a cold
# login, markers written before this boot (power cut, restart with OBS open, or a
# crash before the restart) are moved to an archive, never deleted, and OBS is
# started once. Markers written since this boot mean OBS crashed or was
# force-quit during this boot: they are left, so OBS shows its dialog. The
# launcher only stops a running OBS when a cold-login macOS relaunch is proven
# stuck at the dialog (log_proves_dialog). In doubt it is left running: a stuck
# OBS needs a click, a stopped recording is lost.
# 23 Dec (Anna): if that proven dialog-blocked OBS ignores the normal quit, it is
# force quit (it has not loaded its plugins, so it cannot be recording).
#
# --recover (the agent's obs_recover op): the same proof at any time of day, or
# open OBS if it is not running.
OBS_CONFIG_DIR="$HOME/Library/Application Support/obs-studio"
SENTINEL_DIR="$OBS_CONFIG_DIR/.sentinel"
OBS_LOG_DIR="$OBS_CONFIG_DIR/logs"
ARCHIVE_DIR="$HOME/Library/Application Support/es-mini-agent/obs-sentinel-archive"
# launchd runs this at login (RunAtLoad) and again whenever the installer reloads
# the LaunchAgent. Only a run this soon after login counts as a cold login.
LOGIN_WINDOW_S="${ES_OBS_LOGIN_WINDOW_S:-180}"
# How long to watch OBS's own log for the result of the one launch.
STARTUP_WAIT_S="${ES_OBS_STARTUP_WAIT_S:-90}"
# At a cold login, how long to wait for OBS's audio devices before opening it anyway.
AUDIO_WAIT_S="${ES_OBS_AUDIO_WAIT_S:-90}"
RECOVER=0
[[ "${1:-}" != "--recover" ]] || RECOVER=1
STATE_DIR="$HOME/Library/Application Support/es-mini-agent"
STATE_FILE="$STATE_DIR/obs-launcher-state.json"
LOCK_DIR="$STATE_DIR/obs-launcher.lock"
AUDIO_LIST_FILE="$STATE_DIR/obs-audio-list.txt"
LAST_ALERT=""; AUD=""; AUD_MISSING=""; STOPPED_BY=""; WATCH_KIND=""

first_pid() { local p; p="$("$@" 2>/dev/null || true)"; printf '%s' "${p%%$'\n'*}"; }

# Process start time in epoch seconds; empty if the process is gone.
start_epoch() {
  local started
  started="$(ps -o lstart= -p "$1" 2>/dev/null | awk '{print $1, $2, $3, $4, $5}')"
  [[ -n "$started" ]] || return 0
  date -j -f '%a %b %d %T %Y' "$started" +%s 2>/dev/null || true
}

json_text() { printf '%s' "$1" | tr -d '\000-\037' | sed 's/\\/\\\\/g; s/"/\\"/g'; }
json_or_null() { if [[ -n "$1" ]]; then printf '"%s"' "$(json_text "$1")"; else printf 'null'; fi; }

# What happened, for the agent's heartbeat. Best effort: never fails the launcher.
write_state() {
  local result="$1" pid
  pid="$(find_obs)"
  { mkdir -p "$STATE_DIR" \
    && printf '{"at":"%s","result":%s,"alert":%s,"obs_pid":%s,"aud":%s,"missing":%s}\n' \
      "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" "$(json_or_null "$result")" "$(json_or_null "$LAST_ALERT")" \
      "${pid:-null}" "$(json_or_null "$AUD")" "$(json_or_null "$AUD_MISSING")" > "$STATE_FILE.tmp" \
    && mv -f "$STATE_FILE.tmp" "$STATE_FILE"; } 2>/dev/null || log "could not write the launcher state"
}

# One launcher at a time (the login run and obs_recover). A lock from before this
# boot, or whose process is gone, or older than 10 minutes, is taken over. A clock
# set forward moves the boot time too, so a step longer than the time from boot to
# the lock takes over a live one.
take_lock() {
  local held m boot now
  mkdir -p "$STATE_DIR" 2>/dev/null || return 0
  if ! mkdir "$LOCK_DIR" 2>/dev/null; then
    held="$(ls "$LOCK_DIR" 2>/dev/null | head -1)"
    m="$(mtime_epoch "$LOCK_DIR")"; boot="$(boot_epoch)"; now="$(date +%s)"
    if [[ -n "$held" && -n "$m" ]] && kill -0 "$held" 2>/dev/null && (( now - m < 600 )) && { [[ -z "$boot" ]] || (( m >= boot )); }; then
      return 1
    fi
    [[ -z "$held" ]] || rmdir "${LOCK_DIR:?}/${held:?}" 2>/dev/null || true
    touch "$LOCK_DIR" 2>/dev/null || true
  fi
  mkdir "$LOCK_DIR/$$" 2>/dev/null || true
  trap 'rmdir "${LOCK_DIR:?}/${$:?}" "${LOCK_DIR:?}" 2>/dev/null || true' EXIT
}

# Audio devices OBS opens: given (comma separated), else the names OBS logged when
# it last opened them ("coreaudio: Device 'X' [48000 Hz] initialized").
expected_audio_devices() {
  if [[ -n "${ES_OBS_AUDIO_DEVICES+set}" ]]; then
    tr ',' '\n' <<<"$ES_OBS_AUDIO_DEVICES" | sed '/^$/d'
    return 0
  fi
  local f files="" n=0
  for f in "$OBS_LOG_DIR"/*.txt; do [[ -f "$f" ]] && files="$files$f"$'\n'; done
  [[ -n "$files" ]] || return 0
  while IFS= read -r f; do
    [[ -f "$f" ]] || continue
    sed -n "s/.*coreaudio: [Dd]evice '\(.*\)' \[[0-9]* Hz\] initialized.*/\1/p" "$f"
    n=$((n + 1))
    (( n < 5 )) || break
  done < <(printf '%s' "$files" | sort -r) | sort -u
}

# Seconds waited, added up step by step. SECONDS follows the Mac's clock, which can
# jump (likely right after a power cut). No step in these loops takes more than a few
# seconds, so one that goes backwards or is over 5 s is a jump and counts as 2.
WAITED=0; LAST_TICK=0
tick() {
  local now=$SECONDS step
  step=$((now - LAST_TICK)); LAST_TICK=$now
  (( step >= 0 && step <= 5 )) || step=2
  WAITED=$((WAITED + step))
}

# What macOS lists now, written to $AUDIO_LIST_FILE, within $1 seconds. system_profiler
# gets -timeout (it then reports what it has), and is stopped if it runs past that:
# stock macOS has no `timeout` command. Never fails the launcher.
list_audio_devices() {
  local limit="$1" pid from
  tick; from=$WAITED
  { : > "$AUDIO_LIST_FILE"; } 2>/dev/null || return 0
  system_profiler -timeout "$limit" SPAudioDataType > "$AUDIO_LIST_FILE" 2>/dev/null &
  pid=$!
  while kill -0 "$pid" 2>/dev/null; do
    # Not waited for: a listing that ignores this must not hold OBS closed.
    tick
    (( WAITED - from <= limit )) || { kill "$pid" 2>/dev/null || true; return 0; }
    sleep 0.2
  done
  wait "$pid" 2>/dev/null || true
}

# Wait for them, then go on either way: a missing device never blocks the room.
# AUDIO_WAIT_S is time waited, the listings included.
wait_for_audio() {
  local wanted retries=0 answered="" present name missing="" limit
  WAITED=0; LAST_TICK=$SECONDS
  wanted="$(expected_audio_devices)"
  [[ -n "$wanted" ]] || { log "no audio device names known yet; not waiting"; return 0; }
  while :; do
    # One listing gets 10 s at most, less near the deadline, never under 3.
    limit=$((AUDIO_WAIT_S - WAITED))
    (( limit < 10 )) || limit=10
    (( limit > 3 )) || limit=3
    list_audio_devices "$limit"
    tick
    present="$(sed -n 's/^        \([^ ].*\):$/\1/p' "$AUDIO_LIST_FILE" 2>/dev/null || true)"
    # A listing with no answer does not undo what an earlier one showed.
    if [[ -n "$present" || -z "$answered" ]]; then
      missing=""
      while IFS= read -r name; do
        grep -Fx -- "$name" <<<"$present" >/dev/null || missing="$missing${missing:+, }$name"
      done <<<"$wanted"
    fi
    [[ -z "$present" ]] || answered=1
    [[ -n "$missing" ]] || break
    (( WAITED < AUDIO_WAIT_S )) || break
    sleep 2
    tick
    retries=$((retries + 1))
  done
  if [[ -n "$missing" ]]; then
    AUD="missing"; AUD_MISSING="$missing"
    [[ -n "$answered" ]] || log "audio: macOS never answered with a device list"
    log "audio: missing $missing after $WAITED s; opening OBS anyway"
  elif (( retries > 0 )); then
    AUD="waited"; log "audio: waited $WAITED s for every device"
  else
    AUD="ok"; log "audio: every device is there"
  fi
}

find_obs() {
  local p
  p="$(first_pid pgrep -x OBS)"
  [[ -n "$p" ]] || p="$(first_pid pgrep -x obs)"
  printf '%s' "$p"
}

# The Dock starts with the GUI login, so its start time marks the login. At
# login launchd can run this before the Dock is up; give it a moment.
login_epoch() {
  local dock_pid="" i
  for i in 1 2 3 4 5 6; do
    dock_pid="$(first_pid pgrep -x -u "$(id -u)" Dock)"
    [[ -n "$dock_pid" ]] && break
    sleep 5
  done
  [[ -n "$dock_pid" ]] && start_epoch "$dock_pid"
  return 0
}

# "{ sec = 1759650000, usec = 0 } Mon Oct  5 ..." -> 1759650000
boot_epoch() {
  local raw
  raw="$(sysctl -n kern.boottime 2>/dev/null || true)"
  sed -n 's/^{ sec = \([0-9][0-9]*\),.*/\1/p' <<<"$raw"
}

# Last-modified time in epoch seconds. OBS creates a marker and never writes to
# it again, so this is when that OBS run started.
mtime_epoch() { stat -f %m "$1" 2>/dev/null || true; }

markers() {
  local f
  for f in "$SENTINEL_DIR"/run_*; do
    [[ -f "$f" ]] && printf '%s\n' "$f"
  done
  return 0
}

# Move markers from before this boot to the archive (mv keeps their times).
archive_previous_boot_markers() {
  local boot dest="" f m moved=0
  boot="$(boot_epoch)"
  if [[ -z "$boot" ]]; then
    log "cannot read the boot time; leaving OBS crash markers as they are"
    return 0
  fi
  while IFS= read -r f; do
    [[ -n "$f" ]] || continue
    m="$(mtime_epoch "$f")"
    [[ -n "$m" ]] && (( m < boot )) || continue
    if [[ -z "$dest" ]]; then
      dest="$ARCHIVE_DIR/$(date '+%Y%m%d-%H%M%S')"
      if ! mkdir -p "$dest"; then
        log "cannot create $dest; leaving OBS crash markers as they are"
        return 0
      fi
    fi
    if mv -n "$f" "$dest/"; then
      moved=$((moved + 1))
      log "archived OBS crash marker ${f##*/} (OBS run started $(date -r "$m" '+%Y-%m-%d %H:%M:%S'), before this boot): OBS was open at a power cut or restart, or crashed before it"
    else
      log "could not archive OBS crash marker ${f##*/}; leaving it"
    fi
  done < <(markers)
  (( moved == 0 )) || log "archived $moved OBS crash marker(s) to $dest"
}

obs_count() {
  local n
  n="$({ pgrep -x OBS || pgrep -x obs; } 2>/dev/null | grep -c . || true)"
  printf '%s' "$((n))"
}

# True if log $1 is named for the OBS started at $2 (epoch seconds). OBS names its
# log with the local time it opens it, moments after it starts, and a later clock
# change alters neither.
log_of_start() {
  local name="${1##*/}" named
  named="$(date -j -f '%Y-%m-%d %H-%M-%S' "${name%.txt}" +%s 2>/dev/null || true)"
  [[ -n "$named" ]] && (( named >= $2 - 2 && named <= $2 + 30 ))
}

# The one log proof behind both stops: is the OBS started at $1 at the dialog?
# Its own log must be there, and it and every log written since OBS started must
# show the dialog and nothing past it. The last log by name is not enough: after
# the clock is set back, that can be an earlier run's.
log_proves_dialog() {
  local since=$(($1 - 2)) f m contents own=0
  for f in "$OBS_LOG_DIR"/*.txt; do
    [[ -f "$f" ]] || continue
    m="$(mtime_epoch "$f")"
    [[ -n "$m" ]] || return 1
    if log_of_start "$f" "$1"; then
      (( m < since )) || own=1
    elif (( m < since )); then
      continue
    fi
    contents="$(cat "$f" 2>/dev/null)" || return 1
    [[ "$contents" == *"Crash or unclean shutdown detected"* ]] || return 1
    [[ "$contents" != *"Current Date/Time:"* && "$contents" != *"launch selected"* ]] || return 1
  done
  (( own == 1 ))
}

# The same single process, still proven at the dialog.
still_blocked() {
  local pid="$1" started="$2"
  [[ "$(obs_count)" == 1 && "$(find_obs)" == "$pid" && "$(start_epoch "$pid")" == "$started" ]] || return 1
  log_proves_dialog "$started"
}

# macOS may reopen OBS before this LaunchAgent. Recover only when an old marker
# caused that new process to wait at the dialog. Its own marker is archived only
# after the process exits; any other marker from this boot blocks recovery.
recover_reopened_dialog() {
  local pid="$1" started="$2" boot login now f m old=0 own=0 other=0 i
  boot="$(boot_epoch)"
  login="$(login_epoch)"
  now="$(date +%s)"
  [[ -n "$boot" && -n "$login" && -n "$started" ]] || return 1
  (( now >= login && started >= boot && started <= now )) || return 1
  (( RECOVER == 1 || now - login <= LOGIN_WINDOW_S )) || return 1

  while IFS= read -r f; do
    [[ -n "$f" ]] || continue
    m="$(mtime_epoch "$f")"
    [[ -n "$m" ]] || return 1
    if (( m < boot )); then
      old=$((old + 1))
    elif (( m >= started - 2 && m <= started + 15 )); then
      own=$((own + 1))
    else
      other=$((other + 1))
    fi
  done < <(markers)
  # Cold login: only a preboot marker may explain the dialog. --recover also clears
  # a crash since this boot: the log proof below is the same.
  (( own == 1 )) || return 1
  (( RECOVER == 1 || (old > 0 && other == 0) )) || return 1

  # Check twice so a person choosing Normal Mode while we inspect the log wins.
  for i in 1 2; do
    still_blocked "$pid" "$started" || return 1
    (( i == 2 )) || sleep 2
  done

  log "OBS (pid $pid) is blocked at the Safe Mode dialog; requesting a clean stop"
  kill -TERM "$pid" 2>/dev/null || { alert "could not stop dialog-blocked OBS (pid $pid)"; return 2; }
  for i in 1 2 3 4 5; do
    [[ "$(find_obs)" == "$pid" ]] || break
    sleep 2
  done
  STOPPED_BY="TERM"
  if [[ "$(find_obs)" == "$pid" ]]; then
    # Prove it all again: a person may have answered the dialog during the wait.
    if ! still_blocked "$pid" "$started"; then
      alert "OBS (pid $pid) did not exit after TERM and is no longer proven stuck; leaving it and not starting another copy"
      return 2
    fi
    alert "force quit dialog-blocked OBS (pid $pid) after TERM failed"
    kill -KILL "$pid" 2>/dev/null || { alert "could not force quit OBS (pid $pid)"; return 2; }
    for i in 1 2 3 4 5; do
      [[ "$(find_obs)" == "$pid" ]] || break
      sleep 2
    done
    [[ "$(find_obs)" != "$pid" ]] || { alert "OBS (pid $pid) is still there after a force quit; not starting another copy"; return 2; }
    STOPPED_BY="KILL"
  fi
  # Recheck marker times after exit. A new marker or OBS process means another
  # launch raced us; leave it alone rather than clearing its crash evidence.
  [[ -z "$(find_obs)" ]] || { alert "another OBS process appeared during recovery; not starting a copy"; return 2; }
  while IFS= read -r f; do
    [[ -n "$f" ]] || continue
    m="$(mtime_epoch "$f")"
    [[ -n "$m" ]] || { alert "cannot read OBS marker time during recovery; not starting another copy"; return 2; }
    (( RECOVER == 1 || m < boot || (m >= started - 2 && m <= started + 15) )) || {
      alert "new OBS crash marker appeared during recovery; leaving markers and not starting another copy"
      return 2
    }
  done < <(markers)
  # The process has exited, so both its marker and the preboot marker can be
  # archived. The same archive operation preserves timestamps and provenance.
  archive_previous_boot_markers
  local dest="$ARCHIVE_DIR/$(date '+%Y%m%d-%H%M%S')-reopened"
  while IFS= read -r f; do
    [[ -n "$f" ]] || continue
    m="$(mtime_epoch "$f")"
    [[ -n "$m" ]] && (( RECOVER == 1 || (m >= started - 2 && m <= started + 15) )) || continue
    mkdir -p "$dest" && mv -n "$f" "$dest/" || {
      alert "could not archive reopened OBS marker ${f##*/}; not starting another copy"
      return 2
    }
    log "archived reopened OBS marker ${f##*/} to $dest"
  done < <(markers)
  [[ -z "$(markers)" ]] || { alert "OBS markers remain after recovery; not starting another copy"; return 2; }
  log "dialog-blocked OBS exited and its markers were archived; starting a fresh OBS"
  return 0
}

archive_all_markers() {
  local f dest="$ARCHIVE_DIR/$(date '+%Y%m%d-%H%M%S')-recover"
  while IFS= read -r f; do
    [[ -n "$f" ]] || continue
    if mkdir -p "$dest" && mv -n "$f" "$dest/"; then log "archived OBS crash marker ${f##*/} to $dest"
    else log "could not archive ${f##*/}"; fi
  done < <(markers)
}

# Newest OBS log written at or after $1 (epoch seconds). OBS names its logs
# "YYYY-MM-DD HH-MM-SS.txt", so the last one in C order is the newest, unless the
# clock was set back. For the startup report only, never a reason to stop OBS.
newest_log_since() {
  local f newest="" m
  for f in "$OBS_LOG_DIR"/*.txt; do
    [[ -f "$f" ]] && newest="$f"
  done
  [[ -n "$newest" ]] || return 0
  m="$(mtime_epoch "$newest")"
  [[ -n "$m" ]] && (( m >= $1 )) && printf '%s' "$newest"
  return 0
}

# The log the startup report reads for an OBS already running, started at $1: its
# own by name; with none there, the newest written since it started.
running_obs_log() {
  local f own=""
  for f in "$OBS_LOG_DIR"/*.txt; do
    [[ -f "$f" ]] && log_of_start "$f" "$1" && own="$f"
  done
  if [[ -n "$own" ]]; then printf '%s' "$own"; else newest_log_since "$(($1 - 2))"; fi
}

# Every OBS log with its time and size. A line that was not in an earlier list is a
# log written since, with no clock times compared.
log_list() {
  local f
  for f in "$OBS_LOG_DIR"/*.txt; do
    [[ -f "$f" ]] && { stat -f '%m %z %N' "$f" 2>/dev/null || true; }
  done
  return 0
}

# Newest OBS log, by name, written since the list $1 was taken.
newest_log_after() {
  local line newest=""
  while IFS= read -r line; do
    [[ -z "$line" ]] || grep -qxF -- "$line" <<<"$1" || newest="${line#* * }"
  done < <(log_list)
  printf '%s' "$newest"
}

# Watch OBS's own log for how startup went. Log text only drives this report;
# it is never a reason to stop OBS. Returns 1 after an alert.
# $1 names the OBS; the rest is the command that prints its log file.
#   "Crash or unclean shutdown detected"    the dialog is up (OBSApp.cpp:95)
#   "[Safe Mode] Normal launch selected"    someone chose Run in Normal Mode
#   "[Safe Mode] Safe mode launch selected" someone chose Safe Mode
#   "Current Date/Time:"                    OBSInit ran, past every startup check
watch_startup() {
  local who="$1" waited=0 file="" text
  shift
  while :; do
    file="$("$@")"
    if [[ -n "$file" ]]; then
      text="$(cat "$file" 2>/dev/null || true)"
      if [[ "$text" == *"Safe mode launch selected"* ]]; then
        WATCH_KIND="safe_mode"
        alert "$who was started in Safe Mode by someone at the Mini: obs-websocket is off, so the agent cannot drive it. Quit OBS and reopen it normally. (log ${file##*/})"
        return 1
      fi
      if [[ "$text" == *"Current Date/Time:"* ]]; then
        if [[ "$text" == *"Normal launch selected"* ]]; then
          log "$who got past the Safe Mode dialog: someone chose Run in Normal Mode (log ${file##*/})"
        elif [[ "$text" == *"Crash or unclean shutdown detected"* ]]; then
          log "$who got past its crash dialog (log ${file##*/})"
        else
          log "$who started with no Safe Mode dialog (log ${file##*/})"
        fi
        return 0
      fi
    fi
    (( waited < STARTUP_WAIT_S )) || break
    sleep 2
    waited=$((waited + 2))
  done
  if [[ -z "$file" ]]; then
    alert "$who wrote no startup log within ${STARTUP_WAIT_S} s; check on the Mini that OBS opened"
  elif [[ "$text" == *"Crash or unclean shutdown detected"* ]]; then
    WATCH_KIND="stuck_dialog"
    alert "$who is waiting at the Safe Mode dialog (log ${file##*/}). Someone at the Mini must choose Run in Normal Mode. The launcher does not stop or restart OBS."
  else
    alert "$who has not finished starting after ${STARTUP_WAIT_S} s and shows no Safe Mode dialog in its log (${file##*/}); another OBS prompt may be open"
  fi
  return 1
}

take_lock || { log "another launcher run is busy; nothing done"; exit 3; }

obs_pid="$(find_obs)"
if [[ -n "$obs_pid" ]]; then
  # A person may have opened it, or macOS may have reopened it; it may be
  # recording. Stop it only if recover_reopened_dialog proves the cold-login
  # dialog case; otherwise report how its startup went and leave it alone.
  log "OBS already running (pid $obs_pid), checking startup: $(ps -o args= -p "$obs_pid" 2>/dev/null || true)"
  obs_start="$(start_epoch "$obs_pid")"
  if recover_reopened_dialog "$obs_pid" "$obs_start"; then
    : # Continue to the single launch below.
  else
    recovery_status=$?
    (( recovery_status == 1 )) || { write_state stuck_dialog; exit 1; }
    watch_startup "OBS (pid $obs_pid)" running_obs_log "${obs_start:-$(date +%s)}" || { write_state "$WATCH_KIND"; exit 1; }
    write_state already_ready
    exit 0
  fi
fi

now="$(date +%s)"
login_start="$(login_epoch)"
cold=0
[[ -z "$login_start" ]] || (( now - login_start > LOGIN_WINDOW_S )) || cold=1
if (( RECOVER == 1 )); then
  # OBS is not running, so no marker belongs to a live process.
  archive_all_markers
  why="could not be archived"
elif (( cold == 1 )); then
  archive_previous_boot_markers
  why="written since this boot: OBS crashed or was force-quit since the Mini started"
else
  log "not a cold login (${login_start:+$((now - login_start)) s after login; }launcher reloaded or login time unknown); leaving OBS crash markers as they are"
  why="not a cold login"
fi

remaining="$(markers | wc -l | tr -d ' ')"
if (( remaining > 0 )); then
  log "leaving $remaining OBS crash marker(s) in $SENTINEL_DIR ($why), so OBS will show its Safe Mode dialog"
fi

(( cold == 0 || RECOVER == 1 )) || wait_for_audio
# Someone may have opened OBS while we waited.
[[ -z "$(find_obs)" ]] || { log "OBS appeared while waiting; not opening a second copy"; write_state ""; exit 0; }

# Not a launch time: a clock set back after it would hide this OBS's own log.
logs_before="$(log_list)"
launched=""
for obs_app in "/Applications/OBS.app" "$HOME/Applications/OBS.app"; do
  if [[ -d "$obs_app" ]]; then
    log "starting OBS ($obs_app)"
    open "$obs_app" || { alert "could not open $obs_app"; exit 1; }
    launched=1
    break
  fi
done
# Let Launch Services resolve non-standard installations registered as OBS.
if [[ -z "$launched" ]] && open -Ra OBS >/dev/null 2>&1; then
  log "starting OBS (Launch Services)"
  open -a OBS || { alert "could not open OBS"; exit 1; }
  launched=1
fi
if [[ -z "$launched" ]]; then
  alert "OBS.app was not found"
  write_state not_found
  exit 1
fi

watch_startup "OBS" newest_log_after "$logs_before" || { write_state "$WATCH_KIND"; exit 1; }
case "$STOPPED_BY" in
  KILL) write_state force_quit_recovered ;;
  TERM) write_state recovered ;;
  *) write_state started ;;
esac
