# Running the POC

## Prerequisites

- **Node 22+** and **pnpm** (`npm i -g pnpm`)
- **git**
- A **DeepSeek API key** — the agent calls the API directly
- **macOS** for the sandbox. It runs elsewhere, but the daemon logs
  `UNCONFINED` and writes are not contained.

---

## Setup

```bash
pnpm install
./poc-workspaces/setup.sh
```

`setup.sh` creates two local git clones that stand in for two machines. They are
**not committed** — nesting git repos inside this one breaks in confusing ways.
Re-run it any time to reset.

It leaves `clientA` dirty (a modified file, two untracked files, one unpushed
commit) so there is real state to hand off, and `clientB` clean so it can
receive one.

Then add your key:

```bash
echo 'DEEPSEEK_API_KEY=sk-your-key-here' > .env
```

`.env` is gitignored. Without it everything still starts, but a message comes
back `rejected` with `DEEPSEEK_API_KEY is not set`.

---

## Start it

```bash
pnpm dev
```

One command, three processes: relay on `:8787`, UI on `:5173`, and a daemon
attached to `clientA/worktree` as conversation `demo`. Ctrl-C stops all three.

Open **two browser tabs** — the `?as=` label is the participant identity:

```
http://localhost:5173/?as=alice&conv=demo
http://localhost:5173/?as=bob&conv=demo
```

The first non-daemon participant to join becomes master.

---

## What to try

### 1. Two people, one agent

Type in either tab. Both see the message with the same sequence number, and the
agent's reply streams to both. Ask it to change something:

> Add a `multiply(a, b)` function to app.js

Watch the **Sandbox output** pane show the tool calls, and **File changes** list
`M app.js`. Click the file for a diff rendered from the master's disk — bob has
no copy of that file anywhere.

### 2. Access levels

As master, use the dropdown next to the other participant: `read` → `write` →
`execute`. Then from that tab:

> Run this command: echo hello

At `read` or `write` it is refused with a reason. At `execute` it runs. The
master is always at `execute` — it is their machine.

### 3. Turn staleness

Send from alice, then immediately from bob, both touching the same thing:

- alice: *"change greet to return UPPERCASE"*
- bob: *"change greet to return lowercase"*

Bob's turn queues behind alice's. When it comes up, the tree has moved beneath
it, and bob sees:

```
⚠ possible conflict · 1 turn ran first
The queued instruction to make greet return lowercase directly contradicts
the just-applied change that made it return uppercase in app.js.
[Run anyway] [Withdraw]
```

Only bob can resolve it — others see "waiting for sender to decide…". After 60s
with no answer it proceeds with a note, so one absent person cannot freeze the
conversation.

### 4. Handoff

Needs a second daemon, since the role follows the worktree — handoff targets are
daemons, not browser tabs.

Stop `pnpm dev` (Ctrl-C) and use two terminals instead:

```bash
# terminal 1 — relay + UI
pnpm dev:server & pnpm dev:client

# terminal 2 — both daemons, on clientA and clientB
pnpm dev:pair
```

Now the master's header shows **"Hand off to ▾"** listing `dA` and `dB`. Pick
`dB`. clientA's uncommitted work moves to clientB in a ~900-byte delta bundle,
and the role flips only after clientB has verified every byte.

Confirm it actually moved:

```bash
git -C poc-workspaces/clientB/worktree status --short
```

It matches what clientA had. `.env` deliberately did not travel.

---

## Verify

The stack must be running for most of these.

```bash
# no daemon needed
npx tsx packages/client/test-store.mjs        # 18 — store + reconciliation
npx tsx packages/client/test-persist.mjs      #  8 — IndexedDB
npx tsx packages/daemon/test-sandbox.mjs      #  8 — kernel boundary

# needs the stack
node packages/server/test-relay.mjs           #  8 — ordering, invariants
node packages/daemon/test-files.mjs demo      #  5 — remote diffs

# needs a daemon on that conversation
node packages/daemon/test-queue.mjs demo      #  6 — staleness + conflict
node packages/daemon/test-roles.mjs demo      #  8 — access levels
```

Handoff needs two daemons (see above), then:

```bash
node packages/daemon/test-handoff.mjs demo dA dB
node packages/daemon/test-handoff.mjs demo dB dA --expect-refusal
```

**`test-roles.mjs` is flaky, and it is the model rather than the gate.** Runs
vary 5/8–8/8. Every failure is the agent answering in prose without attempting
the tool; when it does attempt one the decision is always correct. Re-run before
investigating.

---

## Troubleshooting

**"Request handoff" instead of "Hand off ▾"** — you are not master. The role
never moves on its own, so if the previous master went offline the conversation
is frozen by design. Use a fresh `?conv=` to become master.

**Handoff dropdown is disabled** — only one daemon is attached. Start a second
one (step 4).

**Handoff refuses with "target worktree is dirty"** — correct behaviour. Run
`./poc-workspaces/setup.sh` to reset.

**Messages come back `rejected`** — no daemon on that conversation. `pnpm dev`
starts one, on `demo` only. Other `?conv=` values need their own daemon.

**Agent error about `DEEPSEEK_API_KEY`** — no key in `.env`.

---

## Known limitations

These are real and deliberate, not oversights:

- **Reads are not sandboxed.** Writes are confined to the worktree at the
  kernel level, but every attempt to scope reads broke process startup. A
  participant can read any file your user can and have it streamed back.
  Closing this needs the broker from the design's open question 2.
- **An offline master freezes the conversation.** Invariant 3: the role moves
  only by explicit human action, never a timeout.
- **Turn staleness is inherent.** Detection helps; it does not remove the
  problem, and it only fires when files overlap. A semantic conflict with no
  shared file will not be caught.
- **One daemon per conversation per worktree.** Nothing enforces this.
