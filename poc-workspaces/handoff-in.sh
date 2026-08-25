#!/usr/bin/env bash
# Incoming master: verify the snapshot, then materialize it.
# Design ref: §Handoff — steps 4 (verify), 6 (establish).
#
# Usage: handoff-in.sh <worktree> <indir>
#
# Exit code is the signal: nonzero means DO NOT FLIP. The role stays with the
# outgoing master and they can reconstitute. This is invariant 4 in script form.
set -euo pipefail

WORKTREE="${1:?usage: handoff-in.sh <worktree> <indir>}"
INDIR="${2:?usage: handoff-in.sh <worktree> <indir>}"

cd "$WORKTREE"

echo "==> Step 4a: precondition — target worktree must be clean"
# stash apply onto a dirty tree can conflict. Catching it here means the
# failure happens BEFORE the flip, which is the whole point of the ordering.
if [ -n "$(git status --porcelain)" ]; then
  echo "    FAIL: target worktree is dirty. Refusing."
  git status --short | sed 's/^/      /'
  exit 1
fi
echo "    clean"

echo "==> Step 4b: verify bundle"
if ! git bundle verify "$INDIR/state.bundle" 2>&1 | sed 's/^/    /'; then
  echo "    FAIL: bundle did not verify. Refusing. DO NOT FLIP."
  exit 1
fi

echo "==> Step 4c: verify manifest against delivered bytes"
# shellcheck disable=SC1090
source "$INDIR/manifest"
ACTUAL_BUNDLE=$(wc -c < "$INDIR/state.bundle" | tr -d ' ')
ACTUAL_TAR=$(wc -c < "$INDIR/untracked.tar.gz" | tr -d ' ')
if [ "$ACTUAL_BUNDLE" != "$bundle_bytes" ] || [ "$ACTUAL_TAR" != "$tar_bytes" ]; then
  echo "    FAIL: byte count mismatch (truncated transfer). DO NOT FLIP."
  echo "      bundle: expected $bundle_bytes got $ACTUAL_BUNDLE"
  echo "      tar:    expected $tar_bytes got $ACTUAL_TAR"
  exit 1
fi
echo "    bundle $ACTUAL_BUNDLE bytes, tar $ACTUAL_TAR bytes — match"

echo "==> Step 6a: fetch objects from bundle"
git fetch -q "$INDIR/state.bundle" 'refs/handoff/*:refs/handoff/*'
if ! git cat-file -e "$stash" 2>/dev/null; then
  echo "    FAIL: stash object $stash not present after fetch. DO NOT FLIP."
  exit 1
fi
echo "    stash object $stash present locally"

echo "==> Step 6b: move to the master's HEAD commit"
# Unpushed commits from the outgoing master arrive in the bundle and must be
# checked out before the stash (whose parent is that HEAD) can apply.
git checkout -q "$head"
git branch -q -f "$branch" "$head" 2>/dev/null || true
git checkout -q "$branch"
echo "    HEAD now $(git rev-parse --short HEAD) on $branch"

echo "==> Step 6c: apply dirty tracked state"
if ! git stash apply -q "$stash" 2>&1 | sed 's/^/    /'; then
  echo "    FAIL: stash did not apply cleanly. DO NOT FLIP."
  exit 1
fi
echo "    applied"

echo "==> Step 6d: unpack untracked files"
if [ "$untracked_count" -gt 0 ]; then
  tar -xzf "$INDIR/untracked.tar.gz" -C .
  echo "    $untracked_count file(s) restored"
else
  echo "    (none)"
fi

echo "==> VERIFIED — safe to flip the role at the server now."
echo "    Gitignored files did NOT travel; run your package install before working."
