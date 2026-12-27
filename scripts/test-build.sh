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
