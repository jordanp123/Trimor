#!/bin/sh
# runjs.sh BUNDLE -- run one headless test bundle, and end with its exit code: in macOS's
# own JavaScriptCore (osascript) where there is one, in Node everywhere else.
if command -v osascript >/dev/null 2>&1; then exec osascript -l JavaScript "$1"; fi
if command -v node >/dev/null 2>&1; then exec node "$(dirname "$0")/run_bundle.js" "$1"; fi
echo "FAIL: the JavaScript tests need macOS's osascript or Node (Debian and Ubuntu: sudo apt install nodejs)" >&2
exit 127
