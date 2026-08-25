#!/usr/bin/env bash
# Outgoing master: snapshot working state into a transferable bundle.
# Design ref: §Handoff — steps 3 (snapshot) and the producing half of 4.
#
# Usage: handoff-out.sh <worktree> <outdir> [<receiver-have-file>]
#
# <receiver-have-file> is an optional file of commit SHAs the receiver already
# has (one per line). This is the negotiation step: without it we bundle the
# full history, with it we bundle only the delta.
set -euo pipefail

WORKTREE="${1:?usage: handoff-out.sh <worktree> <outdir> [have-file]}"
OUTDIR="${2:?usage: handoff-out.sh <worktree> <outdir> [have-file]}"
HAVEFILE="${3:-}"

cd "$WORKTREE"
mkdir -p "$OUTDIR"

echo "==> Step 3: snapshot"

# git stash create makes a commit object holding dirty tracked state without
# putting it on any branch or touching the working tree. This is the whole
# reason we don't need auto-commits.
STASH_SHA="$(git stash create || true)"
if [ -z "$STASH_SHA" ]; then
  # Nothing dirty. Use HEAD so the bundle still carries unpushed commits.
  STASH_SHA="$(git rev-parse HEAD)"
  echo "    no dirty tracked files; snapshotting HEAD $STASH_SHA"
else
  echo "    stash object $STASH_SHA"
fi
echo "$STASH_SHA" > "$OUTDIR/stash-sha"
git rev-parse HEAD > "$OUTDIR/head-sha"

# The stash commit is not on any ref, so bundle would garbage-collect it out.
# Anchor it under refs/handoff so it is reachable and named on the far side.
git update-ref refs/handoff/state "$STASH_SHA"

echo "==> Bundle (delta vs what receiver already has)"
if [ -n "$HAVEFILE" ] && [ -s "$HAVEFILE" ]; then
  # Negotiated: exclude everything the receiver already has.
  NOT_ARGS=()
  while read -r sha; do
    [ -n "$sha" ] && NOT_ARGS+=("--not" "$sha")
  done < "$HAVEFILE"
  git bundle create "$OUTDIR/state.bundle" refs/handoff/state "${NOT_ARGS[@]}" 2>&1 | sed 's/^/    /'
else
  echo "    no receiver-have file; bundling full history"
  git bundle create "$OUTDIR/state.bundle" refs/handoff/state 2>&1 | sed 's/^/    /'
fi

echo "==> Untracked files (excluded by stash create, included deliberately)"
# --exclude-standard means .gitignore is respected: .env and node_modules/
# do NOT travel. Design §Handoff — "Gitignored files: No".
git ls-files --others --exclude-standard -z > "$OUTDIR/untracked-list-z"
UNTRACKED_COUNT=$(tr -cd '\0' < "$OUTDIR/untracked-list-z" | wc -c | tr -d ' ')
if [ "$UNTRACKED_COUNT" -gt 0 ]; then
  tar -czf "$OUTDIR/untracked.tar.gz" --null -T "$OUTDIR/untracked-list-z"
  tr '\0' '\n' < "$OUTDIR/untracked-list-z" | sed 's/^/    + /'
else
  # Keep the tar present-but-empty so the receiver has one less branch.
  tar -czf "$OUTDIR/untracked.tar.gz" -T /dev/null
  echo "    (none)"
fi

# Manifest is what the receiver verifies against before the flip.
{
  echo "stash=$STASH_SHA"
  echo "head=$(git rev-parse HEAD)"
  echo "branch=$(git rev-parse --abbrev-ref HEAD)"
  echo "untracked_count=$UNTRACKED_COUNT"
  echo "bundle_bytes=$(wc -c < "$OUTDIR/state.bundle" | tr -d ' ')"
  echo "tar_bytes=$(wc -c < "$OUTDIR/untracked.tar.gz" | tr -d ' ')"
} > "$OUTDIR/manifest"

echo "==> Snapshot ready in $OUTDIR"
sed 's/^/    /' "$OUTDIR/manifest"
echo
echo "    NOTE: outgoing master retains all state until the flip is acked."
echo "    refs/handoff/state still exists here; nothing has been deleted."
