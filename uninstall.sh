#!/usr/bin/env bash
# es-mini-agent — uninstaller.
# Stops the launchd job, removes the LaunchAgent plist, turns remote access off
# (docs/REMOTE-ACCESS.md), and kills any cloudflared quick tunnel that was pointed
# at the agent. Does NOT delete the project folder or the log files.

set -euo pipefail

BOLD=$'\033[1m'; GRN=$'\033[32m'; YLW=$'\033[33m'; RST=$'\033[0m'
info() { printf '[es-mini-agent] %s\n' "$*"; }
ok()   { printf '%s[ok]%s %s\n' "$GRN" "$RST" "$*"; }
warn() { printf '%s[warn]%s %s\n' "$YLW" "$RST" "$*"; }

PLIST_PATH="$HOME/Library/LaunchAgents/com.es.mini-agent.plist"
OBS_LAUNCHER_PLIST_PATH="$HOME/Library/LaunchAgents/com.es.obs-launcher.plist"

# 1. Unload the launchd job (ignore errors — it may not be loaded).
if [[ -f "$PLIST_PATH" ]]; then
  info "Unloading launchd job..."
  launchctl unload "$PLIST_PATH" >/dev/null 2>&1 || true
  ok "launchd job unloaded (or was not loaded)."
else
  warn "No plist at $PLIST_PATH — nothing to unload."
fi

# 2. Remove the plist file.
if [[ -f "$PLIST_PATH" ]]; then
  rm -f "$PLIST_PATH"
  ok "Removed $PLIST_PATH"
else
  info "Plist already gone."
fi

# Remote access (op remote_access) is its own launchd job: without the agent nothing
# watches who is signed in, so it goes too. Does nothing on a Mini that never had it.
RA_LABEL="com.es.remote-access"
RA_PLIST="$HOME/Library/LaunchAgents/$RA_LABEL.plist"
RA_DIR="$HOME/Library/Application Support/es-remote-access"
if [[ -f "$RA_PLIST" || -d "$RA_DIR" ]]; then
  info "Turning remote access off..."
  if [[ -f "$RA_PLIST" ]]; then
    launchctl unload "$RA_PLIST" >/dev/null 2>&1 || true
  fi
  if launchctl list "$RA_LABEL" >/dev/null 2>&1; then
    launchctl remove "$RA_LABEL" >/dev/null 2>&1 || true
  fi
  rm -f "$RA_PLIST"
  rm -rf "$RA_DIR"
  if launchctl list "$RA_LABEL" >/dev/null 2>&1; then
    warn "Remote access is STILL RUNNING. Run: launchctl remove $RA_LABEL"
  else
    ok "Remote access off. Also delete this machine in the Tailscale console."
  fi
fi

# Remove the optional OBS launcher without stopping an OBS process that is
# already running.
if [[ -f "$OBS_LAUNCHER_PLIST_PATH" ]]; then
  info "Unloading optional OBS launcher..."
  launchctl unload "$OBS_LAUNCHER_PLIST_PATH" >/dev/null 2>&1 || true
  rm -f "$OBS_LAUNCHER_PLIST_PATH"
  rm -f "$HOME/Library/Application Support/es-mini-agent/obs-launcher.sh"
  # install.sh --obs-launcher turned macOS session restore off; give it back.
  defaults delete com.apple.loginwindow TALLogoutSavesState >/dev/null 2>&1 || true
  defaults delete com.apple.loginwindow LoginwindowLaunchesRelaunchApps >/dev/null 2>&1 || true
  ok "Removed $OBS_LAUNCHER_PLIST_PATH (macOS session restore back to default)"
else
  info "Optional OBS launcher already gone."
fi

# Boot cleanup job and the locked "apps to reopen" lists (need the Mac password).
SYS="${ES_MINI_SYS_ROOT:-}"
if [[ -n "$SYS" || "$HOME" == "/Users/$(id -un)" ]]; then
  if [[ -f "$SYS/Library/LaunchDaemons/com.es.obs-preboot.plist" ]]; then
    sudo launchctl bootout system/com.es.obs-preboot >/dev/null 2>&1 || true
    sudo rm -f "$SYS/Library/LaunchDaemons/com.es.obs-preboot.plist" "$SYS/Library/Application Support/es-mini-agent/obs-preboot.sh" \
      && ok "Removed the OBS boot cleanup job" || warn "Could not remove the OBS boot cleanup job"
  fi
  for f in "$HOME/Library/Preferences/ByHost"/com.apple.loginwindow.*.plist \
    "$HOME/Library/Group Containers/group.com.apple.loginwindow.persistent-apps/persistantApps"; do
    [[ -f "$f" && ! -L "$f" ]] || continue
    case "$(ls -lO "$f" 2>/dev/null || true)" in
      *uchg*) { sudo chflags nouchg "$f" && sudo rm -f "$f"; } && ok "Unlocked a macOS reopen list" || warn "Could not unlock $f" ;;
    esac
  done
fi

# 3. Kill any cloudflared quick tunnel pointed at a local agent.
# We match any 'cloudflared tunnel --url http://localhost' process — this
# covers both default port 8787 and any custom PORT.
if command -v pgrep >/dev/null 2>&1; then
  # -f matches full command line.
  TUNNEL_PIDS="$(pgrep -f 'cloudflared[^\n]*tunnel[^\n]*--url[[:space:]]+http://localhost' || true)"
  if [[ -n "$TUNNEL_PIDS" ]]; then
    info "Stopping cloudflared quick tunnel(s): $TUNNEL_PIDS"
    # shellcheck disable=SC2086
    kill $TUNNEL_PIDS 2>/dev/null || true
    sleep 1
    # Force-kill anything still hanging around.
    STILL="$(pgrep -f 'cloudflared[^\n]*tunnel[^\n]*--url[[:space:]]+http://localhost' || true)"
    if [[ -n "$STILL" ]]; then
      # shellcheck disable=SC2086
      kill -9 $STILL 2>/dev/null || true
    fi
    ok "cloudflared tunnel stopped."
  else
    info "No cloudflared quick tunnel was running."
  fi
else
  warn "pgrep not available — skipping cloudflared cleanup."
fi

cat <<EOF

${BOLD}es-mini-agent has been uninstalled.${RST}

  - The launchd LaunchAgent is gone; it will NOT auto-start at next login.
  - Runtime folders, logs and backups were kept (nothing under
    ~/es-mini-agent-runtimes, ~/es-backups or ~/Documents/es-mini-agent was deleted).

To reinstall later, use the pinned installer: docs/INSTALL.md ("Fresh Mini").

EOF
