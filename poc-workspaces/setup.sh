#!/usr/bin/env bash
# Recreate the two local worktrees that stand in for two machines.
#
# These are NOT committed: they are git repos, and nesting them inside this one
# breaks in confusing ways. This script rebuilds them from scratch, so a fresh
# clone can run the handoff and queue tests.
#
# Safe to re-run — it deletes and recreates. Use it to reset after a test run
# leaves the worktrees dirty.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
cd "$HERE"

echo "==> Removing any existing workspaces"
rm -rf origin.git clientA clientB .wire

echo "==> Creating shared origin"
mkdir -p origin.git
git init --bare -q origin.git

echo "==> Seeding it"
rm -rf .seed && mkdir .seed && cd .seed
git init -q .
git symbolic-ref HEAD refs/heads/main
printf 'export function greet(name) {\n  return `hello, ${name}!`\n}\n\nexport const VERSION = 3\n' > app.js
printf 'node_modules/\n.env\n.tmp/\n' > .gitignore
printf '# demo\n\nShared codebase for the collaborative-sessions POC.\n' > README.md
git add -A
git -c user.name=seed -c user.email=seed@local commit -qm "Initial commit"
git remote add origin ../origin.git
git push -q origin main
cd "$HERE" && rm -rf .seed

echo "==> Cloning two working copies"
git clone -q origin.git clientA/worktree
git clone -q origin.git clientB/worktree

# clientA is the master and carries all four state categories from the design's
# handoff table, so there is something real to transfer.
echo "==> Giving clientA dirty state to hand off"
cd clientA/worktree
printf 'export function farewell(name) {\n  return `bye ${name}`\n}\n' > farewell.js
git add farewell.js
git -c user.name=clientA -c user.email=a@local commit -qm "unpushed commit"
printf 'export function greet(name) {\n  return `hello, ${name}!`\n}\n\nexport const VERSION = 4\n' > app.js
printf 'import { greet } from "./app.js"\nconsole.log(greet("world"))\n' > app.test.js
mkdir -p src && printf 'export const noop = () => {}\n' > src/util.js
printf 'SECRET=do-not-travel\n' > .env
cd "$HERE"

echo
echo "==> Ready"
echo "   clientA (master, dirty):"
git -C clientA/worktree status --short | sed 's/^/     /'
echo "     HEAD $(git -C clientA/worktree rev-parse --short HEAD) (1 unpushed commit)"
echo "   clientB (clean, valid handoff target):"
echo "     HEAD $(git -C clientB/worktree rev-parse --short HEAD)"
echo
echo "   Note: clientB must stay clean to receive a handoff. Re-run this"
echo "   script to reset after a test dirties it."
