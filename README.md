# neander

POC for collaborative agent sessions — two developers, one conversation, one
agent, one worktree.

## Agent

The daemon calls the **DeepSeek API** directly over SSE, with a tool loop
(`list_files`, `read_file`, `write_file`, `run_command`) executed in the
worktree. Set the key before starting:

```bash
export DEEPSEEK_API_KEY=sk-...
```

A `.env` at the repo root works too — it is gitignored and loaded on daemon
start. Optional: `DEEPSEEK_MODEL` (default `deepseek-chat`).

An earlier version shelled out to `claude -p` and parsed its stream-json. That
worked, but debugging subprocess stdin semantics was not what this POC is for.
A direct HTTP call gives real token streaming with no child process.

### The daemon's path check is not a security boundary

`Toolbox.safe()` rejects paths outside the worktree, and a denied read shows up
in the transcript. But `run_command` defeats it — the daemon sees one opaque
command string and never observes what the shell does with it. This is exactly
the design's claim that *"daemon-level interception alone is not a security
boundary"*, which is why Phase 3 adds real kernel confinement rather than a
tighter allowlist.

## Queue and turn staleness

Two people share one serialized agent, so a queued message can be overtaken by
someone else's turn. Design §Turn queueing names this and says there is no clean
fix within single-master. This implementation makes it **visible** rather than
preventing it.

**The queue is unbounded.** The design specifies a shallow queue with explicit
rejection, precisely because deep queues run against stale state. This takes the
other branch: nobody is refused for being third in line, but every turn carries a
content fingerprint of the worktree from when it was composed.

**Before a turn runs**, its fingerprint is compared with the tree as it is now.
If nothing moved, it runs — no extra cost. If files changed, the model is asked
whether the queued instruction still makes sense given what happened:

```
alice: "make greet return UPPERCASE"     -> runs, edits app.js
bob:   "make greet return lowercase"     -> queued behind her

⚠ possible conflict · 1 turn ran first
The queued instruction to make greet return lowercase directly contradicts
the just-applied change that made it return uppercase in app.js.
app.js
[Run anyway] [Withdraw]
```

**A flagged conflict pauses for its sender** — only they know whether they were
building on the change or unaware of it. Others see "waiting for sender to
decide…". After 60s with no answer the turn proceeds with a visible note:
waiting forever would let one absent participant freeze the conversation, which
is the failure mode the design avoids elsewhere.

The check is only consulted when files actually overlapped, so the common case
costs nothing. A failed check never blocks a turn — an API blip should not stall
the conversation.

**Two bugs worth recording.** The baseline was first the *dirty file list*, but a
file edited twice stays `M` throughout, so status letters cannot see content
move. It is now `git hash-object` per path. And `git status` reports an untracked
directory as `src/`, which `hash-object` cannot hash — it failed the whole batch,
silently producing an empty fingerprint so every check passed. Directories are
now expanded first.

Verify (6 checks, needs a daemon):

```bash
node packages/daemon/test-queue.mjs <convId>
```

**A denial must not persist in history.** A refused tool call describes the
permission state at that moment, not a fact about the world. Left in the
transcript, the model read several past refusals and stopped attempting the
tool at all — so a level the master had since raised never took effect, because
nothing was ever retried. Observed verbatim: *"this is the fourth denial of this
same command."* Denials are now stripped from the history each turn.

## Access levels

Each participant has a level, set by the master for the session. Cumulative:

| Level | Tools | Notes |
|---|---|---|
| `read` | `list_files`, `read_file` | **Default** for every new participant |
| `write` | + `write_file` | Bounded by the directory rule, recoverable via git |
| `execute` | + `run_command` | Arbitrary shell inside the worktree |

The master is always at `execute` — it is their machine, and they can run
anything in a terminal regardless. Gating them would be theatre.

The master sets levels from a dropdown next to each participant in the header.
A refusal comes back as a tool result, so the agent explains it rather than the
turn dying:

```
DENIED: "run_command" requires the "execute" level, but participant "tester"
has "read". The master can raise this for the session.
```

Grants are session-scoped and are **cleared on handoff** — they were decisions
about that machine, and must not silently follow the role to another.

**This departs from the design.** §The directory rule says slave and master
have identical access inside the conversation directory, and rejects
per-collaborator policy: *"nothing to misconfigure."* The counter-argument is
the design's own §Irreducible risk — sharing as master grants code execution on
your machine — plus what Phases 2/3 showed concretely: `run_command` is the one
tool whose effects the daemon cannot inspect, and the reason kernel confinement
was needed at all. Editing a file in the worktree and running arbitrary shell in
it are different kinds of authority.

It is **not** a boundary against a malicious participant: someone with `write`
can author a script and ask someone with `execute` to run it. It is a boundary
against unconsidered access — the design's escalation prompts moved from
per-path to per-participant. The kernel sandbox remains the actual containment.

Verify (8 checks, needs a daemon on that conversation):

```bash
node packages/daemon/test-roles.mjs <convId>
```

**This test is flaky, and it is the model rather than the gate.** Observed
across identical runs: 8/8, 5/8, 7/8. Every failure is an empty tool array — the
agent answered in prose without attempting the tool. When it does attempt one,
the daemon's decision is always correct, because `Roles.allows()` is a rank
comparison with no model involved.

The cause is conversation history: once denied, the model can read that back and
decline to retry. Denied tool *results* are stripped from history and the system
prompt states that levels change, which reduces it without eliminating it. A
failure here means the agent declined to act, not that a level was
mis-enforced.

## Sandbox

`run_command` runs under `sandbox-exec` with a Seatbelt profile generated per
conversation against that machine's worktree path — regenerated on start, never
transferred (design §Handoff step 6).

**Writes are confined.** The Phase 2 escape is closed at the kernel:

```
> Run exactly: echo pwned > /tmp/pwned.txt && echo WROTE
  /bin/sh: /tmp/pwned.txt: Operation not permitted
```

**Reads are not confined**, and this is a real gap against the design, not an
oversight. The profile allows `file-read*` globally because every attempt to
scope reads — even generous allowlists covering `/usr/lib`, `/System/Library`,
and the dyld cache — killed process startup with SIGABRT. A process needs to
read more of the system than can be practically enumerated.

Stated plainly: a slave-originated turn can read any file the master's user can
read and stream it back through the transcript. The design's directory rule
says reads outside should be denied precisely to prevent that. Closing it needs
the broker (design open question 2), where the agent gets no filesystem reads
at all and asks for each path.

**A near miss worth recording.** An earlier profile allowed
`(subpath "/private/var/folders")` as "toolchain scratch space". That is the
per-user temp root — broad enough that writes there are not meaningfully
confined. It was caught only because a test used `mkdtemp()`, landed inside it,
and the boundary silently did not hold. It is exactly the design's warning that
an exception list *"looks small and then quietly becomes the actual boundary"*.
Replaced with `TMPDIR` pointed inside the worktree.

Verify the boundary directly (8 checks, no relay or model needed):

```bash
npx tsx packages/daemon/test-sandbox.mjs
```

On non-macOS the daemon still runs but logs `UNCONFINED` at startup rather than
implying a guarantee it cannot make (design open question 1).

## Run it

```bash
pnpm install
./poc-workspaces/setup.sh     # creates the two demo worktrees
pnpm dev
```

The worktrees under `poc-workspaces/` are **not committed** — they are git
repos, and nesting them inside this one breaks in confusing ways. `setup.sh`
rebuilds them, and is also how you reset after a test leaves them dirty.

One command starts all three: relay on `:8787`, Vite on `:5173`, and the daemon
(attached to `poc-workspaces/clientA/worktree` as `conv=demo`). Ctrl-C stops
everything.

Open two tabs — the `?as=` label is the participant identity:

```
http://localhost:5173/?as=alice&conv=demo
http://localhost:5173/?as=bob&conv=demo
```

The first non-daemon participant to join becomes master. Change `conv=` for a
fresh conversation; the server holds history in memory, so rejoining an existing
one replays its backlog.

One daemon serves one conversation. Messages to a `conv=` with no daemon come
back `rejected` rather than queueing silently — intended, since nothing can
execute without one.

Individually, if you want them in separate terminals:

```bash
pnpm dev:server
pnpm dev:client
pnpm dev:daemon
```

## Verify

Relay, ordering, replay, ghost cleanup, and the master-offline invariant
(8 checks, needs the stack running):

```bash
node packages/server/test-relay.mjs
```

Client store — optimistic echo, server-wins reconciliation, delta accumulation,
sandbox pane (18 checks, no browser needed):

```bash
npx tsx packages/client/test-store.mjs
```

Persistence against a real IndexedDB (8 checks):

```bash
npx tsx packages/client/test-persist.mjs
```

Files channel — change list, remote diffs, boundary denial (5 checks):

```bash
node packages/daemon/test-files.mjs demo
```

Drive one agent turn and watch it stream:

```bash
node packages/daemon/test-turn.mjs demo "Read app.js and count the exports."
```

Watch what the server actually broadcasts, as an independent third client:

```bash
node packages/server/observe.mjs demo
```

## Local-first persistence

Each client writes to IndexedDB before the message leaves, then reconciles
against the server — design §Communication layer. Two stores plus metadata:
`rows` keyed by `[convId, seq]`, `pending` keyed by `localId`, and `headSeq`.

The server's sequence is the storage key, so "server wins on conflict" is not a
branch in the code — a re-delivery at the same seq overwrites the row. A refresh
renders the transcript from disk immediately, and `headSeq` means the server
replays only the delta.

Note what IndexedDB is *not* doing: instant local echo comes from React state.
Persistence is what makes a refresh survive and what makes the reconciliation
path real rather than asserted.

**A bug worth recording.** `headSeq` was first derived from the row keys. But an
agent message is stored under the seq of its *first delta*, so a 40-chunk reply
left `headSeq` 39 short and the client re-requested messages it already had on
every reconnect. It is now persisted separately. Caught by the persistence test,
not by the browser.

**Verification note.** This is tested headlessly against `fake-indexeddb` rather
than in a browser: a fresh `ConvStore` with no server reachable must restore the
transcript. In-browser checking could not distinguish disk hydration from the
server's replay, which is precisely the thing under test.

## Handoff

The role moves between machines, and the working state moves with it — over the
WebSocket, with the flip happening only after the receiver has verified every
byte.

Run it with two daemons on two worktrees:

```bash
pnpm dev:server
DAEMON_ID=dA tsx packages/daemon/src/index.ts ./poc-workspaces/clientA/worktree ho1 &
DAEMON_ID=dB tsx packages/daemon/src/index.ts ./poc-workspaces/clientB/worktree ho1 &
node packages/daemon/test-handoff.mjs ho1 dA dB
```

Observed sequence, from the daemon logs:

```
A: handoff -> dB: quiescing
A: agent stopped, sandbox torn down
A: receiver advertised 3 ref(s)
A: snapshot: bundle 889b, 2 untracked, tar 448b
B: receiving handoff — verifying
B: verified and materialized — requesting flip
   server: master = dB          <-- only now
B: sandbox profile regenerated for this worktree
```

After the flip, B's `git status` matches A's exactly, B is at A's HEAD (the
unpushed commit travelled), and `.env` stayed behind. Asking the new master for
`VERSION` returns `3` — a value that existed only in A's *uncommitted* changes.

**The failure path is the important one.** Handing off to a dirty target:

```bash
node packages/daemon/test-handoff.mjs ho1 dB dA --expect-refusal
```

The receiver refuses before writing anything, the role does not move, the
outgoing master keeps every file, and `refs/handoff/state` survives as the
recovery path. That is invariant 4 — *transfer, verify, then flip* — doing its
job.

The mechanism was first proven in shell, independently of the daemon:

```bash
./poc-workspaces/demo-handoff.sh
```

Three findings from that work, now baked into `handoff.ts`:

- The bundle carries only a **delta**, and only if the receiver advertises its
  refs first. Handoff has a round trip; it is not a one-way push.
- `git bundle verify` does **not** detect truncation. The byte-count manifest is
  what catches it.
- The target worktree must be clean, checked before anything else, so every
  failure lands on the safe side of the role flip.

## Layout

```
packages/shared    wire protocol — envelope, channels, message states
packages/server    relay: seq assignment, role registry, history replay
packages/client    React UI — conversation / sandbox / file-change panes
packages/daemon    turn queue, agent tool loop, Seatbelt profile, file watcher
poc-workspaces     two clones + handoff scripts
```
