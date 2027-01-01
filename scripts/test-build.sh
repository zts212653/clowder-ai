#!/usr/bin/env bash
# Exercise the real recipes with a compiler that truncates its output, even on failure.
set -euo pipefail
makefile="$PWD/Makefile"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cd "$work"
mkdir -p bin internal/server/webdist build/desktop/darwin
touch internal/server/webdist/index.html build/desktop/darwin/{Info.plist,icons.icns}
export PATH="$work/bin:$PATH"
for tool in codesign xattr hdiutil; do ln -s /usr/bin/true "bin/$tool"; done
cat > bin/go <<'GO'
#!/bin/sh
if [ "$1" = env ]; then echo arm64; exit; fi
if [ "$1" = version ] && [ "$2" = -m ]; then cat "$3"; exit 0; fi
while [ "$#" -gt 1 ] && [ "$1" != -o ]; do shift; done
echo new > "$2"
exit "${FAIL_BUILD:-0}"
GO
chmod +x bin/go
fail() { echo "$*" >&2; exit 1; }
run_make() { make -s -f "$makefile" -o build-web SKIP_WEB_BUILD=1 CODESIGN_IDENTITY=- "$@"; }

# Hard links keep the old inode observable, even when its original path is replaced.
for name in clowder clowder-desktop; do
  echo old > "bin/$name"
  ln "bin/$name" "$name.old"
done
echo release > "prebuilt cli"
run_make desktop-macos PREBUILT_CLI="prebuilt cli"
cmp "prebuilt cli" "bin/Clowder AI.app/Contents/Resources/bin/clowder"
for name in clowder clowder-desktop; do
  [[ bin/$name -ef $name.old && $(cat "$name.old") == old ]] || fail "Packaging replaced bin/$name"
done

if FAIL_BUILD=1 run_make build 2>/dev/null; then fail "Ignored compiler failure"; fi
[[ bin/clowder -ef clowder.old && $(cat clowder.old) == old ]] || fail "Failed build changed CLI"
run_make build
[[ $(cat bin/clowder) == new && $(cat clowder.old) == old ]] || fail "Build overwrote live CLI"
ln bin/clowder before-desktop
run_make desktop-macos
[[ ! bin/clowder -ef before-desktop && $(cat clowder-desktop.old) == old ]] || fail "Desktop build overwrote live binaries"
cmp bin/clowder "bin/Clowder AI.app/Contents/Resources/bin/clowder"
cmp bin/clowder-desktop "bin/Clowder AI.app/Contents/MacOS/clowder-desktop"

# deploy-relay with PREBUILT_BIN reuses the binary without invoking go or deleting the source file.
cat > bin/scp <<'SCP'
#!/bin/sh
printf '%s\n' "$@" > "$SCP_LOG"
SCP
cat > bin/ssh <<'SSH'
#!/bin/sh
printf '%s\n' "$@" > "$SSH_LOG"
SSH
chmod +x bin/scp bin/ssh
export SCP_LOG="$work/scp.log" SSH_LOG="$work/ssh.log"
printf '\tbuild\tGOOS=linux\n\tbuild\tGOARCH=amd64\n' > "relay bin"
FAIL_BUILD=1 make -s -f "$makefile" deploy-relay RELAY_HOST=relay-host PREBUILT_BIN="relay bin"
grep -qx "relay bin" "$SCP_LOG" || fail "deploy-relay PREBUILT_BIN did not upload prebuilt binary"
grep -qx "relay-host:/tmp/clowder-linux-amd64" "$SCP_LOG" || fail "deploy-relay PREBUILT_BIN wrong scp destination"
grep -qx "relay-host" "$SSH_LOG" || fail "deploy-relay PREBUILT_BIN did not run remote restart"
grep -q "GOOS=linux" "relay bin" || fail "deploy-relay PREBUILT_BIN modified or deleted source binary"
rm -f "$SCP_LOG" "$SSH_LOG"
printf '\tbuild\tGOOS=darwin\n\tbuild\tGOARCH=arm64\n' > "darwin bin"
if make -s -f "$makefile" deploy-relay RELAY_HOST=relay-host PREBUILT_BIN="darwin bin" 2>/dev/null; then
  fail "deploy-relay accepted non-linux/amd64 PREBUILT_BIN"
fi
[[ ! -e "$SCP_LOG" && ! -e "$SSH_LOG" ]] || fail "deploy-relay ran scp/ssh for wrong-arch PREBUILT_BIN"
if make -s -f "$makefile" deploy-relay RELAY_HOST=relay-host PREBUILT_BIN="missing-bin" 2>/dev/null; then
  fail "deploy-relay accepted missing PREBUILT_BIN"
fi
run_make deploy-relay RELAY_HOST=relay-host
grep -qx "bin/clowder-linux-amd64" "$SCP_LOG" || fail "default deploy-relay did not build and upload bin/clowder-linux-amd64"
[[ ! -e bin/clowder-linux-amd64 ]] || fail "default deploy-relay left bin/clowder-linux-amd64 behind"
