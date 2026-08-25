#!/usr/bin/env bash
# Full handoff A -> B, then prove the worktrees match.
# Usage: demo-handoff.sh [A-worktree] [B-worktree]
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
A="${1:-$HERE/clientA/worktree}"
B="${2:-$HERE/clientB/worktree}"
WIRE="$HERE/.wire"   # stands in for the network hop

rm -rf "$WIRE"; mkdir -p "$WIRE"

echo "############ BEFORE ############"
echo "--- A (master) ---"
git -C "$A" status --short | sed 's/^/  /'
echo "  HEAD $(git -C "$A" rev-parse --short HEAD)"
echo "--- B (slave) ---"
git -C "$B" status --short | sed 's/^/  /'
echo "  HEAD $(git -C "$B" rev-parse --short HEAD)"
echo

echo "############ NEGOTIATION ############"
# B tells A what it already has, so A can bundle only the delta.
# This is the round-trip the design's step 4 implies but does not spell out.
git -C "$B" rev-parse --all > "$WIRE/b-have"
echo "  B advertises $(wc -l < "$WIRE/b-have" | tr -d ' ') ref(s)"
echo

echo "############ OUTGOING (A) ############"
"$HERE/handoff-out.sh" "$A" "$WIRE" "$WIRE/b-have"
echo

echo "############ INCOMING (B) ############"
if ! "$HERE/handoff-in.sh" "$B" "$WIRE"; then
  echo
  echo "!!!! HANDOFF FAILED — role stays with A. A still holds every byte. !!!!"
  exit 1
fi
echo

echo "############ FLIP ############"
echo "  server: masterId = clientB   (only now — invariant 4)"
echo

echo "############ VERIFY: do the worktrees match? ############"
# Compare tracked+untracked content, ignoring .git internals and ignored files.
snapshot() {
  git -C "$1" ls-files --cached --others --exclude-standard -z \
    | tr '\0' '\n' | sort | while read -r f; do
        [ -f "$1/$f" ] && printf '%s  %s\n' "$(shasum -a 256 "$1/$f" | cut -d' ' -f1)" "$f"
      done
}
snapshot "$A" > "$WIRE/a-snap"
snapshot "$B" > "$WIRE/b-snap"

if diff -u "$WIRE/a-snap" "$WIRE/b-snap" > "$WIRE/snap-diff"; then
  echo "  ✓ CONTENT MATCHES — $(wc -l < "$WIRE/a-snap" | tr -d ' ') files identical"
else
  echo "  ✗ MISMATCH:"
  sed 's/^/    /' "$WIRE/snap-diff"
fi

echo
echo "  A HEAD $(git -C "$A" rev-parse --short HEAD)   B HEAD $(git -C "$B" rev-parse --short HEAD)"
echo "  B status:"
git -C "$B" status --short | sed 's/^/    /'

echo
echo "############ VERIFY: gitignored files stayed home ############"
for f in .env node_modules/fake/package.json; do
  if [ -e "$B/$f" ]; then
    echo "  ✗ $f LEAKED to B"
  else
    echo "  ✓ $f absent on B (as designed — B must reinstall deps)"
  fi
done
