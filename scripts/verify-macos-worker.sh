#!/bin/bash
set -euo pipefail
app="$1"
worker="$app/Contents/Resources/claudo-dictation"
supported="$(/usr/libexec/PlistBuddy -c 'Print LSMinimumSystemVersion' "$app/Contents/Info.plist")"
worker_min="$(/usr/bin/vtool -show-build "$worker" | awk '/^[[:space:]]*minos / {print $2}')"
test -n "$worker_min"
awk -v full="$supported" -v worker="$worker_min" 'BEGIN {
  split(full,f,"."); split(worker,w,".");
  for (i=1;i<=3;i++) {
    if (+w[i] < +f[i]) exit 0;
    if (+w[i] > +f[i]) exit 1;
  }
}'
