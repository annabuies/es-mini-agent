#!/bin/bash
# ES Mac mini starter: one line installs or updates the studio Mac mini.
#
#   update an existing Mini:
#     curl -fsSL https://evrybdystudios.com/install/mini | bash
#   brand-new Mini (Anna gives you a setup code for that room):
#     curl -fsSL https://evrybdystudios.com/install/mini | bash -s -- --code
#     (it asks for the code; you can also put it after --code)
#
# Run it in Terminal on the Mini itself, not over SSH.
#
# What it does, in order:
#   1. preflight   macOS, Apple silicon, not sudo, a terminal to answer in
#   2. installer   downloads install.sh from this release and checks its SHA-256
#   3. setup code  (new Mini only) trades the code once for the room's settings over HTTPS
#   4. questions   (new Mini only) asks for the OBS folder and the passwords that only
#                  exist in the room
#   5. install     runs install.sh (pinned release, backup, readback, automatic rollback)
#   6. relay       installs the preview relay when its certificate is waiting
#   7. report      one summary at the end
#
# Options:
#   --code [XXXX-XXXX]  setup code for a brand-new Mini (asked for when left out)
#   --dry-run           check everything, change nothing, use no setup code
#   --no-relay          skip the preview relay
#   --rollback [dir]    put the previous agent back (passed to install.sh)
#   --help              this text
#
# Exit codes: 0 done; 1 stopped, nothing changed; 2 agent install failed (rolled back
# when there was something to roll back to); 3 agent done, preview relay failed (the
# agent is not affected).
#
# It never prints a password, key or code. The settings file it writes is mode 600 in a
# private temp folder and is deleted on every exit. bash 3.2 safe.
#
# Everything is inside main(), called on the last line: if the download is cut short,
# bash runs nothing.

# ---------- stamped by scripts/build-mini-package.sh (do not edit by hand) ----------
ES_BOOT_VERSION="__ES_BOOT_VERSION__"
ES_BOOT_COMMIT="__ES_BOOT_COMMIT__"
ES_BOOT_TAR_SHA256="__ES_BOOT_TAR_SHA256__"
ES_BOOT_INSTALLER_SHA256="__ES_BOOT_INSTALLER_SHA256__"
ES_BOOT_RELAY_SHA256="__ES_BOOT_RELAY_SHA256__"
# ---------- end stamped block ----------

BOOT_REPO_URL="https://github.com/annabuies/es-mini-agent"
BOOT_API="https://api.evrybdystudios.com"
# Setup code: 8 characters from this alphabet (no 0 O 1 I L), shown as XXXX-XXXX.
BOOT_CODE_RE='^[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}$'
# The only setting names a setup code may bring (same list as es-os-app api/mini-enroll.js
# SETTINGS_ALLOW). Anything else is refused, so even a wrong answer from the cloud can
# never set NODE_OPTIONS, PATH or any other key in the agent's plist.
BOOT_CLOUD_KEYS=" BUILDING_ID RECORD_CONTROL_KEY OBS_SOURCES UPLOAD_CONFIRMED_WEBHOOK_URL S3_ACCESS_KEY_ID S3_SECRET_ACCESS_KEY S3_BUCKET S3_REGION "

# >>> fleet-release/1 version order (same block in bootstrap.sh; tests check they match) >>>
# A release version is YYYY.MM.DD-N (real date, N = 1-4 digits, no leading zero). Order is
# (date, N) numerically, never string order. Anything else is not comparable.
es_ver_key() {   # es_ver_key <version> -> 16-digit sortable key on stdout, or return 1
  local v="${1:-}" y m d n dim
  [[ "$v" =~ ^([0-9]{4})\.([0-9]{2})\.([0-9]{2})-([1-9][0-9]{0,3})$ ]] || return 1
  y=$((10#${BASH_REMATCH[1]})); m=$((10#${BASH_REMATCH[2]})); d=$((10#${BASH_REMATCH[3]})); n=$((10#${BASH_REMATCH[4]}))
  [ "$y" -ge 2020 ] && [ "$y" -le 2099 ] && [ "$m" -ge 1 ] && [ "$m" -le 12 ] && [ "$d" -ge 1 ] || return 1
  case "$m" in
    4|6|9|11) dim=30 ;;
    2) dim=28; if [ $((y % 4)) -eq 0 ] && { [ $((y % 100)) -ne 0 ] || [ $((y % 400)) -eq 0 ]; }; then dim=29; fi ;;
    *) dim=31 ;;
  esac
  [ "$d" -le "$dim" ] || return 1
  printf '%04d%02d%02d%04d' "$y" "$m" "$d" "$n"
}
es_ver_cmp() {   # es_ver_cmp <a> <b> -> -1 | 0 | 1 on stdout, or return 1 (not comparable)
  local a b
  a="$(es_ver_key "${1:-}")" || return 1
  b="$(es_ver_key "${2:-}")" || return 1
  if [ "$a" = "$b" ]; then echo 0; elif [[ "$a" < "$b" ]]; then echo -1; else echo 1; fi
}
# <<< fleet-release/1 version order <<<

boot_usage() {
  cat <<'EOF'
ES Mac mini starter

  update an existing Mini:
    curl -fsSL https://evrybdystudios.com/install/mini | bash
  brand-new Mini (Anna gives you a setup code for that room):
    curl -fsSL https://evrybdystudios.com/install/mini | bash -s -- --code

Options:
  --code [XXXX-XXXX]  setup code for a brand-new Mini (asked for when left out)
  --dry-run           check everything, change nothing, use no setup code
  --no-relay          skip the preview relay
  --rollback [dir]    put the previous agent back
  --help              this text

Run it in Terminal on the Mini itself, not over SSH.
EOF
}

main() {
  set -euo pipefail
  umask 077
  # shasum is Perl: an unsupported inherited locale (LANG=C.UTF-8 over SSH) makes it panic.
  export LC_ALL=C LANG=C

  local BOLD="" RED="" GRN="" YLW="" CYA="" RST=""
  if [ -t 2 ]; then BOLD=$'\033[1m'; RED=$'\033[31m'; GRN=$'\033[32m'; YLW=$'\033[33m'; CYA=$'\033[36m'; RST=$'\033[0m'; fi

  # Test hooks: only honoured with ES_BOOT_TEST=1 (the test suite). Never set on a Mini.
  local TTY_IN=/dev/tty SKIP_ARCH=0
  if [ "${ES_BOOT_TEST:-}" = "1" ]; then
    TTY_IN="${ES_BOOT_TTY:-/dev/tty}"
    BOOT_API="${ES_BOOT_API:-$BOOT_API}"
    SKIP_ARCH=1
  fi

  local CODE="" CODE_ASK=0 DRY=0 NO_RELAY=0 ROLLBACK=0 ROLLBACK_DIR=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --code)
        if [ $# -gt 1 ] && [ "${2#--}" = "$2" ]; then CODE="$2"; shift; else CODE_ASK=1; fi ;;
      --code=*) CODE="${1#--code=}"; [ -n "$CODE" ] || CODE_ASK=1 ;;
      --dry-run) DRY=1 ;;
      --no-relay) NO_RELAY=1 ;;
      --rollback)
        ROLLBACK=1
        if [ $# -gt 1 ] && [ "${2#--}" = "$2" ]; then ROLLBACK_DIR="$2"; shift; fi ;;
      -h|--help) boot_usage; return 0 ;;
      *) boot_usage >&2; printf '\n%s[error]%s unknown option: %s\n' "$RED" "$RST" "$1" >&2; return 1 ;;
    esac
    shift
  done

  # ---------- output ----------
  info() { printf '%s[es-start]%s %s\n' "$CYA" "$RST" "$*"; }
  ok()   { printf '%s[ok]%s %s\n' "$GRN" "$RST" "$*"; }
  warn() { printf '%s[warn]%s %s\n' "$YLW" "$RST" "$*"; }
  stop() {
    printf '%s[error]%s %s\n' "$RED" "$RST" "$*" >&2
    printf '\n%s%sSTOPPED: nothing was changed.%s\n' "$RED" "$BOLD" "$RST" >&2
    exit 1
  }

  # ---------- private temp folder, removed on every exit ----------
  local WORK HIDDEN=0
  WORK="$(mktemp -d "${TMPDIR:-/tmp}/es-mini-start.XXXXXX")"
  chmod 700 "$WORK"
  # shellcheck disable=SC2329  # used by the traps
  boot_cleanup() {
    if [ "$HIDDEN" = 1 ]; then stty echo < "$TTY_IN" 2>/dev/null || true; HIDDEN=0; fi
    rm -rf "$WORK"
  }
  trap boot_cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  trap 'exit 129' HUP

  info "ES Mac mini starter, release ${ES_BOOT_VERSION} (commit ${ES_BOOT_COMMIT:0:7})"

  # ---------- stamped values ----------
  case "$ES_BOOT_VERSION$ES_BOOT_COMMIT$ES_BOOT_TAR_SHA256$ES_BOOT_INSTALLER_SHA256$ES_BOOT_RELAY_SHA256" in
    *__*) stop "this starter script is not stamped with a release. Use the line Anna sends (https://evrybdystudios.com/install/mini)." ;;
  esac
  [[ "$ES_BOOT_VERSION" =~ ^[0-9A-Za-z][0-9A-Za-z.-]*$ ]] || stop "stamped version looks wrong"
  [[ "$ES_BOOT_COMMIT" =~ ^[0-9a-f]{40}$ ]] || stop "stamped commit looks wrong"
  [[ "$ES_BOOT_TAR_SHA256" =~ ^[0-9a-f]{64}$ ]] || stop "stamped package hash looks wrong"
  [[ "$ES_BOOT_INSTALLER_SHA256" =~ ^[0-9a-f]{64}$ ]] || stop "stamped installer hash looks wrong"
  [[ "$ES_BOOT_RELAY_SHA256" =~ ^([0-9a-f]{64}|none)$ ]] || stop "stamped relay hash looks wrong"
  local REL="$BOOT_REPO_URL/releases/download/v$ES_BOOT_VERSION/"

  # ---------- 1. preflight ----------
  [ "$(uname -s)" = Darwin ] || stop "this is for macOS only"
  [ "$SKIP_ARCH" = 1 ] || [ "$(uname -m)" = arm64 ] || stop "this Mini is not Apple silicon (arm64)"
  [ "$(id -u)" -ne 0 ] || stop "do not run with sudo. Run it as the Mini's own user in Terminal."
  local t
  for t in curl shasum plutil tar mktemp; do command -v "$t" >/dev/null 2>&1 || stop "missing tool: $t"; done
  # The installer asks for "yes" on the terminal. Under curl | bash, stdin is the script.
  { : < "$TTY_IN"; } 2>/dev/null || stop "no terminal to answer in. Open Terminal on the Mini and paste the line there."

  local PL="$HOME/Library/LaunchAgents/com.es.mini-agent.plist" FRESH=1
  [ -f "$PL" ] && FRESH=0
  local MODE
  if [ "$ROLLBACK" = 1 ]; then MODE=rollback
  elif [ "$FRESH" = 0 ]; then MODE=update
  else MODE=new; fi

  if [ "$ROLLBACK" = 1 ] && { [ -n "$CODE" ] || [ "$CODE_ASK" = 1 ]; }; then stop "--rollback and --code do not go together"; fi
  if [ "$MODE" = update ] && { [ -n "$CODE" ] || [ "$CODE_ASK" = 1 ]; }; then
    stop "this Mini is already set up (it has the ES agent). A setup code is only for a brand-new Mini. To update, run the line without --code."
  fi
  if [ "$MODE" = new ] && [ "$DRY" = 0 ] && [ -z "$CODE" ] && [ "$CODE_ASK" = 0 ]; then
    stop "this Mini has no ES agent yet. A brand-new Mini needs a setup code for its room: ask Anna, then run the line with --code at the end."
  fi
  ok "preflight: macOS, $( [ "$SKIP_ARCH" = 1 ] && echo test || uname -m ), user $(id -un), terminal ok, mode: $MODE$( [ "$DRY" = 1 ] && echo ' (dry run)')"

  # ---------- 1b. version order (fleet-release/1) ----------
  # This starter is stamped with ONE release. On a Mini that already runs a NEWER agent
  # (the link or the registry is out of date) it stops here, before anything is downloaded.
  # install.sh checks the same rule again from the agent's own answer.
  es_ver_key "$ES_BOOT_VERSION" >/dev/null || stop "stamped version $ES_BOOT_VERSION is not a release version (YYYY.MM.DD-N)"
  if [ "$MODE" = update ]; then
    local live_wd="" live_v="" ord=""
    live_wd="$(/usr/libexec/PlistBuddy -c 'Print :WorkingDirectory' "$PL" 2>/dev/null || true)"
    if [ -n "$live_wd" ] && [ -r "$live_wd/server.js" ]; then
      live_v="$(sed -n "s/^const AGENT_VERSION = '\([^']*\)';.*/\1/p" "$live_wd/server.js" 2>/dev/null | head -1 || true)"
    fi
    if [ -z "$live_v" ]; then
      info "version order: the running agent's version is not readable here; install.sh checks it from the agent"
    else
      ord="$(es_ver_cmp "$ES_BOOT_VERSION" "$live_v")" || stop "cannot compare this release ($ES_BOOT_VERSION) with the agent on this Mini ($live_v). Tell Anna."
      case "$ord" in
        -1) stop "DOWNGRADE REFUSED: this Mini runs agent $live_v, which is NEWER than this starter's release $ES_BOOT_VERSION. The link is out of date; tell Anna." ;;
        0) ok "version order: this Mini already runs $live_v (install.sh checks the commit)" ;;
        1) ok "version order: upgrade $live_v -> $ES_BOOT_VERSION" ;;
      esac
    fi
  fi

  # ---------- 2. installer, pinned by hash ----------
  info "downloading install.sh from release v$ES_BOOT_VERSION"
  curl -fsSL --retry 2 --max-time 120 -o "$WORK/install.sh" "${REL}install.sh" </dev/null \
    || stop "download failed: ${REL}install.sh (check the internet connection)"
  local got
  got="$(shasum -a 256 "$WORK/install.sh" | cut -d' ' -f1)"
  [ "$got" = "$ES_BOOT_INSTALLER_SHA256" ] \
    || stop "install.sh SHA-256 MISMATCH: expected $ES_BOOT_INSTALLER_SHA256, got $got. Do not continue; tell Anna."
  ok "install.sh SHA-256 matches the release"

  # ---------- 3. setup code (new Mini) ----------
  local CFG="$WORK/settings.env" BUILDING="" CODE_USED="not used" ASKED=""
  : > "$CFG"; chmod 600 "$CFG"
  exec 3< "$TTY_IN"
  if [ "$MODE" = new ] && [ "$DRY" = 0 ]; then
    if [ -z "$CODE" ]; then
      printf '%sSetup code from Anna (XXXX-XXXX): %s' "$BOLD" "$RST" >&2
      IFS= read -r CODE <&3 || true
      printf '\n' >&2
    fi
    # Normalise like the server: upper case, no spaces, dash after 4 characters.
    CODE="$(printf '%s' "$CODE" | tr 'a-z' 'A-Z' | tr -d ' \t\r\n')"
    case "$CODE" in ????????) CODE="${CODE:0:4}-${CODE:4:4}" ;; esac
    [[ "$CODE" =~ $BOOT_CODE_RE ]] || stop "that does not look like a setup code (8 letters and digits, like K7QP-4M2X)"

    info "trading the setup code for this room's settings (over HTTPS)"
    local code_http="000"
    # The code goes in the request body through stdin: never in the URL or on a command line.
    code_http="$(printf '{"code":"%s"}' "$CODE" | curl -sS --max-time 30 -X POST \
      -H 'Content-Type: application/json' --data-binary @- \
      -o "$WORK/enroll.json" -w '%{http_code}' "$BOOT_API/api/mini-enroll" 2>/dev/null)" || code_http="000"
    CODE=""
    case "$code_http" in
      200) ;;
      404) stop "this setup code is not valid: wrong, already used, or expired. Ask Anna for a new one." ;;
      429) stop "too many tries from this network. Wait a minute, then run the line again." ;;
      503) stop "the cloud is not ready for this room yet, so the code was NOT used. Tell Anna; run the line again when she says." ;;
      000) stop "could not reach $BOOT_API (check the internet connection, or ask the property's IT to allow it)" ;;
      *)   stop "setup code exchange failed (HTTP $code_http). The code may still be valid; tell Anna." ;;
    esac
    [ "$(plutil -type settings "$WORK/enroll.json" 2>/dev/null)" = dictionary ] || stop "the cloud's answer has no settings (tell Anna)"
    BUILDING="$(plutil -extract building_id raw -o - "$WORK/enroll.json" 2>/dev/null)" || BUILDING=""
    [[ "$BUILDING" =~ ^[a-z0-9][a-z0-9-]*$ ]] || stop "the cloud's answer has no valid building id (tell Anna)"
    local keys k v n=0
    keys="$(plutil -extract settings raw -o - "$WORK/enroll.json")"
    for k in $keys; do
      [[ "$k" =~ ^[A-Z_][A-Z0-9_]*$ ]] || stop "the cloud's answer has a bad setting name (tell Anna)"
      case "$BOOT_CLOUD_KEYS" in *" $k "*) ;; *) stop "the cloud's answer has an unexpected setting $k (tell Anna)" ;; esac
      [ "$(plutil -type "settings.$k" "$WORK/enroll.json")" = string ] || stop "setting $k is not text (tell Anna)"
      v="$(plutil -extract "settings.$k" raw -o - "$WORK/enroll.json")"
      case "$v" in *$'\n'*|*$'\r'*) stop "setting $k has a line break (tell Anna)" ;; esac
      printf '%s=%s\n' "$k" "$v" >> "$CFG"
      n=$((n + 1))
    done
    v=""
    rm -f "$WORK/enroll.json"
    grep '^BUILDING_ID=' "$CFG" >/dev/null || stop "the cloud's answer has no BUILDING_ID (tell Anna)"
    grep '^RECORD_CONTROL_KEY=.' "$CFG" >/dev/null || stop "the cloud's answer has no RECORD_CONTROL_KEY (tell Anna)"
    [ "$(sed -n 's/^BUILDING_ID=//p' "$CFG")" = "$BUILDING" ] || stop "the cloud's answer names two different buildings (tell Anna)"
    CODE_USED="used for building $BUILDING"
    ok "setup code accepted: building $BUILDING, $n settings (names: $(cut -d= -f1 "$CFG" | tr '\n' ' '))"

    # ---------- 4. room-local passwords (new Mini, hidden input) ----------
    ask_line() {   # ask_line <KEY> <prompt> <hidden 0|1> [default]; empty answer = default, or key left out
      local key="$1" prompt="$2" hide="$3" def="${4:-}" ans=""
      grep "^$key=" "$CFG" >/dev/null && return 0
      printf '%s%s%s ' "$BOLD" "$prompt" "$RST" >&2
      if [ "$hide" = 1 ]; then stty -echo < "$TTY_IN" 2>/dev/null || true; HIDDEN=1; fi
      IFS= read -r ans <&3 || true
      if [ "$hide" = 1 ]; then stty echo < "$TTY_IN" 2>/dev/null || true; HIDDEN=0; printf '\n' >&2; fi
      ans="${ans%$'\r'}"
      if [ -n "$ans" ]; then
        printf '%s=%s\n' "$key" "$ans" >> "$CFG"
        ASKED="$ASKED $key"
      elif [ -n "$def" ]; then
        printf '%s=%s\n' "$key" "$def" >> "$CFG"
      fi
      ans=""
    }
    printf '\n%sRoom settings.%s They stay on this Mini. Typing is hidden for passwords. Press Return to skip one.\n' "$BOLD" "$RST" >&2
    # Where OBS Source Record writes its per-camera folders (SETUP-MAC-MINI.md); not secret.
    ask_line OBS_RECORD_DIR "Folder OBS records into (Return = $HOME/es-mini-recordings):" 0 "$HOME/es-mini-recordings"
    ask_line OBS_WS_PASSWORD "OBS WebSocket password (OBS > Tools > WebSocket Server Settings):" 1
    ask_line PTZ_HTTP_USER "Camera web login user name (often admin):" 0
    if grep '^PTZ_HTTP_USER=' "$CFG" >/dev/null; then ask_line PTZ_HTTP_PASS "Camera web login password:" 1; fi
    local strip=""
    printf '%sPower strip: did it pass bench Form 4? Type yes to set it up now, or press Return to skip:%s ' "$BOLD" "$RST" >&2
    IFS= read -r strip <&3 || true
    if [ "${strip%$'\r'}" = yes ]; then
      ask_line POWER_STRIP_URL "Power strip address (like http://192.168.1.40):" 0
      ask_line POWER_STRIP_USER "Power strip user name:" 0
      ask_line POWER_STRIP_PASS "Power strip password:" 1
    fi
  elif [ "$MODE" = new ]; then
    # Dry run on a new Mini: no code is used. Placeholders let install.sh check its plan;
    # a dry run writes nothing, so they never reach a plist.
    printf 'BUILDING_ID=dry-run\nRECORD_CONTROL_KEY=dry-run-placeholder\n' > "$CFG"
    info "dry run: no setup code used"
  fi
  exec 3<&-

  # ---------- 5. install.sh ----------
  local args=() rc=0 RESULT
  if [ "$ROLLBACK" = 1 ]; then
    args=(--rollback); [ -z "$ROLLBACK_DIR" ] || args=(--rollback "$ROLLBACK_DIR")
  else
    [ "$DRY" = 0 ] || args=(--dry-run)
    [ "$FRESH" = 0 ] || args=(${args[@]+"${args[@]}"} --obs-launcher)
  fi
  info "running install.sh ${args[*]:-}"
  set +e
  if [ -s "$CFG" ]; then
    ES_MINI_VERSION="$ES_BOOT_VERSION" ES_MINI_COMMIT="$ES_BOOT_COMMIT" ES_MINI_TAR_SHA256="$ES_BOOT_TAR_SHA256" \
      ES_MINI_CONFIG="$CFG" /bin/bash "$WORK/install.sh" ${args[@]+"${args[@]}"} </dev/null 2>&1 | tee "$WORK/install.log"
  else
    ES_MINI_VERSION="$ES_BOOT_VERSION" ES_MINI_COMMIT="$ES_BOOT_COMMIT" ES_MINI_TAR_SHA256="$ES_BOOT_TAR_SHA256" \
      /bin/bash "$WORK/install.sh" ${args[@]+"${args[@]}"} </dev/null 2>&1 | tee "$WORK/install.log"
  fi
  rc="${PIPESTATUS[0]}"
  set -e
  rm -f "$CFG"

  local log="$WORK/install.log"
  if [ "$rc" = 0 ]; then
    if grep -F 'ALREADY INSTALLED' "$log" >/dev/null; then RESULT="ALREADY INSTALLED (no change)"
    elif grep -F 'DRY RUN: nothing was written' "$log" >/dev/null; then RESULT="DRY RUN (nothing changed)"
    elif grep -F 'result: ROLLED BACK' "$log" >/dev/null; then RESULT="ROLLED BACK"
    elif grep -F 'result: SUCCESS' "$log" >/dev/null; then RESULT="SUCCESS"
    else RESULT="DONE (exit 0)"; fi
  elif grep -F 'FAILURE, ROLLED BACK' "$log" >/dev/null; then RESULT="FAILED, ROLLED BACK"
  elif grep -F 'automatic rollback did not read back' "$log" >/dev/null; then RESULT="FAILED, ROLLBACK DID NOT READ BACK"
  elif grep -F 'fresh install did not read back' "$log" >/dev/null; then RESULT="FAILED (new Mini, nothing to roll back to)"
  elif grep -F 'DOWNGRADE REFUSED' "$log" >/dev/null; then RESULT="STOPPED: DOWNGRADE REFUSED (nothing changed)"
  else RESULT="STOPPED (nothing changed)"; fi

  # ---------- 6. preview relay ----------
  local RELAY="skipped" RELAY_RC=0
  local INBOX="$HOME/es-preview-certs-inbox" RELAY_PL="$HOME/Library/LaunchAgents/com.es.preview-relay.plist"
  local crts=() c host="" room=""
  if [ "$NO_RELAY" = 1 ]; then RELAY="skipped (--no-relay)"
  elif [ "$ROLLBACK" = 1 ]; then RELAY="skipped (rollback)"
  else
    case "$RESULT" in SUCCESS|ALREADY*|DRY*|DONE*) RELAY="" ;; *) RELAY="skipped (the agent install did not finish)" ;; esac
  fi
  if [ -z "$RELAY" ]; then
    if [ -d "$INBOX" ]; then
      for c in "$INBOX"/*.crt; do
        [ -f "$c" ] && [ -f "${c%.crt}.key" ] && crts=(${crts[@]+"${crts[@]}"} "$c")
      done
    fi
    if [ "${#crts[@]}" -eq 0 ]; then
      if [ -f "$RELAY_PL" ]; then RELAY="already installed, unchanged (no new certificate)"; else RELAY="skipped (no certificate yet)"; fi
    elif [ "${#crts[@]}" -gt 1 ]; then RELAY="skipped (more than one certificate in $INBOX; tell Anna)"
    elif [ "$ES_BOOT_RELAY_SHA256" = none ]; then RELAY="skipped (this release has no relay kit)"
    else
      host="$(basename "${crts[0]}" .crt)"
      if [ -n "$BUILDING" ]; then room="$BUILDING"
      else room="$(/usr/libexec/PlistBuddy -c 'Print :EnvironmentVariables:BUILDING_ID' "$PL" 2>/dev/null || true)"; fi
      if ! [[ "$host" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$ ]]; then RELAY="skipped (certificate file name is not a host name; tell Anna)"
      elif ! [[ "$room" =~ ^[a-z0-9][a-z0-9-]*$ ]]; then RELAY="skipped (no BUILDING_ID for the relay room; tell Anna)"
      fi
    fi
  fi
  if [ -z "$RELAY" ]; then
    info "preview relay: certificate for $host found; installing the relay for room $room"
    local KIT="$HOME/es-mini-agent-runtimes/relay-kit-$ES_BOOT_VERSION" ktar="$WORK/relay-kit-$ES_BOOT_VERSION.tar" e
    set +e
    (
      set -e
      curl -fsSL --retry 2 --max-time 120 -o "$ktar" "${REL}relay-kit-$ES_BOOT_VERSION.tar" </dev/null || { echo "relay kit download failed" >&2; exit 1; }
      [ "$(shasum -a 256 "$ktar" | cut -d' ' -f1)" = "$ES_BOOT_RELAY_SHA256" ] || { echo "relay kit SHA-256 mismatch" >&2; exit 1; }
      while IFS= read -r e; do
        case "$e" in
          scripts/|relay/|scripts/install-preview-relay.sh|relay/mediamtx.yml|relay/com.es.preview-relay.plist) ;;
          *) echo "unexpected entry in the relay kit: $e" >&2; exit 1 ;;
        esac
      done < <(tar -tf "$ktar")
      rm -rf "$KIT.new"; mkdir -p "$KIT.new"
      tar -xf "$ktar" -C "$KIT.new"
      rm -rf "$KIT"; mv "$KIT.new" "$KIT"
    )
    RELAY_RC=$?
    if [ "$RELAY_RC" = 0 ]; then
      local rargs=(); [ "$DRY" = 0 ] || rargs=(--dry-run)
      ES_RELAY_HOST="$host" ES_RELAY_ROOM="$room" ES_RELAY_SRC="$KIT/relay" \
        /bin/bash "$KIT/scripts/install-preview-relay.sh" ${rargs[@]+"${rargs[@]}"} </dev/null 2>&1 | tee "$WORK/relay.log"
      RELAY_RC="${PIPESTATUS[0]}"
    fi
    set -e
    if [ "$RELAY_RC" = 0 ]; then
      if [ "$DRY" = 1 ]; then RELAY="DRY RUN ok ($host)"; else RELAY="SUCCESS ($host, room $room)"; fi
    else
      RELAY="FAILED (the agent is not affected; send Anna this window)"
    fi
  fi

  # ---------- 7. report ----------
  local EXIT=0 SUMMARY
  case "$RESULT" in
    SUCCESS|ALREADY*|DRY*|DONE*|ROLLED\ BACK) EXIT=0 ;;
    STOPPED*) EXIT=1 ;;
    *) EXIT=2 ;;
  esac
  [ "$EXIT" != 0 ] || [ "$RELAY_RC" = 0 ] || EXIT=3
  case "$EXIT" in
    0) SUMMARY="${GRN}${BOLD}DONE${RST}: agent $RESULT; preview relay $RELAY" ;;
    1) SUMMARY="${RED}${BOLD}STOPPED${RST}: nothing was changed. Read the [error] line above, fix it, run the same line again." ;;
    2) SUMMARY="${RED}${BOLD}INSTALL FAILED${RST}: agent $RESULT. Send Anna this whole window." ;;
    3) SUMMARY="${YLW}${BOLD}AGENT DONE, RELAY FAILED${RST}: the agent is fine ($RESULT). Send Anna this whole window." ;;
  esac
  cat <<EOF

===== ES MINI STARTER REPORT =====
starter release: $ES_BOOT_VERSION  commit: $ES_BOOT_COMMIT
mode: $MODE$( [ "$DRY" = 1 ] && echo ' (dry run)')
setup code: $CODE_USED
room values typed (names only):${ASKED:- none}
agent: $RESULT
preview relay: $RELAY
time (UTC): $(date -u +%Y-%m-%dT%H:%M:%SZ)
==================================
EOF
  printf '%s\n' "$SUMMARY"
  [ "$EXIT" = 1 ] || printf 'Send Anna everything from the ===== ES MINI INSTALL REPORT ===== line to the end.\n'
  exit "$EXIT"
}

main "$@"
