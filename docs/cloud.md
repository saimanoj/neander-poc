# Cloud daemon

Running the daemon in our infrastructure instead of on a user's machine.

Only what changes is here. Connection layer, conversation flow, and relay model
are unchanged — see `flow.md`.

---

## 1. Why it moves

The daemon is a role, not a location: whatever holds a worktree and executes
turns. The handoff sequence already exists so a worktree can move between
machines, so this is the same architecture with the daemon placed elsewhere.

The trigger is physical, not scale: the session must survive a closed lid, or
real confinement is required, or the repo is too large for a laptop.

A cloud daemon does not eliminate the freeze in `flow.md` §8.3 — pods are
evicted, volumes stranded. It makes the freeze bounded and self-healing instead
of dependent on a human reopening a laptop.

---

## 2. What changes

![Cloud architecture](images/cloud-architecture.png)

Compare `flow.md` §2: **one box moves.** The host boundary that enclosed the
daemon, FS, and sandbox on the owner's machine becomes a pod. Every arrow keeps
its direction and every other box stays where it was.

| | Laptop | Cloud |
|---|---|---|
| Daemon, FS, Sandbox | Owner's machine | **Pod with a volume** |
| Owner | Hosts the conversation | **A plain client** |
| Persistence on crash | Free — disk outlives the process | Engineered (§3) |
| Confinement | Not required | Mandatory (§4) |
| Failover | Human reopens laptop | Pod reschedules, 1–6 min (§5) |

Relay, ordering, channels, and the conversation log are untouched.

### Ownership separates from hosting

Locally these were one thing: the owner *was* the machine holding the worktree.
In a pod they come apart, and three consequences follow.

**The owner becomes symmetric with subscribers.** Client A receives `fs sub` and
`io sub` exactly as B and C do. Ownership is a permission recorded in the log,
not a hosting arrangement — visible in the diagram as `Client A (Owner)` sitting
alongside the other clients rather than wrapping the daemon.

**Handover stops moving files.** The local protocol bundles a worktree, verifies
byte counts, rejects a dirty receiver, then flips — two-phase because files are
in transit. In the cloud **nothing moves**, so handover collapses to a permission
change. The verification machinery has nothing left to verify.

**The freeze is no longer forced.** `flow.md` §8.3 freezes because the owner's
client, FS, and sandbox share a host — losing one loses all three. Here they do
not. An owner closing their laptop takes nothing with it: the pod keeps running
and a queued turn can still execute. Whether a conversation *should* proceed with
no owner present becomes a product decision rather than a physical constraint.

> **Newly expressible:** a conversation with a healthy daemon and **no owner at
> all.** The local model could not represent this — the owner was the host. What
> the system does in that state is §7 open question 6.

---

## 3. Persistence

**A pod's filesystem dies with it, and the volume alone is not enough.** It
persists whatever was on disk — including a tree where the agent wrote three
files of five before dying. Durable, inconsistent, and it looks complete.

### Three layers

| Layer | Survives | Cost |
|---|---|---|
| PVC | Process and pod death | Free |
| Snapshot refs in `.git` | Same, plus gives a **consistent** recovery point | Near-free |
| Refs pushed to remote | Volume loss, zone failure | Network |

### Snapshots

`git stash create` builds a commit object from the dirty working tree without
touching a branch, moving HEAD, or cleaning the tree. The daemon keeps working;
you get a SHA whose tree is "the worktree at that moment."

Three things the handoff implementation already learned:

- **Anchor it.** A commit on no ref is garbage collected. Use
  `refs/neander/snapshots/<turnId>`.
- **Untracked files need separate handling.** `stash create` covers tracked
  files only, and agent-created files are untracked — the most common case.
  `.gitignore` is respected, so secrets and dependencies stay put.
- **Cheap and diffable.** Content-addressed, so one changed file costs one blob.
  `git diff` between two refs is "what did turn 12 do" — what the files channel
  renders anyway.

Taken at turn boundaries: the unit the system already thinks in, and the moment
the tree is known consistent.

Push to remote **asynchronously** so the turn path never waits on the network.
The un-pushed window is the data-loss window (§5.2).

### Recovery

Mount the PVC, read the snapshot refs, compare the working tree against the last
turn-boundary snapshot. Match means clean state — resume. Differ means the pod
died mid-turn, and the difference *is* the diff of what the agent had done.

> Without snapshots: durable files in an unknown state. With them: durable files
> plus a known-good reference point.

The volume is not the only recovery source. Turn queue and in-flight turn
identity were never on disk — they come back from the conversation log as derived
state (`scale.md` §4).

---

## 4. Security

On a laptop, `run_command` running arbitrary shell is acceptable: it is the
user's machine and they could run the same thing in a terminal. **That reasoning
does not survive the move.** The same shell now runs on our hardware beside other
tenants' data.

### Volume isolation is structural

A ReadWriteOnce PVC attaches to one node and mounts into one pod. Another
tenant's pod *cannot* mount it — kernel-level, not policy.

**One PVC per session, one pod per session, no shared mounts.**

This makes per-session vs per-user a security decision, not a cost one. Per-user
volumes with per-project subdirectories separate projects by path, and
`run_command` is exactly what defeats path separation.

### What the volume does not cover

| Threat | Requirement |
|---|---|
| Container escape | Shared host kernel + arbitrary execution reaches co-tenants. gVisor, or a microVM for a separate kernel. |
| Network egress | Reaches internal services and the instance metadata endpoint — the standard path from code execution to cloud credentials. Default-deny; block metadata explicitly. |
| Ambient credentials | Anything mounted is readable by the agent's shell. No cloud identity; disable service-account token mounting. |
| Resource exhaustion | Fork bombs and disk fillers are a DoS on co-tenants. CPU, memory, PID, volume quotas. |

### The credential this system creates

Pushing snapshots means something holds a credential to a user's repository. If
the sandbox can read it, arbitrary code reaches repositories beyond its session.

> **Persistence and untrusted execution must not share a trust boundary.**
> Snapshot pushing runs outside the sandbox.

---

## 5. Failover

### 5.1 Pod dies, volume survives

Pod terminates, PVC does not. Kubernetes detaches the volume — with timeouts if
the old node is unresponsive — and a replacement schedules **in the same AZ**,
since block storage is zone-bound. The daemon starts, runs §3 recovery, rebuilds
its queue from the log, and reconnects as an ordinary client.

**1–6 minutes**, dominated by detach/attach rather than pod start.

> Relay failover is seconds (`flow.md` §8.1). **The volume is the slow part of
> cloud failover**, and the number belongs in any availability conversation.

### 5.2 Zone unavailable

The volume is stranded — no pod can schedule against it, and the volume offers no
recovery. Restore from the last pushed snapshot onto a fresh volume in a healthy
AZ. **The un-pushed window is lost**, which is the price of async pushing.

### 5.3 Pod dies mid-turn

The tree is intact but partially edited. It differs from the last turn-boundary
snapshot, and that difference is surfaced as a diff. The turn is marked failed,
not silently retried.

**Rollback is offered, not applied.** Discarding an agent's work without asking
erodes trust, even when the work was incomplete.

### 5.4 Connection Server dies

Unchanged from `flow.md` §8.1. Pod, volume, and sandbox are untouched — only the
connection layer moved.

---

## 6. Decisions

| Decision | Consequence |
|---|---|
| Worktree on a PVC | Files survive pod death |
| StatefulSet, stable pod↔PVC identity | Replacement gets the same volume |
| One PVC per session | Isolation is structural, not policy |
| Snapshots at turn boundaries | Durability *and* consistency |
| Push async, outside the sandbox | Turn path never blocks; credential unreachable from untrusted code |
| Rollback offered, not automatic | A human decides on partial work |
| Confinement mandatory | The "user's own machine" argument does not transfer |
| Ownership separates from hosting | Handover is a permission change, not a file transfer (§2) |

---
