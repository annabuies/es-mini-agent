#!/bin/bash
# ES Mac mini starter: one line installs or updates the studio Mac mini.
#
#   update an existing Mini:
#     curl -fsSL https://evrybdystudios.com/install/mini | bash
#   brand-new Mini (Anna gives you a setup code for that room):
#     curl -fsSL https://evrybdystudios.com/install/mini | bash -s -- --code
#     (it asks for the code; you can also put it after --code)
#   what this Mac has and lacks (changes nothing):
#     curl -fsSL https://evrybdystudios.com/install/mini | bash -s -- --check
#   put the storage settings in (Anna sends the file; no setup code needed):
#     curl -fsSL https://evrybdystudios.com/install/mini | bash -s -- --storage ~/Downloads/es-r2.env
#
# Run it in Terminal on the Mini itself, not over SSH.
#
# What it does, in order:
#   1. preflight   macOS, Apple silicon, not sudo, a terminal to answer in
#   2. prep        (new Mini only) installs what is missing: Homebrew, Node 22 or higher,
#                  ffmpeg, the OBS app, and "start again after a power cut". Asks for the
#                  Mac password once. Prints one ok/warn/missing line per need. Stops there,
#                  with the by-hand steps, when OBS's own setup is missing (its two plugins,
#                  the NDI runtime, WebSocket on 4455). Each step is skipped when already done.
#   3. installer   downloads install.sh from this release and checks its SHA-256
#   4. setup code  (new Mini only) trades the code once for the room's settings over HTTPS
#   5. questions   (new Mini only) asks for the OBS folder and the passwords that only
#                  exist in the room
#   6. install     runs install.sh (pinned release, backup, readback, automatic rollback)
#   7. relay       installs the preview relay when its certificate is waiting
#   8. report      one summary at the end
#
# Options:
#   --code [XXXX-XXXX]  setup code for a brand-new Mini (asked for when left out)
#   --storage <file>    storage settings from Anna (Cloudflare R2); they win over the cloud's
#   --list-obs-backups  the saved OBS settings on this Mini (changes nothing)
#   --restore-obs [dir] put saved OBS settings back (OBS closed; passed to install.sh)
#   --check             print what this Mac has and lacks, change nothing, then stop
#   --dry-run           check everything, change nothing, use no setup code
#   --no-relay          skip the preview relay
#   --allow-older       install even when the Mini runs a newer agent (only when Anna says so)
#   --rollback [dir]    put the previous agent back (passed to install.sh)
#   --help              this text
#
# Exit codes: 0 done; 1 stopped before the agent was installed (the last lines say what the
# prep had already installed, if anything); 2 agent install failed (rolled back when there
# was something to roll back to); 3 agent done, preview relay failed (the agent is not
# affected); 4 OBS still needs its setup by hand (agent not installed, setup code not used).
# With --check: 0 nothing missing, 1 something missing.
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
# The one download the release does not pin: Homebrew's installer, from the address brew.sh gives.
BOOT_BREW_INSTALLER="https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh"
# Setup code: 8 characters from this alphabet (no 0 O 1 I L), shown as XXXX-XXXX.
BOOT_CODE_RE='^[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}$'
# The only setting names a setup code may bring (same list as es-os-app api/mini-enroll.js
# SETTINGS_ALLOW, plus S3_ENDPOINT, which the cloud sends only to a starter that asks for it).
# Anything else is refused, so even a wrong answer from the cloud can never set NODE_OPTIONS,
# PATH or any other key in the agent's plist.
BOOT_CLOUD_KEYS=" BUILDING_ID RECORD_CONTROL_KEY OBS_SOURCES UPLOAD_CONFIRMED_WEBHOOK_URL S3_ACCESS_KEY_ID S3_SECRET_ACCESS_KEY S3_BUCKET S3_REGION S3_ENDPOINT "
# What a --storage file may set, and what it replaces from the cloud's answer.
BOOT_STORAGE_KEYS=" S3_ENDPOINT S3_BUCKET S3_REGION S3_ACCESS_KEY_ID S3_SECRET_ACCESS_KEY AWS_ROLE_ARN "

boot_usage() {
  cat <<'EOF'
ES Mac mini starter

  update an existing Mini:
    curl -fsSL https://evrybdystudios.com/install/mini | bash
  brand-new Mini (Anna gives you a setup code for that room):
    curl -fsSL https://evrybdystudios.com/install/mini | bash -s -- --code
  what this Mac has and lacks (changes nothing):
    curl -fsSL https://evrybdystudios.com/install/mini | bash -s -- --check

Options:
  --code [XXXX-XXXX]  setup code for a brand-new Mini (asked for when left out)
  --storage <file>    storage settings from Anna (Cloudflare R2); no setup code needed
  --remote-login <account>   set up remote access: the account Anna signs in with
  --remote-tailnet <name>    with --remote-login: accept only this Tailscale network
  --list-obs-backups  the saved OBS settings on this Mini (changes nothing)
  --restore-obs [dir] put saved OBS settings back (quit OBS first)
  --check             print what this Mac has and lacks, change nothing, then stop
  --dry-run           check everything, change nothing, use no setup code
  --no-relay          skip the preview relay
  --allow-older       install even over a newer agent (only when Anna says so)
  --rollback [dir]    put the previous agent back
  --help              this text

Run it in Terminal on the Mini itself, not over SSH.
EOF
}

# ---------- what a Mini needs (these only read) ----------
# BOOT_TOOL_DIRS, BOOT_OBS_APP, BOOT_SYS_PLUGINS and BOOT_NDI_DIRS are set by main().
boot_find_tool() {   # <name>: PATH first, then where Homebrew puts tools (not on PATH yet on a new Mac)
  local c d
  c="$(command -v "$1" 2>/dev/null || true)"
  if [ -n "$c" ] && [ -x "$c" ]; then printf '%s' "$c"; return 0; fi
  for d in "${BOOT_TOOL_DIRS[@]}"; do
    if [ -x "$d/$1" ]; then printf '%s' "$d/$1"; return 0; fi
  done
  return 1
}

boot_node_ok() {
  local m
  [ -n "$1" ] && [ -x "$1" ] || return 1
  m="$("$1" -v 2>/dev/null </dev/null | sed -E 's/^v?([0-9]+).*/\1/')" || return 1
  [[ "$m" =~ ^[0-9]+$ ]] && [ "$m" -ge 22 ]
}

boot_find_node() {   # same order as install.sh: Homebrew's node first, then PATH
  local d c
  for d in "${BOOT_TOOL_DIRS[@]}"; do
    if boot_node_ok "$d/node"; then printf '%s' "$d/node"; return 0; fi
  done
  c="$(command -v node 2>/dev/null || true)"
  if boot_node_ok "$c"; then printf '%s' "$c"; return 0; fi
  return 1
}

boot_obs_plugin() {  # <name>: the two places install.sh looks
  [ -e "$HOME/Library/Application Support/obs-studio/plugins/$1.plugin" ] || [ -e "$BOOT_SYS_PLUGINS/$1.plugin" ]
}

# DistroAV loads libndi.dylib from /usr/lib, /usr/lib64 or /usr/local/lib (NDI's own package
# installs it in /usr/local/lib). Its NDI_RUNTIME_DIR_V6 override is not read here: OBS opened
# from the Dock does not get a Terminal's exports, so it would be an ok that OBS cannot see.
boot_ndi_runtime() {
  local d
  for d in "${BOOT_NDI_DIRS[@]}"; do
    [ -f "$d/libndi.dylib" ] && return 0
  done
  return 1
}

boot_autorestart_on() {  # exact key: macOS also lists autorestartatconnect, which a prefix match read as "1 1"
  [ "$(pmset -g 2>/dev/null </dev/null | awk '$1 == "autorestart" {print $2; exit}')" = 1 ]
}

boot_reach() { curl -sS --max-time 10 -o /dev/null "$1" </dev/null >/dev/null 2>&1; }

boot_need() { printf '  %-8s %s\n' "$1" "$2"; }   # <ok|warn|missing> <what>

# One line per need. Sets NEED_TOOLS (things the prep installs, or the network), NEED_OBS
# (OBS's own setup, by hand) and NEED_POWER. macOS version and cable are warnings only.
boot_checklist() {
  local v ifc port p
  NEED_TOOLS=0; NEED_OBS=0; NEED_POWER=0
  printf '\nWhat this Mac has:\n'

  v="$(sw_vers -productVersion 2>/dev/null </dev/null || true)"
  if [[ "${v%%.*}" =~ ^[0-9]+$ ]] && [ "${v%%.*}" -ge 14 ]; then boot_need ok "macOS $v"
  else boot_need warn "macOS ${v:-unknown}: older than 14, or not readable (tell Anna)"; fi

  ifc="$(route -n get default 2>/dev/null </dev/null | awk '/interface:/{print $2}')" || ifc=""
  port="$(networksetup -listallhardwareports 2>/dev/null </dev/null \
    | awk -v d="$ifc" '/^Hardware Port:/{sub(/^Hardware Port: /, ""); p=$0} $1=="Device:" && $2==d {print p}')" || port=""
  case "$port" in
    *Wi-Fi*|*AirPort*) boot_need warn "network: on Wi-Fi (plug in the network cable)" ;;
    *Ethernet*|*LAN*)  boot_need ok "network: wired ($port)" ;;
    *)                 boot_need warn "network: could not tell if it is wired (check the cable)" ;;
  esac

  if boot_find_tool brew >/dev/null; then boot_need ok "Homebrew"
  else boot_need missing "Homebrew"; NEED_TOOLS=1; fi
  if p="$(boot_find_node)"; then boot_need ok "Node $("$p" -v 2>/dev/null </dev/null)"
  else boot_need missing "Node 22 or newer"; NEED_TOOLS=1; fi
  if boot_find_tool ffmpeg >/dev/null; then boot_need ok "ffmpeg"
  else boot_need missing "ffmpeg"; NEED_TOOLS=1; fi
  if [ -f "$BOOT_OBS_APP/Contents/Info.plist" ]; then boot_need ok "OBS app"
  else boot_need missing "OBS app"; NEED_TOOLS=1; fi

  if boot_obs_plugin source-record; then boot_need ok "OBS plugin Source Record"
  else boot_need missing "OBS plugin Source Record"; NEED_OBS=1; fi
  if boot_obs_plugin distroav; then boot_need ok "OBS plugin DistroAV"
  else boot_need missing "OBS plugin DistroAV"; NEED_OBS=1; fi
  # The file only: OBS itself says when the runtime is too old for DistroAV (6.3.0 or newer).
  if boot_ndi_runtime; then boot_need ok "NDI runtime found (version not checked: OBS shows no NDI message)"
  else boot_need missing "NDI runtime (DistroAV needs it to see the cameras)"; NEED_OBS=1; fi
  if nc -z 127.0.0.1 4455 </dev/null >/dev/null 2>&1; then boot_need ok "OBS WebSocket on port 4455"
  else boot_need missing "OBS WebSocket on port 4455 (OBS must be open with it switched on)"; NEED_OBS=1; fi

  if boot_autorestart_on; then boot_need ok "starts again after a power cut"
  else boot_need missing "starts again after a power cut"; NEED_POWER=1; fi

  if boot_reach https://github.com; then boot_need ok "reach GitHub"
  else boot_need missing "reach GitHub (https://github.com)"; NEED_TOOLS=1; fi
  if boot_reach "$BOOT_API"; then boot_need ok "reach api.evrybdystudios.com"
  else boot_need missing "reach api.evrybdystudios.com"; NEED_TOOLS=1; fi
  printf '\n'
}

# ---------- prep (new Mini only) ----------
# Installs run with a normal umask and locale. This script uses 077 and C for its own files,
# which would leave Homebrew's folders unreadable to others and trip up its Ruby.
boot_run_install() ( umask 022; unset LC_ALL; export LANG=en_US.UTF-8; "$@" </dev/null )

boot_prep() {
  local brew="" need_brew=0 need_power=0
  # Network first: without it nothing is installed and no password is asked for.
  boot_reach https://github.com || stop "cannot reach https://github.com. Check the network cable and the internet, then run the line again. The setup code was not used."
  boot_reach "$BOOT_API" || stop "cannot reach $BOOT_API. Check the internet, or ask the property's IT to allow it, then run the line again. The setup code was not used."

  brew="$(boot_find_tool brew || true)"
  [ -n "$brew" ] || need_brew=1
  boot_autorestart_on || need_power=1

  if [ "$need_brew" = 1 ] || [ "$need_power" = 1 ]; then
    command -v sudo >/dev/null 2>&1 || stop "missing tool: sudo"
    info "I need this Mac's password once: to install Homebrew and to make the Mini start again after a power cut. Typing stays hidden."
    sudo -v </dev/null || stop "the Mac password was not accepted. Use the password of an administrator account, then run the line again. The setup code was not used."
    # Keep that one password valid while the installs run; stopped right after (and on every exit).
    ( while kill -0 "$$" 2>/dev/null; do sleep 30; sudo -n -v || exit 0; done ) </dev/null >/dev/null 2>&1 &
    SUDO_KEEP=$!
  fi

  if [ "$need_brew" = 1 ]; then
    info "installing Homebrew (several minutes)"
    curl -fsSL --retry 2 --max-time 300 -o "$WORK/brew-install.sh" "$BOOT_BREW_INSTALLER" </dev/null \
      || stop "could not download the Homebrew installer. Run the line again. The setup code was not used."
    PREP_DID="$PREP_DID Homebrew"
    boot_run_install env NONINTERACTIVE=1 /bin/bash "$WORK/brew-install.sh" \
      || stop "Homebrew did not install. Send Anna this window. The setup code was not used."
    brew="$(boot_find_tool brew || true)"
    [ -n "$brew" ] || stop "Homebrew ran but brew was not found. Send Anna this window. The setup code was not used."
  fi

  if ! boot_find_node >/dev/null; then
    info "installing Node (brew install node)"
    PREP_DID="$PREP_DID node"
    boot_run_install "$brew" install node || true
    boot_find_node >/dev/null || boot_run_install "$brew" upgrade node || true
    boot_find_node >/dev/null || stop "Node 22 or newer did not install. Send Anna this window. The setup code was not used."
  fi
  if ! boot_find_tool ffmpeg >/dev/null; then
    info "installing ffmpeg (brew install ffmpeg)"
    PREP_DID="$PREP_DID ffmpeg"
    boot_run_install "$brew" install ffmpeg || true
    boot_find_tool ffmpeg >/dev/null || stop "ffmpeg did not install. Send Anna this window. The setup code was not used."
  fi
  if [ ! -f "$BOOT_OBS_APP/Contents/Info.plist" ]; then
    info "installing the OBS app (brew install --cask obs)"
    PREP_DID="$PREP_DID OBS"
    boot_run_install "$brew" install --cask obs || true
    [ -f "$BOOT_OBS_APP/Contents/Info.plist" ] || stop "OBS did not install. Send Anna this window. The setup code was not used."
  fi

  if [ "$need_power" = 1 ]; then
    info "setting the Mini to start again after a power cut"
    if sudo -n pmset -a autorestart 1 </dev/null; then PREP_DID="$PREP_DID auto-restart"
    else warn "could not switch on auto-restart. Tell Anna; the install goes on."; fi
  fi
  boot_sudo_done
}

boot_sudo_done() {
  [ -n "$SUDO_KEEP" ] || return 0
  kill "$SUDO_KEEP" 2>/dev/null || true
  wait "$SUDO_KEEP" 2>/dev/null || true
  SUDO_KEEP=""
  sudo -k </dev/null >/dev/null 2>&1 || true
}

boot_obs_steps() {
  cat <<'EOF'
===== OBS NEEDS ITS OWN SETUP (by hand, on this Mini) =====
1. Plugins. Download and open the two macOS .pkg files and the NDI runtime, then quit
   OBS and open it again:
     https://github.com/exeldro/obs-source-record/releases/latest
     https://github.com/DistroAV/DistroAV/releases/latest
     https://distroav.org/ndi/redist-macos   (NDI runtime: DistroAV needs it)
2. WebSocket. In OBS: Tools > WebSocket Server Settings. Tick "Enable WebSocket server",
   port 4455, tick "Enable Authentication", set a password, save it in the password
   manager, press OK. Leave OBS open.
3. Cameras. One source per camera, named cam1, cam2 and so on, each with a Source Record
   filter. If the cameras are not here yet, do 1 and 2 now.
Then run the line again.
===========================================================
EOF
}

# OBS keeps its WebSocket settings in this file (obs-websocket 5.1+, Config.cpp: config.json in
# the plugin's config folder). When authentication is on and a password is set, the starter
# uses it, so nobody types or reads out a long password. Prints nothing otherwise.
boot_obs_ws_password() {
  local f="$HOME/Library/Application Support/obs-studio/plugin_config/obs-websocket/config.json" auth pw
  [ -f "$f" ] || return 0
  auth="$(plutil -extract auth_required raw -o - "$f" 2>/dev/null)" || return 0
  case "$auth" in true|1) ;; *) return 0 ;; esac
  pw="$(plutil -extract server_password raw -o - "$f" 2>/dev/null)" || return 0
  case "$pw" in *$'\n'*|*$'\r'*) return 0 ;; esac
  printf '%s' "$pw"
}

# Power strip address as people type it: "192.168.1.250", "http://192.168.1.250/" or with a
# port. Prints http://host[:port], or fails. https:// and other schemes fail: the strip speaks
# plain http, and the agent (power.js) drops anything else (The Florence, 2026-12-17). So does
# an address the agent would drop or read as another one (192.168.1 is 192.168.0.1 to it).
boot_strip_url() {
  local s="$1" host port="" part
  s="${s#"${s%%[![:space:]]*}"}"; s="${s%"${s##*[![:space:]]}"}"
  case "$s" in
    [Hh][Tt][Tt][Pp]://*) s="${s#*://}" ;;
    *://*) return 1 ;;
  esac
  s="${s%%/*}"
  # A dotted address only (192.168.1.40, strip.local), so a stray word is never taken as one.
  [[ "$s" =~ ^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)+(:[0-9]{1,5})?$ ]] || return 1
  host="${s%%:*}"
  if [ "$host" != "$s" ]; then
    port="${s#*:}"
    { [ "$port" -ge 1 ] && [ "$port" -le 65535 ]; } || return 1
  fi
  # A name ends in a part that starts with a letter. Anything else must be four numbers, 0 to
  # 255. A leading zero means octal to the agent, so only 00 to 007 are the number typed.
  if ! [[ "${host##*.}" =~ ^[A-Za-z] ]]; then
    part='(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9]|0{1,2}[0-7])'
    [[ "$host" =~ ^($part\.){3}$part$ ]] || return 1
  fi
  printf 'http://%s' "$s"
}

# AUDIO_MICS as the agent reads it (audio-check.js parseMicList): 1-4 names, commas only,
# each 1-64 characters, no ; | quotes or control characters; empty parts and repeats dropped.
# Prints the trimmed list, or fails.
boot_mic_list() {
  local raw="$1" out="" name n=0 parts=()
  case "$raw" in *\;*|*\|*|*\"*|*\'*) return 1 ;; esac
  [[ "$raw" =~ [[:cntrl:]] ]] && return 1
  IFS=, read -r -a parts <<< "$raw"
  for name in ${parts[@]+"${parts[@]}"}; do
    name="${name#"${name%%[![:space:]]*}"}"; name="${name%"${name##*[![:space:]]}"}"
    [ -n "$name" ] || continue
    [ "${#name}" -le 64 ] || return 1
    case ",$out," in *",$name,"*) continue ;; esac
    n=$((n + 1)); [ "$n" -le 4 ] || return 1
    out="${out:+$out,}$name"
  done
  [ "$n" -ge 1 ] || return 1
  printf '%s' "$out"
}

# The only storage address the starter accepts: a Cloudflare R2 account host over https, with
# no path, port or user name. A wrong answer can then never send footage anywhere else, and
# there is no Amazon address to fall back to.
boot_r2_url() { [[ "$1" =~ ^https://[a-z0-9]+\.r2\.cloudflarestorage\.com$ ]]; }

# A --storage file: KEY=VALUE lines, only the storage names, read literally, never printed.
# Writes the cleaned lines to $2. Fails with a reason on stdout (never a value).
boot_storage_file() {
  local src="$1" out="$2" line k v seen=" " n=0
  [ -f "$src" ] || { echo "file not found"; return 1; }
  : > "$out"
  while IFS= read -r line || [ -n "$line" ]; do
    n=$((n + 1))
    line="${line%$'\r'}"
    case "$line" in ''|'#'*) continue ;; esac
    line="${line#export }"
    k="${line%%=*}"; v="${line#*=}"
    [ "$k" != "$line" ] || { echo "line $n has no '='"; return 1; }
    case "$BOOT_STORAGE_KEYS" in *" $k "*) ;; *) echo "line $n is not a storage setting"; return 1 ;; esac
    case "$v" in \"*\") v="${v#\"}"; v="${v%\"}" ;; \'*\') v="${v#\'}"; v="${v%\'}" ;; esac
    [ "$k" != S3_ENDPOINT ] || boot_r2_url "$v" || { echo "S3_ENDPOINT is not a Cloudflare R2 address (https://<account>.r2.cloudflarestorage.com)"; return 1; }
    [ -z "$v" ] || seen="$seen$k "
    printf '%s=%s\n' "$k" "$v" >> "$out"
  done < "$src"
  for k in S3_ENDPOINT S3_BUCKET S3_ACCESS_KEY_ID S3_SECRET_ACCESS_KEY; do
    case "$seen" in *" $k "*) ;; *) echo "$k is missing"; return 1 ;; esac
  done
  # R2 has no roles and one region. Both are written out, so an older AWS value cannot stay.
  grep '^S3_REGION=.' "$out" >/dev/null || echo 'S3_REGION=auto' >> "$out"
  grep '^AWS_ROLE_ARN=' "$out" >/dev/null || echo 'AWS_ROLE_ARN=' >> "$out"
}

# ---------- remote access and the Mac's own settings (read only, every call bounded) ----------
# macOS has no `timeout`: perl sets an alarm that stays on the command it becomes.
boot_timed() { local s="$1"; shift; perl -e 'alarm shift @ARGV; exec @ARGV; exit 127' "$s" "$@"; }
# The account remote-access.js expects (its LOGIN_RE): an email, or Tailscale's name@github.
boot_login_ok() { [[ "$1" =~ ^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,190}$ ]]; }

# The three settings that decide whether a Mini can be fixed from a desk. $1 = scratch folder.
boot_mac_states() {
  local out="$1/mac-state" rc who
  rc=0; { boot_timed 8 nc -z -w 3 127.0.0.1 5900 </dev/null >/dev/null 2>&1; } 2>/dev/null || rc=$?
  case "$rc" in
    0) CHK_SHARING="on" ;;
    1) CHK_SHARING="off (turn it on in System Settings > General > Sharing)" ;;
    *) CHK_SHARING="not checked (no answer)" ;;
  esac
  rc=0; { boot_timed 8 defaults read /Library/Preferences/com.apple.loginwindow autoLoginUser </dev/null >"$out" 2>&1; } 2>/dev/null || rc=$?
  who="$(cat "$out" 2>/dev/null || true)"
  if [ "$rc" = 0 ] && [ "$who" = "$(id -un)" ]; then CHK_AUTOLOGIN="on"
  elif [ "$rc" = 0 ] && [ -n "$who" ]; then CHK_AUTOLOGIN="wrong: another user logs in by itself"
  elif [ "$rc" = 1 ] && grep -F 'does not exist' "$out" >/dev/null; then CHK_AUTOLOGIN="off (after a restart somebody has to log in)"
  else CHK_AUTOLOGIN="not checked (no answer)"; fi
  rc=0; { boot_timed 8 fdesetup status </dev/null >"$out" 2>/dev/null; } 2>/dev/null || rc=$?
  if [ "$rc" = 0 ] && grep -F 'FileVault is Off' "$out" >/dev/null; then CHK_FILEVAULT="off"
  elif [ "$rc" = 0 ] && grep -F 'FileVault is On' "$out" >/dev/null; then CHK_FILEVAULT="on (after a restart the Mini waits for the password)"
  else CHK_FILEVAULT="not checked (no answer)"; fi
}

# The interface at 48000 Hz, by the installed agent's audio-rate.js: it waits for a running
# agent to set it, and writes itself only when no agent answers (never while OBS may be
# recording). Prints its one line. $1 = plist, $2 = scratch folder.
boot_sound_speed() {
  local pl="$1" out="$2/sound.out" wd node
  wd="$(/usr/libexec/PlistBuddy -c 'Print :WorkingDirectory' "$pl" 2>/dev/null || true)"
  node="$(/usr/libexec/PlistBuddy -c 'Print :ProgramArguments:0' "$pl" 2>/dev/null || true)"
  if [ -z "$wd" ] || [ ! -f "$wd/audio-rate.js" ] || [ ! -x "$node" ]; then
    printf 'sound speed: not checked (no installed agent that has it)\n'; return 0
  fi
  : > "$out"
  # Over a minute when the running agent has yet to set the speed.
  { boot_timed 120 "$node" "$wd/audio-rate.js" --fix --plist "$pl" </dev/null >"$out" 2>/dev/null; } 2>/dev/null || true
  grep -E '^sound speed: (ok|wrong|missing|not checked)( \(.*\))?$' "$out" \
    || printf 'sound speed: not checked (no answer)\n'
}

# OBS under Open at Login starts a second OBS beside the launcher. Removing it goes through
# System Events, which macOS may answer with a permission window: the call is cut off after
# $3 seconds, so nothing ever waits on a window. Puts the state in CHK_LOGIN.
# boot_login_items <osascript or ''> <state file for the agent's diag> <seconds> <scratch folder>
boot_login_items() {
  local bin="$1" state="$2" max="$3" out="$4/login.out" word="" listed=""
  local clicks="System Settings > General > Login Items: if OBS is under Open at Login, select it and press the minus button"
  if [ -n "$bin" ] && [ -x "$bin" ]; then
    : > "$out"
    { boot_timed "$max" "$bin" >"$out" 2>/dev/null <<'EOF'; } 2>/dev/null || true
with timeout of 25 seconds
  tell application "System Events"
    set found to false
    repeat with itemName in {"OBS", "OBS.app", "OBS Studio"}
      if (name of every login item) contains (itemName as text) then
        set found to true
        delete login item (itemName as text)
      end if
    end repeat
    set still to false
    repeat with itemName in {"OBS", "OBS.app", "OBS Studio"}
      if (name of every login item) contains (itemName as text) then set still to true
    end repeat
  end tell
end timeout
if still then return "ES_LOGIN=still"
if found then return "ES_LOGIN=removed"
return "ES_LOGIN=none"
EOF
    word="$(sed -n 's/^ES_LOGIN=\([a-z]*\)$/\1/p' "$out" | tail -1)"
  fi
  case "$word" in
    none) CHK_LOGIN="ok (OBS is not under Open at Login)"; listed=false ;;
    removed) CHK_LOGIN="ok (OBS was under Open at Login and was removed)"; listed=false ;;
    still) CHK_LOGIN="wrong (OBS is still under Open at Login. $clicks)"; listed=true ;;
    *) CHK_LOGIN="not checked (macOS did not allow it. Look in $clicks)" ;;
  esac
  # What the agent's diag reports later; it cannot ask macOS this itself.
  [ -z "$listed" ] || { mkdir -p "$(dirname "$state")" \
    && printf '{"obs":%s,"at":"%s"}\n' "$listed" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$state"; } 2>/dev/null || true
}

# Sets up or checks remote access with the installed agent's own remote-access.js, and puts
# the state in CHK_RA. The sign-in link goes from that program to the screen only: nothing it
# prints is shown, and only its one RA=<word> line is read.
# boot_remote_access <plist> <scratch folder> <screen> <seconds> <login or ''> <tailnet or ''>
boot_remote_access() {
  local pl="$1" out="$2/remote-access.out" screen="$3" max="$4" login="$5" tailnet="$6" wd node word="" args
  wd="$(/usr/libexec/PlistBuddy -c 'Print :WorkingDirectory' "$pl" 2>/dev/null || true)"
  node="$(/usr/libexec/PlistBuddy -c 'Print :ProgramArguments:0' "$pl" 2>/dev/null || true)"
  if [ -z "$wd" ] || [ ! -f "$wd/remote-access.js" ] || [ ! -x "$node" ]; then
    CHK_RA="missing (no installed agent that has remote access)"; return 0
  fi
  args=(installer --plist "$pl" --screen "$screen")
  [ -z "$login" ] || args=(${args[@]+"${args[@]}"} --login "$login")
  [ -z "$tailnet" ] || args=(${args[@]+"${args[@]}"} --tailnet "$tailnet")
  : > "$out"
  { boot_timed "$max" "$node" "$wd/remote-access.js" "${args[@]}" </dev/null >"$out" 2>/dev/null; } 2>/dev/null || true
  word="$(sed -n 's/^RA=\([a-z_]*\)$/\1/p' "$out" | tail -1)"
  case "$word" in
    connected) CHK_RA="connected" ;;
    sign_in_needed) CHK_RA="sign-in needed (run the line again to see the link)" ;;
    not_set_up) CHK_RA="missing (not set up)" ;;
    wrong_account) CHK_RA="missing (the account that signed in was not the expected one, so it was signed out)" ;;
    connected_unchanged) CHK_RA="connected (not changed: this Mini was not set up with that account and tailnet name)" ;;
    unchanged) CHK_RA="not connected (nothing was changed: this Mini was not set up with that account and tailnet name; run the line again without --remote-login)" ;;
    needs_approval) CHK_RA="missing (waiting for approval in the Tailscale console)" ;;
    busy) CHK_RA="missing (the Mini was busy or the agent did not answer)" ;;
    unsupported_arch|macos_too_old) CHK_RA="missing (needs an Apple silicon Mac with macOS 15 or later)" ;;
    download_*|hash_mismatch|extract_failed|version_check_failed) CHK_RA="missing (the download did not finish or did not check out)" ;;
    ''|no_answer) CHK_RA="missing (no answer)" ;;
    *) CHK_RA="missing (setup failed: $word)" ;;
  esac
}

# What a visit used to find by eye: OBS, sound, mics, NDI, stream, power. The installed
# agent's room-report.js reads it (read only) and prints one line each. Only lines of that
# shape are shown, and no answer is said as such.
# boot_room_report <plist> <scratch folder>
boot_room_report() {
  local pl="$1" out="$2/room-report.out" wd node
  wd="$(/usr/libexec/PlistBuddy -c 'Print :WorkingDirectory' "$pl" 2>/dev/null || true)"
  node="$(/usr/libexec/PlistBuddy -c 'Print :ProgramArguments:0' "$pl" 2>/dev/null || true)"
  if [ -z "$wd" ] || [ ! -f "$wd/room-report.js" ] || [ ! -x "$node" ]; then
    printf 'room read-back: not checked (no installed agent that has it)\n'; return 0
  fi
  : > "$out"
  { boot_timed 90 "$node" "$wd/room-report.js" --plist "$pl" </dev/null >"$out" 2>/dev/null; } 2>/dev/null || true
  grep -E '^[A-Za-z][A-Za-z -]*: (ok|wrong|missing|not checked)( \(.*\))?$' "$out" \
    || printf 'room read-back: not checked (no answer)\n'
}

# The version of the agent this Mini has, from the code its plist runs (an `update` changes
# that file, not the folder's name). Prints nothing when it cannot be read.
boot_installed_version() {   # <plist>
  local wd
  wd="$(/usr/libexec/PlistBuddy -c 'Print :WorkingDirectory' "$1" 2>/dev/null || true)"
  [ -n "$wd" ] && [ -r "$wd/server.js" ] || return 0
  sed -n "s/^const AGENT_VERSION = '\([0-9.-]*\)';.*/\1/p" "$wd/server.js" 2>/dev/null | head -1
}
# True when release $1 is older than $2, both YYYY.MM.DD-N, compared number by number.
boot_older() {
  local i a=() b=()
  IFS='.-' read -r -a a <<< "$1"
  IFS='.-' read -r -a b <<< "$2"
  for i in 0 1 2 3; do
    [ "$((10#${a[$i]}))" -ge "$((10#${b[$i]}))" ] || return 0
    [ "$((10#${a[$i]}))" -le "$((10#${b[$i]}))" ] || return 1
  done
  return 1
}

boot_code_norm() {   # normalise like the server: upper case, no spaces, dash after 4 characters
  local c
  c="$(printf '%s' "$1" | tr 'a-z' 'A-Z' | tr -d ' \t\r\n')"
  case "$c" in ????????) c="${c:0:4}-${c:4:4}" ;; esac
  printf '%s' "$c"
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
  # Where the remote access sign-in link is shown, and how long that whole step may take.
  local TTY_OUT=/dev/tty RA_MAX=840
  local BOOT_TOOL_DIRS=(/opt/homebrew/bin /usr/local/bin)
  local BOOT_OBS_APP="/Applications/OBS.app" BOOT_SYS_PLUGINS="/Library/Application Support/obs-studio/plugins"
  local BOOT_NDI_DIRS=(/usr/lib /usr/lib64 /usr/local/lib)
  local BOOT_OSASCRIPT="/usr/bin/osascript" LOGIN_MAX=30
  if [ "${ES_BOOT_TEST:-}" = "1" ]; then
    # Under test nothing asks or changes this machine's Login Items or sound devices.
    BOOT_OSASCRIPT="${ES_BOOT_OSASCRIPT:-}"
    LOGIN_MAX="${ES_BOOT_LOGIN_MAX:-10}"
    export ES_OSASCRIPT="${ES_BOOT_SOUND_OSASCRIPT:-/usr/bin/false}"
    # Nor does it look for this machine's OBS: "no OBS process" unless a test says otherwise.
    export ES_PGREP="${ES_BOOT_SOUND_PGREP:-/usr/bin/false}"
    TTY_IN="${ES_BOOT_TTY:-/dev/tty}"
    TTY_OUT="${ES_BOOT_SCREEN:-$TTY_IN.screen}"
    RA_MAX="${ES_BOOT_RA_MAX:-60}"
    BOOT_API="${ES_BOOT_API:-$BOOT_API}"
    SKIP_ARCH=1
    # Under test, never look at this machine's own Homebrew, OBS or plugin folder.
    BOOT_TOOL_DIRS=("${ES_BOOT_TOOL_DIR:-$HOME/es-boot-no-tools}")
    BOOT_OBS_APP="${ES_BOOT_OBS_APP:-$HOME/Applications/OBS.app}"
    BOOT_SYS_PLUGINS="${ES_BOOT_SYS_PLUGINS:-$HOME/es-boot-no-plugins}"
    BOOT_NDI_DIRS=("${ES_BOOT_NDI_DIR:-$HOME/es-boot-no-ndi}")
  fi

  local STORAGE="" STORAGE_GIVEN=0
  local RA_LOGIN="" RA_TAILNET="" RA_GIVEN=0 RA_TAILNET_GIVEN=0
  local CODE="" CODE_ASK=0 DRY=0 NO_RELAY=0 ROLLBACK=0 ROLLBACK_DIR="" CHECK=0
  local OBS_OP="" OBS_DIR="" OLDER_OK=0
  local PREP_DID="" SUDO_KEEP="" NEED_TOOLS=0 NEED_OBS=0 NEED_POWER=0
  # Set the moment the cloud accepts a code (the room's key is bound then): every stop after it says so.
  local CODE_USED="not used" REPORTED=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --code)
        if [ $# -gt 1 ] && [ "${2#--}" = "$2" ]; then CODE="$2"; shift; else CODE_ASK=1; fi ;;
      --code=*) CODE="${1#--code=}"; [ -n "$CODE" ] || CODE_ASK=1 ;;
      --storage) STORAGE_GIVEN=1; if [ $# -gt 1 ] && [ "${2#--}" = "$2" ]; then STORAGE="$2"; shift; fi ;;
      --storage=*) STORAGE_GIVEN=1; STORAGE="${1#--storage=}" ;;
      --remote-login) RA_GIVEN=1; if [ $# -gt 1 ] && [ "${2#--}" = "$2" ]; then RA_LOGIN="$2"; shift; fi ;;
      --remote-login=*) RA_GIVEN=1; RA_LOGIN="${1#--remote-login=}" ;;
      --remote-tailnet) RA_TAILNET_GIVEN=1; if [ $# -gt 1 ] && [ "${2#--}" = "$2" ]; then RA_TAILNET="$2"; shift; fi ;;
      --remote-tailnet=*) RA_TAILNET_GIVEN=1; RA_TAILNET="${1#--remote-tailnet=}" ;;
      --dry-run) DRY=1 ;;
      --check) CHECK=1 ;;
      --no-relay) NO_RELAY=1 ;;
      --allow-older) OLDER_OK=1 ;;
      --rollback)
        ROLLBACK=1
        if [ $# -gt 1 ] && [ "${2#--}" = "$2" ]; then ROLLBACK_DIR="$2"; shift; fi ;;
      --list-obs-backups) OBS_OP="${OBS_OP:+two}"; OBS_OP="${OBS_OP:---list-obs-backups}" ;;
      --restore-obs)
        OBS_OP="${OBS_OP:+two}"; OBS_OP="${OBS_OP:---restore-obs}"
        if [ $# -gt 1 ] && [ "${2#--}" = "$2" ]; then OBS_DIR="$2"; shift; fi ;;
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
    if [ -n "$PREP_DID" ]; then printf '\n%s%sSTOPPED: the agent was not installed.%s What the prep started on stays:%s\n' "$RED" "$BOLD" "$RST" "$PREP_DID" >&2
    elif [ "$CODE_USED" != "not used" ]; then printf '\n%s%sSTOPPED: the agent was not installed.%s\n' "$RED" "$BOLD" "$RST" >&2
    else printf '\n%s%sSTOPPED: nothing was changed.%s\n' "$RED" "$BOLD" "$RST" >&2; fi
    if [ "$CODE_USED" != "not used" ]; then printf 'The setup code is used up: ask Anna for a new one.\n' >&2; REPORTED=1; fi
    exit 1
  }

  # The saved OBS settings: install.sh does the work, with nothing else asked for or changed.
  if [ -n "$OBS_OP" ]; then
    [ "$OBS_OP" != two ] || stop "use --list-obs-backups or --restore-obs, one of them"
    [ "$CHECK$DRY$ROLLBACK$CODE_ASK$STORAGE_GIVEN$RA_GIVEN$RA_TAILNET_GIVEN$OLDER_OK" = 00000000 ] && [ -z "$CODE" ] \
      || stop "$OBS_OP goes on its own: leave out the other options"
  fi

  # ---------- --check: the list, nothing else (before any file or folder is made) ----------
  if [ "$CHECK" = 1 ]; then
    if [ "$ROLLBACK" = 1 ] || [ -n "$CODE" ] || [ "$CODE_ASK" = 1 ]; then stop "--check goes on its own: leave out --code and --rollback"; fi
    [ "$(uname -s)" = Darwin ] || stop "this is for macOS only"
    [ "$(id -u)" -ne 0 ] || stop "do not run with sudo. Run it as the Mini's own user in Terminal."
    boot_checklist
    if [ "$NEED_TOOLS$NEED_OBS$NEED_POWER" = 000 ]; then printf 'CHECK: nothing is missing. Nothing was changed.\n'; exit 0; fi
    printf 'CHECK: something is missing (see above). Nothing was changed.\n'
    exit 1
  fi

  # ---------- private temp folder, removed on every exit ----------
  local WORK HIDDEN=0
  WORK="$(mktemp -d "${TMPDIR:-/tmp}/es-mini-start.XXXXXX")"
  chmod 700 "$WORK"
  # shellcheck disable=SC2329  # used by the traps
  boot_cleanup() {
    boot_sudo_done
    if [ "$HIDDEN" = 1 ]; then stty echo < "$TTY_IN" 2>/dev/null || true; HIDDEN=0; fi
    # Ctrl-C or a closed window after the code was used, before the report: say it is used up.
    if [ "$CODE_USED" != "not used" ] && [ "$REPORTED" = 0 ]; then
      REPORTED=1
      printf '\nSTOPPED before the end. The setup code is used up: ask Anna for a new one.\n' >&2
    fi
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
  if [ "$STORAGE_GIVEN" = 1 ]; then
    [ -n "$STORAGE" ] || stop "--storage needs the file Anna sent (like --storage ~/Downloads/es-r2.env)"
    [ "$ROLLBACK" = 0 ] || stop "--storage and --rollback do not go together"
  fi
  if [ "$RA_GIVEN$RA_TAILNET_GIVEN" != 00 ]; then
    [ "$ROLLBACK" = 0 ] || stop "--remote-login and --rollback do not go together"
    boot_login_ok "$RA_LOGIN" || stop "--remote-login needs the account Anna gives you (like name@example.com)"
    [ "$RA_TAILNET_GIVEN" = 0 ] || [[ "$RA_TAILNET" =~ ^[A-Za-z0-9._%+@-]{1,190}$ ]] || stop "--remote-tailnet needs the network name Anna gives you"
  fi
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
  if [ -n "$OBS_OP" ]; then
    [ "$FRESH" = 0 ] || stop "this Mini has no ES agent yet, so there are no saved OBS settings on it"
    MODE=obs
  elif [ "$ROLLBACK" = 1 ]; then MODE=rollback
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

  # Never put an older agent over a newer one by accident: the install line can point at an
  # older release than the one a Mini was given by hand (28 Dec 2026: 11.09 against 12.25).
  if [ "$MODE" = update ]; then
    local have pattern='^[0-9]{4}\.[0-9]{2}\.[0-9]{2}-[0-9]+$'
    have="$(boot_installed_version "$PL" || true)"   # an unopenable file must not end the script
    if ! [[ "$have" =~ $pattern && "$ES_BOOT_VERSION" =~ $pattern ]]; then
      warn "installed version: not checked (it could not be read), so an older release would not be stopped"
    elif boot_older "$ES_BOOT_VERSION" "$have"; then
      [ "$OLDER_OK" = 1 ] || stop "this Mini runs agent $have, newer than this release ($ES_BOOT_VERSION). Send Anna this window. Only if she says to go back, run the line again with --allow-older at the end."
      warn "installing $ES_BOOT_VERSION over the newer $have (--allow-older)"
    fi
  fi

  # The storage file is checked first, so a wrong file never uses up a setup code.
  if [ "$STORAGE_GIVEN" = 1 ]; then
    local why
    why="$(boot_storage_file "$STORAGE" "$WORK/storage.env")" || stop "the storage file cannot be used: $why. Ask Anna for the file again."
    ok "storage file read (values not shown)"
  fi

  # A mistyped code is caught before the prep spends twenty minutes. It is not sent yet.
  if [ "$MODE" = new ] && [ "$DRY" = 0 ] && [ -n "$CODE" ]; then
    CODE="$(boot_code_norm "$CODE")"
    [[ "$CODE" =~ $BOOT_CODE_RE ]] || stop "that does not look like a setup code (8 letters and digits, like K7QP-4M2X)"
  fi

  # ---------- 2. prep (new Mini) ----------
  if [ "$MODE" = new ]; then
    if [ "$DRY" = 1 ]; then info "dry run: nothing is installed by the prep"
    else boot_prep; fi
    boot_checklist
    if [ "$DRY" = 0 ]; then
      [ "$NEED_TOOLS" = 0 ] || stop "something marked missing above is still missing. Send Anna this window. The setup code was not used."
      if [ "$NEED_OBS" = 1 ]; then
        boot_obs_steps
        printf '%sSTOPPED HERE%s: the agent is not installed yet and the setup code was not used.\n' "$YLW$BOLD" "$RST"
        printf '%sNEXT%s: do steps 1 to 3 above, then run the same line again. When it asks for the setup code, message Anna on Slack.\n' "$BOLD" "$RST"
        exit 4
      fi
    fi
  fi

  # ---------- 3. installer, pinned by hash ----------
  info "downloading install.sh from release v$ES_BOOT_VERSION"
  curl -fsSL --retry 2 --max-time 120 -o "$WORK/install.sh" "${REL}install.sh" </dev/null \
    || stop "download failed: ${REL}install.sh (check the internet connection)"
  local got
  got="$(shasum -a 256 "$WORK/install.sh" | cut -d' ' -f1)"
  [ "$got" = "$ES_BOOT_INSTALLER_SHA256" ] \
    || stop "install.sh SHA-256 MISMATCH: expected $ES_BOOT_INSTALLER_SHA256, got $got. Do not continue; tell Anna."
  ok "install.sh SHA-256 matches the release"

  if [ "$MODE" = obs ]; then
    local obs_args=("$OBS_OP") obs_rc=0
    [ -z "$OBS_DIR" ] || obs_args=("$OBS_OP" "$OBS_DIR")
    /bin/bash "$WORK/install.sh" "${obs_args[@]}" </dev/null || obs_rc=$?
    exit "$obs_rc"
  fi

  # ---------- 4. setup code (new Mini) ----------
  local CFG="$WORK/settings.env" BUILDING="" ASKED="" OBS_PW_READ=0
  : > "$CFG"; chmod 600 "$CFG"
  exec 3< "$TTY_IN"
  if [ "$MODE" = new ] && [ "$DRY" = 0 ]; then
    if [ -z "$CODE" ]; then
      printf '%sSetup code from Anna (XXXX-XXXX). Message her on Slack, then paste it here: %s' "$BOLD" "$RST" >&2
      IFS= read -r CODE <&3 || true
      printf '\n' >&2
      CODE="$(boot_code_norm "$CODE")"
      [[ "$CODE" =~ $BOOT_CODE_RE ]] || stop "that does not look like a setup code (8 letters and digits, like K7QP-4M2X)"
    fi

    info "trading the setup code for this room's settings (over HTTPS)"
    local code_http="000"
    # The code goes in the request body through stdin: never in the URL or on a command line.
    code_http="$(printf '{"code":"%s","accepts":["S3_ENDPOINT"]}' "$CODE" | curl -sS --max-time 30 -X POST \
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
    CODE_USED="used"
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
    # Uploads: the storage address only ever comes from the cloud or from Anna's storage file.
    # The starter never builds one (before 28 Dec 2026 it built an Amazon address).
    if grep '^S3_ENDPOINT=' "$CFG" >/dev/null && ! boot_r2_url "$(sed -n 's/^S3_ENDPOINT=//p' "$CFG" | head -1)"; then
      grep -v '^S3_ENDPOINT=' "$CFG" > "$CFG.new" || true
      mv "$CFG.new" "$CFG"
      warn "the storage address from the cloud is not a Cloudflare R2 address, so it was left out. Tell Anna."
    fi
    if [ "$STORAGE_GIVEN" = 0 ]; then
      if ! grep '^S3_BUCKET=.' "$CFG" >/dev/null; then
        warn "uploads: missing (the setup code brought no upload bucket). Recordings stay on this Mini until Anna sends the storage file."
      elif ! grep '^S3_ENDPOINT=.' "$CFG" >/dev/null; then
        warn "uploads: missing (the setup code brought no storage address). Recordings stay on this Mini until Anna sends the storage file."
      else
        ok "uploads: storage address received (nothing to type)"
      fi
    fi

    # ---------- 5. room-local passwords (new Mini, hidden input) ----------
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
    local obs_pw=""
    obs_pw="$(boot_obs_ws_password)"
    if [ -n "$obs_pw" ]; then
      printf 'OBS_WS_PASSWORD=%s\n' "$obs_pw" >> "$CFG"
      OBS_PW_READ=1
      ok "OBS WebSocket password: read from OBS on this Mini (not shown, nothing to type)"
    else
      ask_line OBS_WS_PASSWORD "OBS WebSocket password (OBS > Tools > WebSocket Server Settings):" 1
    fi
    obs_pw=""
    ask_line PTZ_HTTP_USER "Camera web login: the user name you type to open a camera's settings page in a browser (often admin). Don't know it? Press Return and tell Anna:" 0
    if grep '^PTZ_HTTP_USER=' "$CFG" >/dev/null; then ask_line PTZ_HTTP_PASS "Camera web login password:" 1; fi
    # Lights: the power strip that switches the room lights. The address is enough as numbers
    # (192.168.1.40); http:// is added here, so the agent never drops it.
    local strip="" strip_url="" tries=0
    while [ "$tries" -lt 3 ]; do
      printf '%sPower strip for the room lights: its address (like 192.168.1.40). No power strip in this room? Press Return:%s ' "$BOLD" "$RST" >&2
      IFS= read -r strip <&3 || true
      strip="${strip%$'\r'}"
      [ -n "$strip" ] || break
      if strip_url="$(boot_strip_url "$strip")"; then break; fi
      strip_url=""
      warn "that is not an address the power strip answers on. Type the numbers only (like 192.168.1.40), without https."
      tries=$((tries + 1))
    done
    strip=""
    if [ -n "$strip_url" ]; then
      printf 'POWER_STRIP_URL=%s\n' "$strip_url" >> "$CFG"
      ASKED="$ASKED POWER_STRIP_URL"
      ok "power strip address: $strip_url"
      ask_line POWER_STRIP_USER "Power strip user name:" 0
      ask_line POWER_STRIP_PASS "Power strip password:" 1
    else
      info "power strip: skipped, so the app cannot switch the lights in this room"
    fi
    # Mics: the OBS mic inputs this room has, in track order (README AUDIO_MICS).
    local mics="" mic_list=""
    tries=0
    while [ "$tries" -lt 3 ]; do
      printf '%sMics in OBS, in track order, with commas (like Mic 1,Mic 2). Four mics (Mic 1 to Mic 4)? Press Return:%s ' "$BOLD" "$RST" >&2
      IFS= read -r mics <&3 || true
      mics="${mics%$'\r'}"
      [ -n "$mics" ] || break
      if mic_list="$(boot_mic_list "$mics")"; then break; fi
      mic_list=""
      warn "use 1 to 4 OBS mic names with commas only (like Mic 1,Mic 2), no quotes or ; or |."
      tries=$((tries + 1))
    done
    mics=""
    if [ -n "$mic_list" ]; then
      printf 'AUDIO_MICS=%s\n' "$mic_list" >> "$CFG"
      ASKED="$ASKED AUDIO_MICS"
    fi
    # Remote access: only the account's name is asked. It never goes into the agent's plist.
    if [ "$RA_GIVEN" = 0 ]; then
      local ra=""
      tries=0
      while [ "$tries" -lt 3 ]; do
        printf '%sRemote access: the account Anna signs in with (like name@example.com). Anna gives it to you. Not given? Press Return:%s ' "$BOLD" "$RST" >&2
        IFS= read -r ra <&3 || true
        ra="${ra%$'\r'}"
        [ -n "$ra" ] || break
        if boot_login_ok "$ra"; then RA_LOGIN="$ra"; break; fi
        warn "that is not an account name. Type it as Anna wrote it, with the @."
        tries=$((tries + 1))
      done
    fi
  elif [ "$MODE" = new ]; then
    # Dry run on a new Mini: no code is used. Placeholders let install.sh check its plan;
    # a dry run writes nothing, so they never reach a plist.
    printf 'BUILDING_ID=dry-run\nRECORD_CONTROL_KEY=dry-run-placeholder\n' > "$CFG"
    info "dry run: no setup code used"
  fi
  exec 3<&-
  # Anna's storage file replaces whatever storage the cloud answered, on a new or a set-up Mini.
  if [ "$STORAGE_GIVEN" = 1 ]; then
    local sk
    for sk in $BOOT_STORAGE_KEYS; do
      grep -v "^$sk=" "$CFG" > "$CFG.new" || true
      mv "$CFG.new" "$CFG"
    done
    cat "$WORK/storage.env" >> "$CFG"
    rm -f "$WORK/storage.env"
    ok "uploads: storage settings taken from the file"
  fi

  # ---------- 6. install.sh ----------
  local args=() rc=0 RESULT
  if [ "$ROLLBACK" = 1 ]; then
    args=(--rollback); [ -z "$ROLLBACK_DIR" ] || args=(--rollback "$ROLLBACK_DIR")
  else
    [ "$DRY" = 0 ] || args=(--dry-run)
    # A new Mini, or one that already has the launcher (so an update refreshes it).
    if [ "$FRESH" != 0 ] || [ -f "$HOME/Library/LaunchAgents/com.es.obs-launcher.plist" ]; then
      args=(${args[@]+"${args[@]}"} --obs-launcher)
    fi
  fi
  info "running install.sh ${args[*]:-}"
  local INSTALL_REPORT="$WORK/install-report.txt"
  set +e
  if [ -s "$CFG" ]; then
    ES_MINI_VERSION="$ES_BOOT_VERSION" ES_MINI_COMMIT="$ES_BOOT_COMMIT" ES_MINI_TAR_SHA256="$ES_BOOT_TAR_SHA256" \
      ES_MINI_CONFIG="$CFG" ES_MINI_REPORT_OUT="$INSTALL_REPORT" /bin/bash "$WORK/install.sh" ${args[@]+"${args[@]}"} </dev/null 2>&1 | tee "$WORK/install.log"
  else
    ES_MINI_VERSION="$ES_BOOT_VERSION" ES_MINI_COMMIT="$ES_BOOT_COMMIT" ES_MINI_TAR_SHA256="$ES_BOOT_TAR_SHA256" \
      ES_MINI_REPORT_OUT="$INSTALL_REPORT" /bin/bash "$WORK/install.sh" ${args[@]+"${args[@]}"} </dev/null 2>&1 | tee "$WORK/install.log"
  fi
  rc="${PIPESTATUS[0]}"
  set -e
  rm -f "$CFG"

  local log="$WORK/install.log"
  # The words that say how it went are in the report file when install.sh wrote one.
  if [ -f "$INSTALL_REPORT" ]; then cat "$INSTALL_REPORT" >> "$log"; else : > "$INSTALL_REPORT"; fi
  if [ "$rc" = 0 ]; then
    if grep -F 'ALREADY INSTALLED' "$log" >/dev/null; then RESULT="ALREADY INSTALLED (no change)"
    elif grep -F 'DRY RUN: nothing was written' "$log" >/dev/null; then RESULT="DRY RUN (nothing changed)"
    elif grep -F 'result: ROLLED BACK' "$log" >/dev/null; then RESULT="ROLLED BACK"
    elif grep -F 'result: SUCCESS' "$log" >/dev/null; then RESULT="SUCCESS"
    else RESULT="DONE (exit 0)"; fi
  elif grep -F 'FAILURE, ROLLED BACK' "$log" >/dev/null; then RESULT="FAILED, ROLLED BACK"
  elif grep -F 'automatic rollback did not read back' "$log" >/dev/null; then RESULT="FAILED, ROLLBACK DID NOT READ BACK"
  elif grep -F 'fresh install did not read back' "$log" >/dev/null; then RESULT="FAILED (new Mini, nothing to roll back to)"
  else RESULT="STOPPED (nothing changed)"; fi

  # ---------- 7. preview relay ----------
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
    # A dry run writes nothing in HOME: the kit is unpacked in the temp folder instead.
    [ "$DRY" = 0 ] || KIT="$WORK/relay-kit-$ES_BOOT_VERSION"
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

  # ---------- 8. remote access, and what it needs from the Mac ----------
  # A step that cannot finish never stops the run: its line says missing or not checked.
  local CHK_RA="not checked" CHK_SHARING="not checked" CHK_AUTOLOGIN="not checked" CHK_FILEVAULT="not checked"
  boot_mac_states "$WORK"
  if [ "$DRY" = 1 ]; then CHK_RA="not checked (dry run)"
  elif [ "$ROLLBACK" = 1 ]; then CHK_RA="not checked (rollback)"
  elif [[ "$RESULT" != SUCCESS && "$RESULT" != ALREADY* && "$RESULT" != DONE* ]]; then CHK_RA="not checked (the install did not finish)"
  elif [ ! -f "$PL" ]; then CHK_RA="missing (no installed agent that has remote access)"
  else
    info "remote access: checking (the first setup downloads about 16 MB)"
    boot_remote_access "$PL" "$WORK" "$TTY_OUT" "$RA_MAX" "$RA_LOGIN" "$RA_TAILNET"
    info "remote access: $CHK_RA"
  fi

  # ---------- 9. sound speed and Login Items ----------
  local CHK_SOUND="sound speed: not checked" CHK_LOGIN="not checked"
  if [ "$DRY" = 0 ] && [ "$ROLLBACK" = 0 ] && [ -f "$PL" ] && [[ "$RESULT" == SUCCESS || "$RESULT" == ALREADY* || "$RESULT" == DONE* ]]; then
    info "sound speed: checking the audio interface"
    CHK_SOUND="$(boot_sound_speed "$PL" "$WORK")"
    info "login items: if macOS asks to let Terminal control System Events, click Allow (it waits ${LOGIN_MAX} seconds)"
    boot_login_items "$BOOT_OSASCRIPT" "$HOME/Library/Application Support/es-mini-agent/login-items.json" "$LOGIN_MAX" "$WORK"
  fi

  # ---------- 10. report ----------
  local EXIT=0 SUMMARY
  case "$RESULT" in
    SUCCESS|ALREADY*|DRY*|DONE*|ROLLED\ BACK) EXIT=0 ;;
    STOPPED*) EXIT=1 ;;
    *) EXIT=2 ;;
  esac
  [ "$EXIT" != 0 ] || [ "$RELAY_RC" = 0 ] || EXIT=3
  case "$EXIT" in
    0) SUMMARY="${GRN}${BOLD}DONE${RST}: agent $RESULT; preview relay $RELAY" ;;
    1) SUMMARY="${RED}${BOLD}STOPPED${RST}: nothing was changed. Read the [error] line above, fix it, run the same line again."
       [ "$CODE_USED" = "not used" ] || SUMMARY="${RED}${BOLD}STOPPED${RST}: the agent was not installed. Read the [error] line above, fix it, run the same line again."
       [ -z "$PREP_DID" ] || SUMMARY="${RED}${BOLD}STOPPED${RST}: the agent was not installed (what the prep installed stays). Read the [error] line above, fix it, run the same line again."
       [ "$CODE_USED" = "not used" ] || SUMMARY="$SUMMARY The setup code is used up: ask Anna for a new one first." ;;
    2) SUMMARY="${RED}${BOLD}INSTALL FAILED${RST}: agent $RESULT. Send Anna this whole window." ;;
    3) SUMMARY="${YLW}${BOLD}AGENT DONE, RELAY FAILED${RST}: the agent is fine ($RESULT). Send Anna this whole window." ;;
  esac
  # Room check: what the installed agent will do for uploads, lights and mics, read back from
  # its plist (addresses and names only, never a password or key). Each line has a state.
  local NEED_STORAGE=0
  local CHK_UP="not checked" CHK_LIGHTS="not checked" CHK_MICS="not checked" pv
  pval() { /usr/libexec/PlistBuddy -c "Print :EnvironmentVariables:$1" "$PL" 2>/dev/null || true; }
  if [ "$DRY" = 1 ]; then CHK_UP="not checked (dry run)"; CHK_LIGHTS="$CHK_UP"; CHK_MICS="$CHK_UP"
  elif [ "$ROLLBACK" = 1 ]; then :
  # The plist only says what the new agent will do when the install finished. After a failed
  # or stopped one the old agent runs on, so no line may say "on".
  elif [[ "$RESULT" != SUCCESS && "$RESULT" != ALREADY* && "$RESULT" != DONE* ]]; then
    CHK_UP="not checked (the install did not finish)"; CHK_LIGHTS="$CHK_UP"; CHK_MICS="$CHK_UP"
  elif [ ! -f "$PL" ]; then :
  else
    pv="$(pval S3_ENDPOINT)"; [ -n "$pv" ] || pv="$(pval R2_ENDPOINT)"
    if [ -z "$(pval S3_BUCKET)$(pval R2_BUCKET)" ]; then CHK_UP="missing: no upload bucket, recordings stay on this Mini (tell Anna)"; NEED_STORAGE=1
    elif [ -z "$pv" ]; then CHK_UP="missing: no storage address, recordings stay on this Mini (tell Anna)"; NEED_STORAGE=1
    # The agent uploads only with both keys as well (server.js isStorageConfigured). Presence
    # only: a key is never put in a variable or on a line.
    elif [ -z "$(pval S3_ACCESS_KEY_ID)$(pval R2_ACCESS_KEY_ID)" ] || [ -z "$(pval S3_SECRET_ACCESS_KEY)$(pval R2_SECRET_ACCESS_KEY)" ]; then
      CHK_UP="missing: no storage keys, recordings stay on this Mini (tell Anna)"; NEED_STORAGE=1
    else CHK_UP="on (${pv#https://})"; fi
    pv="$(pval POWER_STRIP_URL)"
    if [ -z "$pv" ]; then CHK_LIGHTS="missing: no power strip address, the app cannot switch the lights"
    elif pv="$(boot_strip_url "$pv")"; then
      CHK_LIGHTS="power strip $pv"
      [ -n "$(pval POWER_STRIP_USER)" ] || CHK_LIGHTS="$CHK_LIGHTS (no user name: the strip may refuse)"
    else CHK_LIGHTS="not usable: the power strip address is not an http address (tell Anna)"; fi
    pv="$(pval AUDIO_MICS)"
    if [ -z "$pv" ]; then CHK_MICS="Mic 1 to Mic 4 (the default four)"
    elif pv="$(boot_mic_list "$pv")"; then CHK_MICS="$pv"
    else CHK_MICS="not usable: the agent checks the default four (tell Anna)"; fi
  fi
  local ROOM_LINES="room read-back: $CHK_UP"
  if [[ "$CHK_UP" != "not checked"* ]] && [ "$ROLLBACK" = 0 ] && [ -f "$PL" ]; then
    info "room read-back: reading OBS, sound and power settings"
    ROOM_LINES="$(boot_room_report "$PL" "$WORK")"
  elif [ "$ROLLBACK" = 1 ]; then ROOM_LINES="room read-back: not checked (rollback)"
  fi
  REPORTED=1
  # What to do next comes first, so the report is one block at the very end.
  if [ "$NEED_STORAGE" = 1 ]; then
    cat <<'EOF'
NEXT for uploads: Anna sends a storage file (es-r2.env). Save it to Downloads, then run this line.
No new setup code is needed. Delete the file afterwards.
  curl -fsSL https://evrybdystudios.com/install/mini | bash -s -- --storage ~/Downloads/es-r2.env
EOF
  fi
  case "$CHK_RA" in
    missing*|sign-in*)
      cat <<'EOF'
NEXT for remote access: run this line with the account Anna gives you in place of ACCOUNT, and
open the link it shows. No new setup code is needed.
  curl -fsSL https://evrybdystudios.com/install/mini | bash -s -- --remote-login ACCOUNT
EOF
      ;;
  esac
  printf '%s\n' "$SUMMARY"
  # From install.sh's own report: the versions, the backups, its warnings and the way back.
  local INSTALL_LINES
  INSTALL_LINES="$(grep -E '^(agent: |backup: |old runtime backup: |OBS settings backup: |obs boot cleanup: |reopen lists: |restored from: |warnings: |rollback: )' "$INSTALL_REPORT" | sed 's/^agent: /agent version: /' || true)"
  case "$INSTALL_LINES" in
    *"rollback: "*) ;;
    *) INSTALL_LINES="${INSTALL_LINES:+$INSTALL_LINES
}rollback: none from this run" ;;
  esac
  cat <<EOF

===== ES MINI STARTER REPORT =====
starter release: $ES_BOOT_VERSION  commit: $ES_BOOT_COMMIT
mode: $MODE$( [ "$DRY" = 1 ] && echo ' (dry run)')
setup code: $CODE_USED
prep installed:$( if [ "$MODE" != new ]; then echo ' not run (this Mini is already set up)'; elif [ -z "$PREP_DID" ]; then echo ' nothing'; else echo "$PREP_DID"; fi )
room values typed (names only):${ASKED:- none}$( [ "${OBS_PW_READ:-0}" = 1 ] && echo '
read from OBS (names only): OBS_WS_PASSWORD' )
agent: $RESULT
$INSTALL_LINES
preview relay: $RELAY
uploads: $CHK_UP
lights: $CHK_LIGHTS
mics: $CHK_MICS
remote access: $CHK_RA
screen sharing: $CHK_SHARING
automatic login: $CHK_AUTOLOGIN
FileVault: $CHK_FILEVAULT
$CHK_SOUND
login items: $CHK_LOGIN
$ROOM_LINES
time (UTC): $(date -u +%Y-%m-%dT%H:%M:%SZ)
===== END OF REPORT =====
EOF
  [ "$EXIT" != 0 ] || printf 'Send Anna everything between ===== ES MINI STARTER REPORT ===== and ===== END OF REPORT =====\n'
  exit "$EXIT"
}

main "$@"
