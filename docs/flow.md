# System flow

How a collaborative session runs end to end, following the architecture diagram.

Scope: **daemons run on local machines.** Cloud-hosted daemons are a later
discussion and are not covered here. For failure analysis in depth see
`scale.md`; for the condensed failure index see `scale-summary.md`.

---

## 1. Components

| Component | Where it runs | What it is |
|---|---|---|
| **Client Manager (CM)** | Central service | Authoritative map of conversation → Connection Server. Routes every connecting client. |
| **Connection Server** | Central fleet | Holds sockets for a group. Assigns sequence numbers, writes to DB, fans out. |
| **DB** | Central | Durable conversation log and placement state. |
| **Client** | User's machine | A participant's application connection. |
| **Daemon** | User's machine | Per-client process. Executes turns for the master; receives stream for subscribers. |
| **FS** | User's machine | Per-client filesystem state. |
| **Sandbox** | **Master's machine** | Where execution actually happens. One per group. |

---

## 2. The group

The unit of the system is a **group**: one conversation, its participants, and
the server holding them.

![Architecture](images/architecture.png)

Two roles, and the asymmetry is physical, not a permission setting:

- **Client** — one per group (A on the left, D on the right). Holds the
  authoritative FS and hosts the Sandbox. This is the master.
- **Subscriber** — everyone else. Receives the FS and I/O streams. Has a local
  daemon and FS, but is not the source for this conversation.

**All sockets for a group live on one Connection Server.** This is deliberate:
it makes sequence assignment a single in-memory writer, and it means the group
fails and recovers as a unit.

### Roles are per conversation, not per machine

Every client has a Daemon and an FS. That is not because subscribers need
writable trees — it is because **every client is potentially the master of its
own conversation.** The boxes are identical; the role differs per conversation.

| A client is… | Its daemon | Its FS for that conversation |
|---|---|---|
| **Client** (master) of a conversation | Executes turns, drives its Sandbox | **Writes freely** — this is its worktree |
| **Subscriber** to someone else's | Receives the streams | **Replicated copy** of the master's tree |

> **Constraint:** a client's FS is **per conversation**, not one tree per machine.
> A single shared tree would collide — an incoming FS stream would overwrite the
> client's own work in a conversation where it is master. Real files, a writable
> daemon, and an inbound replication stream is precisely where a data-loss bug
> would live.

### Three streams, one server

| Stream | Line style | Source | Relayed | Persisted |
|---|---|---|---|---|
| `conv` | solid | any participant | yes | **yes — DB** |
| `fs` | dotted | the Client's FS only | yes | no |
| `sandbox` I/O | dashed | the Client's Sandbox | yes | no |

**Everything transits the Connection Server. There are no client-to-client
connections.** Reasons, in order:

1. **Fanout economics.** The master sends its FS state *once*; the server fans
   out to N subscribers. Direct connections would mean the master's machine
   uploading N copies over a home uplink.
2. **NAT.** Both machines sit behind residential NAT. Direct means STUN/TURN —
   and a TURN relay is a second, worse relay to operate.
3. **One control point** for lifecycle, so all three streams break and recover
   together (§8.1), and access levels have somewhere to be enforced.

The cost is bandwidth: FS and sandbox volume traverses central infrastructure.
It is transit cost, not storage cost — neither stream is written to DB.

---

## 3. Connection flow

**Step 1 — Client starts.** It has a local Daemon and FS. Nothing central knows
it exists yet.

**Step 2 — Client contacts the Client Manager**, declaring which conversation it
wants.

- **Existing conversation** → CM returns the Connection Server already holding it.
- **New conversation** → CM selects a server, records the mapping in DB, returns
  it.

**Step 3 — Client connects to that Connection Server.** The first participant
attaches as **Client**; later arrivals attach as **Subscribers**.

**Step 4 — Subsequent participants take the same path.** CM sees the conversation
is already placed and routes them to the same server. *This is why a group is
co-located — placement, not coincidence.*

> CM is on the **connect path only.** Once placed, traffic flows client ↔
> Connection Server directly. CM is not involved in messages.

---

## 4. Conversation flow

**Step 5 — A participant sends a message** to the Connection Server.

**Step 6 — The server assigns a sequence number.** In-memory increment; it is the
sole writer for this conversation, so no coordination is needed.

**Step 7 — The server writes to DB**, then acks. Ordering is fixed:
**assign → durable append → ack.** Until the ack, the client shows the message as
pending, which is truthful — it may still fail.

**Step 8 — The server fans out to the whole group.** Client and Subscribers all
receive the same message at the same sequence, so everyone converges on the
server's ordering rather than their own local guess.

---

## 5. FS flow

**Step 9 — The Client's FS is the source of truth.** Only A's filesystem is
authoritative for the left group.

**Step 10 — FS state streams up to the Connection Server**, once. The server fans
it out to every Subscriber daemon, which applies it to that conversation's local
tree.

**Subscriber FSs hold real files, not a render cache.** The FS stream is
therefore **replication, not projection**, and that raises the stakes on every
failure below: a subscriber that falls behind does not have a stale *view*, it
has stale *files on disk*. Its daemon can read a file at a version the master no
longer has, and reason about a tree that does not exist.

**Step 11 — On any break, the stream ends and restarts.** There is no mid-stream
resume and no gap-filling. The first frame of a new stream is a **full
projection**, never a delta — a delta would require knowing what the subscriber
held before the break, which is exactly the coupling that ending the stream
severs.

### Divergence detection

Because the copies are real, they can silently disagree. Detection uses **content
fingerprints** — a hash per path, comparing content identity rather than status
flags. (Status letters cannot see content move: a file edited twice reports as
modified throughout.) The same mechanism already guards queued-turn staleness.

Resync then has two forms:

| Form | When | Cost |
|---|---|---|
| **Incremental** | A few paths mismatch | Send only those paths |
| **Full** | Too far behind, or fingerprints unavailable | Treat as a fresh join — full projection |

Subscriber trees are **not written by their own daemon** while subscribed; only
the master's tree is authoritative for that conversation (§2).

---

## 6. Execution flow

**Step 12 — The agent runs a turn.** One turn at a time per group: there is one
Sandbox and one authoritative FS, so two concurrent turns would interleave edits
from independent reasoning into one filesystem.

**Step 13 — Tool invocations are a local loop.** The master's Daemon drives its
own Sandbox **directly, on the same machine** — no network hop. A same-machine
operation should not take a round trip to central infrastructure.

**Step 14 — Output relays outward.** The Sandbox's output goes up to the
Connection Server once, and fans out to the whole group — including back to the
master's own client, since the Sandbox is a separate process from the UI even on
one host. This is the abandonable channel: interesting while running,
near-worthless after, never replayed, never persisted.

So I/O is **bidirectional at the master's machine, one-directional for the
group**:

```
A's Daemon  ──── tool calls ────►  A's Sandbox        (local, 1:1)
A's Sandbox ──── output ────────►  Connection Server  (1 in)
Connection Server ─── output ───►  A, B, C            (N out)
```

Subscribers do not drive the Sandbox. They observe it. Any subscriber-originated
*request* travels the `conv` channel to the master's daemon, where access levels
are enforced — it never reaches the Sandbox directly.

**Step 15 — FS changes propagate** to Subscribers via the FS stream (§5).

> **Consequence of the Sandbox being on the master's machine:** the Sandbox and
> the Client share a host. **Sandbox failure and master failure are the same
> event.** They are not separate failure modes.

---

## 7. Persistence

| Writer | Writes | Why |
|---|---|---|
| **Client Manager** | conversation → server placement | Survives CM restart; a new CM reads rather than reconstructs. |
| **Connection Server** | conversation log (messages, turn state, roster events) | The durable record. |

Two properties that matter:

- **Ack only after durable.** Otherwise a client shows "queued" for a message
  that can vanish.
- **The log makes the conversation durable — not the work.** The FS and Sandbox
  are on the master's machine and are not in the DB. A transcript can survive
  while the work is unreachable.

---

## 8. Failover flows

### 8.1 Connection Server dies

The group's sockets vanish. **Nothing on any user machine died** — daemons, FSs,
and the Sandbox are all still running.

1. Clients detect the loss locally and invalidate their FS and sandbox streams.
   The server did not close cleanly; the client synthesises the end itself.
2. Clients back off with jitter and reconnect to CM.
3. CM reassigns the conversation to a healthy server. **The group moves
   together.**
4. The new server reads DB for the sequence counter and roster.
5. Each client declares its cursor; replay is **pull, per client** — the server
   pushes nothing on placement.
6. The FS stream re-establishes: the Client's FS sends one full projection to the
   new server, which fans it out to every Subscriber.
7. **The Sandbox was never lost** — it is on the master's machine, which did not
   die. Execution state survives; only the connection layer moved.

**Cost:** a reconnect storm — every client in the group at once, and every group
on that server simultaneously. Most cursors are at or near head, so the common
replay is a handful of rows, not a transcript dump.

### 8.2 Client Manager dies

1. **Live groups continue normally.** CM is not in the message path.
2. New connections and reconnections stall until a replacement is up.
3. The replacement reads placement from DB. No reconstruction — it is stateless
   over its store.

**The dangerous timing** is CM down *while* a Connection Server dies: that
server's clients all need placement at the moment nothing can place them.

### 8.3 The Client (master) goes offline

The most consequential failure, because Client, FS source, and Sandbox share a
host. **All three go together.**

1. Subscribers stay connected. The conversation looks alive.
2. The FS stream has no source. Subscriber views stop updating.
3. Nothing can execute — the Sandbox is gone with the host.
4. **The group freezes.** The role does not move automatically.
5. It resumes when the Client returns, or when the role is handed over
   explicitly.

> **The Client role never moves by itself.** No server, no timeout, and no
> background process promotes a Subscriber. Automatic promotion during a network
> blip would produce two participants believing they hold the same worktree.
> The absence of that path in the diagram is intentional, not an omission.

The escape is **explicit handover**: the role flips only after the incoming
Client confirms it holds and has verified every byte of the transferred worktree.

### 8.4 A Subscriber goes offline

The cheap case.

1. Nothing else is affected. The Client keeps working, the group keeps running.
2. On return: reconnect via CM, replay from cursor, re-establish the FS stream
   with a fresh full projection.

### 8.5 FS stream breaks without the Client disconnecting

The quietest failure in the system, and — because subscriber trees hold **real
files** (§5) — one of the more serious.

1. Subscribers stop receiving updates while everything else looks healthy: the
   conversation flows, the master works, sockets are up.
2. Their tree is now behind the source. **Nothing about stale files announces
   itself.** A subscriber's daemon can read a version the master no longer has.
3. Detection is by **content fingerprint comparison** (§5), not by trusting
   stream liveness.
4. Recovery is incremental resync if a few paths differ, full projection if too
   far behind.
5. Until the new stream's first frame lands, subscriber file state renders as
   **unknown**, never as last-known.

This is the difference between a stale rendering and a stale working tree. The
first is a display bug; the second is a tree that does not exist anywhere.

### 8.6 DB unavailable

Both CM and the Connection Servers depend on it.

1. Placement stalls — no new connections or reconnections.
2. Acks stall — messages cannot be confirmed durable.
3. Clients hold messages as **pending** and the write is retried. Pending is
   literally true, and unlike a rejection it resolves itself.

**This is the longest outage in the system.** Managed failover runs tens of
seconds against seconds for every other component. Every server can be healthy
and every socket connected while the system is inert.

### 8.7 Two servers believe they own one conversation

Caused by a partition or a long pause — the old server is not dead, only
unreachable or stalled, and still holds live sockets.

1. Both would assign sequence numbers for the same conversation.
2. The result is a **forked transcript** — two clients holding different history
   at identical sequence numbers.
3. Prevention: ownership carries a **monotonically increasing fencing token**.
   The DB rejects any append below the current token. The stale server's writes
   fail, it learns it has been fenced, and it drops its sockets.

> Co-location makes single-writer ordering cheap. **Fencing is what makes it
> correct.** The two ship together, never separately.

---

## 9. Decisions and open questions

### Settled

| Decision | Consequence |
|---|---|
| Subscriber FSs hold **real files** | FS stream is replication, not projection. Divergence is a real failure (§5, §8.5). |
| **Everything relays** through the Connection Server | No client-to-client connections. Master uploads once (§2). |
| Tool invocations are a **local loop** | Master's daemon drives its own sandbox directly; only output relays (§6). |
| Sandbox lives on the **master's machine** | Sandbox failure and master failure are one event (§6, §8.3). |
| Client role moves by **explicit handover only** | The group freezes when the master drops. The missing arrow in the diagram is intentional (§8.3). |
| A client's FS is **per conversation** | Prevents an inbound stream overwriting the client's own work (§2). |

### Open

1. **Can a subscriber's daemon write to a tree it is subscribed to?** The
   position taken here is no — only the master's tree is authoritative for a
   conversation. But daemons *can* write to trees where that client is master,
   so the enforcement boundary is per conversation and needs to be explicit
   rather than assumed.
2. **Fingerprint comparison frequency.** Continuous, per turn, or on reconnect
   only. Determines how long silent divergence (§8.5) can persist.
3. **Cloud-hosted daemons** — deliberately out of scope for this document. The
   freeze in §8.3 is the constraint that motivates them.
