#!/bin/bash
# Build the Mini release package from committed code only.
#
# Usage: scripts/build-mini-package.sh <repo> <out-dir> <commit> <version> [<tools-commit>]
#   <repo>          path to an es-mini-agent git checkout (read-only: git archive / git show)
#   <out-dir>       where to write the package (created if missing)
#   <commit>        any commit-ish; resolved to the full SHA (the agent that is installed)
#   <version>       must equal package.json "version" and server.js AGENT_VERSION at <commit>
#   <tools-commit>  where install.sh, bootstrap.sh and the relay kit come from (default <commit>).
#                   The release installer has always been a reviewed later commit than the
#                   agent (v2026.11.05-1: agent 20230f2, install.sh from the v2 branch).
#
# Output in <out-dir>:
#   es-mini-agent-<V>-<c7>.tar      the package (prefix es-mini-agent-<V>-<c7>/)
#   SHA256SUMS-files-<V>.txt        per-file hashes (from git blobs, cross-checked against the tar)
#   SHA256SUMS-archive.txt          "<tar sha>  <tar name>"
#   install.sh                      the installer release asset (from <tools-commit>)
#   relay-kit-<V>.tar               scripts/install-preview-relay.sh + relay/ files (from
#                                   <tools-commit>; only when they exist there)
#   bootstrap.sh                    the one-line starter, stamped with this release's values
#                                   (only when <tools-commit> has bootstrap.sh)
#   RELEASE.txt                     version, commit, tar sha, file count, tools commit,
#                                   installer/bootstrap/relay sha (or none), built-at (UTC)
#
# The stamping happens outside the tar: the agent tar for a commit never changes.
#
# The tar is reproducible: git archive of a commit is byte-stable (mtime = commit time,
# pax header = commit id), so the same commit always gives the same tar SHA-256.
# 20230f2 / 2026.11.05-1 -> a62d02a7d2d1a1c24f61383f5361a42f1a7a22c87da969af4f09addf8ab3c802.
#
# Never run this on the Mini's live install. bash 3.2 safe.
set -euo pipefail

if [ "$#" -ne 4 ] && [ "$#" -ne 5 ]; then
  echo "usage: $0 <repo> <out-dir> <commit> <version> [<tools-commit>]" >&2
  exit 2
fi
REPO="$1"; OUT="$2"; REV="$3"; V="$4"; TOOLS_REV="${5:-$3}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

case "$V" in
  *[!0-9A-Za-z.-]*|'') echo "bad version: $V" >&2; exit 2 ;;
esac

C="$(git -C "$REPO" rev-parse --verify "$REV^{commit}")"
TC="$(git -C "$REPO" rev-parse --verify "$TOOLS_REV^{commit}")"
C7="$(printf '%s' "$C" | cut -c1-7)"
NAME="es-mini-agent-$V-$C7"

PKG_V="$(git -C "$REPO" show "$C:package.json" | sed -n 's/.*"version": "\(.*\)".*/\1/p')"
if [ "$PKG_V" != "$V" ]; then
  echo "package.json version at $C7 is '$PKG_V', not '$V'" >&2; exit 1
fi
# grep without -q: an early exit would SIGPIPE git show and trip pipefail.
if ! git -C "$REPO" show "$C:server.js" | grep -F "const AGENT_VERSION = '$V';" >/dev/null; then
  echo "server.js at $C7 does not declare AGENT_VERSION = '$V'" >&2; exit 1
fi

MODS=()
while IFS= read -r line; do
  line="${line%%#*}"; line="$(printf '%s' "$line" | tr -d ' \t\r')"
  [ -n "$line" ] && MODS+=("$line")
done < <(git -C "$REPO" show "$C:modules.txt")
if [ "${#MODS[@]}" -eq 0 ]; then echo "modules.txt at $C7 lists no modules" >&2; exit 1; fi

# Completeness (fleet-release/1): every local require('./x') in a listed module must itself be
# listed, so a module missing from modules.txt fails the BUILD, not a Mini's boot.
for m in "${MODS[@]}"; do
  case "$m" in *.js) ;; *) echo "modules.txt at $C7 lists a non-.js entry: $m" >&2; exit 1 ;; esac
done
for m in "${MODS[@]}"; do
  git -C "$REPO" cat-file -e "$C:$m" 2>/dev/null || continue   # reported as missing below
  while IFS= read -r dep; do
    [ -n "$dep" ] || continue
    dep="${dep%.js}.js"
    found=0
    for x in "${MODS[@]}"; do [ "$x" = "$dep" ] && found=1; done
    [ "$found" = 1 ] || { echo "$m requires ./$dep, which modules.txt at $C7 does not list" >&2; exit 1; }
  done < <(git -C "$REPO" show "$C:$m" | grep -o "require(['\"]\./[A-Za-z0-9._-]*['\"])" | sed -E "s/require\(['\"]\.\/([A-Za-z0-9._-]*)['\"]\)/\1/" | sort -u || true)
done

FILES=("${MODS[@]}" modules.txt package.json install.sh uninstall.sh obs-launcher.sh com.es.obs-launcher.plist)
for f in "${FILES[@]}"; do
  git -C "$REPO" cat-file -e "$C:$f" || { echo "missing at $C7: $f" >&2; exit 1; }
done

mkdir -p "$OUT"
TAR="$NAME.tar"
SUMS="SHA256SUMS-files-$V.txt"
git -C "$REPO" archive --format=tar --prefix="$NAME/" "$C" "${FILES[@]}" > "$OUT/$TAR"

: > "$OUT/$SUMS"
for f in "${FILES[@]}"; do
  printf '%s  %s\n' "$(git -C "$REPO" show "$C:$f" | shasum -a 256 | cut -d' ' -f1)" "$f" >> "$OUT/$SUMS"
done

# Cross-check: files extracted from the tar must equal the git blobs, and nothing extra.
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
tar -xf "$OUT/$TAR" -C "$TMP"
(cd "$TMP/$NAME" && shasum -a 256 -c "$OUT/$SUMS" >/dev/null)
N="$(cd "$TMP/$NAME" && find . -type f | wc -l | tr -d ' ')"
if [ "$N" != "${#FILES[@]}" ]; then
  echo "tar has $N files, expected ${#FILES[@]}" >&2; exit 1
fi

TAR_SHA="$(cd "$OUT" && shasum -a 256 "$TAR" | cut -d' ' -f1)"
(cd "$OUT" && printf '%s  %s\n' "$TAR_SHA" "$TAR" > SHA256SUMS-archive.txt)

# ---------- release tools (outside the tar) ----------
git -C "$REPO" cat-file -e "$TC:install.sh" || { echo "missing at ${TC:0:7}: install.sh" >&2; exit 1; }
git -C "$REPO" show "$TC:install.sh" > "$OUT/install.sh"
INST_SHA="$(shasum -a 256 "$OUT/install.sh" | cut -d' ' -f1)"

RELAY_FILES=(scripts/install-preview-relay.sh relay/mediamtx.yml relay/com.es.preview-relay.plist)
RELAY_NAME="relay-kit-$V.tar"; RELAY_SHA=none; RELAY_OUT=none
if git -C "$REPO" cat-file -e "$TC:scripts/install-preview-relay.sh" 2>/dev/null; then
  for f in "${RELAY_FILES[@]}"; do
    git -C "$REPO" cat-file -e "$TC:$f" || { echo "relay kit: missing at ${TC:0:7}: $f" >&2; exit 1; }
  done
  git -C "$REPO" archive --format=tar "$TC" "${RELAY_FILES[@]}" > "$OUT/$RELAY_NAME"
  RELAY_SHA="$(shasum -a 256 "$OUT/$RELAY_NAME" | cut -d' ' -f1)"; RELAY_OUT="$RELAY_NAME"
fi

BOOT_SHA=none
if git -C "$REPO" cat-file -e "$TC:bootstrap.sh" 2>/dev/null; then
  git -C "$REPO" show "$TC:bootstrap.sh" > "$TMP/bootstrap.template.sh"
  if git -C "$REPO" cat-file -e "$TC:scripts/stamp-bootstrap.sh" 2>/dev/null; then
    git -C "$REPO" show "$TC:scripts/stamp-bootstrap.sh" > "$TMP/stamp-bootstrap.sh"
  else
    cp "$HERE/stamp-bootstrap.sh" "$TMP/stamp-bootstrap.sh"
  fi
  /bin/bash "$TMP/stamp-bootstrap.sh" "$TMP/bootstrap.template.sh" "$OUT/bootstrap.sh" "$V" "$C" "$TAR_SHA" "$INST_SHA" "$RELAY_SHA"
  BOOT_SHA="$(shasum -a 256 "$OUT/bootstrap.sh" | cut -d' ' -f1)"
fi
{
  echo "version=$V"
  echo "commit=$C"
  echo "tar=$TAR"
  echo "tar_sha256=$TAR_SHA"
  echo "sums=$SUMS"
  echo "files=${#FILES[@]}"
  echo "modules=${#MODS[@]}"
  echo "tools_commit=$TC"
  echo "installer_sha256=$INST_SHA"
  echo "relay_kit=$RELAY_OUT"
  echo "relay_sha256=$RELAY_SHA"
  echo "bootstrap_sha256=$BOOT_SHA"
  echo "built_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
} > "$OUT/RELEASE.txt"

echo "files=${#FILES[@]} modules=${#MODS[@]}"
cat "$OUT/SHA256SUMS-archive.txt"
echo "tools=${TC:0:7} installer=$INST_SHA relay=$RELAY_SHA bootstrap=$BOOT_SHA"
