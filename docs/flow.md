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
| **Client** | User's machine | A participant's connection. Any client may own a conversation. |
| **Daemon** | **Owner's machine** | **One per conversation.** Executes turns, holds the worktree, drives the sandbox. |
| **FS** | Owner's machine | The conversation's single worktree. |
| **Sandbox** | Owner's machine | Where execution happens. One per conversation. |

---

## 2. The group

The unit of the system is a **group**: one conversation, its participants, and
the server holding them.

![Architecture](images/architecture.png)

### One daemon per conversation

There is **one daemon per conversation, not one per client.** It is owned by a
client, and ownership can shift by handover.

| Participant | Holds | Sources |
|---|---|---|
| **Owner** (A, D) | Daemon, FS, Sandbox — on their machine | `fs` and `io` for the group |
| **Subscriber** (B, C, E, F) | **Nothing** | Nothing — receives and renders |

Subscribers have no daemon, no FS, and no sandbox for this conversation. File
contents and diffs are rendered **on the owner's machine** and arrive as text —
nothing lands on a subscriber's disk. The `fs` stream is therefore a
**projection**, not replication: there is no second copy to diverge.

### Owner and daemon are separate connections

The boxed region around `Client A` is a **host boundary**, not one participant.
Inside it, two things connect to the server independently:

- **The client** — the participant, the UI, the one that can hold ownership.
- **The daemon** — a distinct participant that executes turns.

They are separate sockets on the same machine. That separation is load-bearing:
a daemon can be running with no client attached, and a client can be attached
with no daemon — which is what makes "no daemon, nothing can execute" a
detectable state rather than a silent hang.

The host boundary is what makes the failure modes legible: **daemon, FS, and
Sandbox share a machine, so they fail together** (§8.3). Subscribers do not.

**All sockets for a group live on one Connection Server.** This makes sequence
assignment a single in-memory writer, and means the group fails and recovers as
a unit.

### Three streams, one server

| Stream | Line style | Source | Relayed | Persisted |
|---|---|---|---|---|
| `conv` | solid | any participant | yes | **yes — DB** |
| `fs` | dotted | **the daemon** — the only source | yes | no |
| `sandbox` I/O | dashed | **the daemon**, from its sandbox | yes | no |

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

**Step 9 — The owner's FS is the only filesystem in the conversation.** There is
one tree, on the owner's machine.

**Step 10 — The daemon streams file state up to the Connection Server**, once.
The server fans it out to every Subscriber, which **renders** it. Diffs and file
contents are computed on the owner's machine and travel as text — nothing lands
on a subscriber's disk.

This is a **projection, not replication.** Subscribers hold no copy, so there is
no second tree to diverge and no resync to design. A subscriber that misses
updates has a stale *view*, and the fix is to ask again.

**Step 11 — On any break, the stream ends and restarts.** There is no mid-stream
resume and no gap-filling. The first frame of a new stream is a **full
projection**, never a delta — a delta would require knowing what the subscriber
held before the break, which is exactly the coupling that ending the stream
severs.

Until that first frame arrives, subscriber file views render as **unknown**, not
last-known. A stale projection presented as current is worse than an empty one:
people make decisions on it.

---

## 6. Execution flow

**Step 12 — The agent runs a turn.** One turn at a time per group: there is one
Sandbox and one authoritative FS, so two concurrent turns would interleave edits
from independent reasoning into one filesystem.

**Step 13 — Tool invocations are a local loop.** The daemon drives its own
Sandbox **directly, on the same machine** — no network hop. A same-machine
operation should not take a round trip to central infrastructure.

**Step 14 — Output relays outward.** The Sandbox's output goes up to the
Connection Server once, and fans out to the whole group — **including back to the
owner's own client**, which is a separate connection from the daemon (§2). This
is the abandonable channel: interesting while running, near-worthless after,
never replayed, never persisted.

So I/O is **bidirectional at the owner's machine, one-directional for the
group**:

```
A's Daemon  ──── tool calls ────►  A's Sandbox        (local, 1:1)
A's Sandbox ──── output ────────►  Connection Server  (1 in)
Connection Server ─── output ───►  A, B, C            (N out)
```

Subscribers do not drive the Sandbox. They observe it. Any subscriber-originated
*request* travels the `conv` channel to the daemon, where access levels are
enforced — it never reaches the Sandbox directly.

**Step 15 — File changes are re-projected** to Subscribers via the `fs` stream
(§5).

> **Consequence of the host boundary:** the daemon, its FS, and its Sandbox are
> all on the owner's machine. **They are one failure domain, not three.** Sandbox
> failure, daemon failure, and owner-machine failure are the same event.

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

### 8.5 FS stream breaks without the owner disconnecting

The quietest failure in the system: everything else looks healthy — the
conversation flows, the owner works, sockets are up — but subscribers stop
receiving file updates.

**Nothing about a stale view announces itself.** A diff from before the break
renders identically to a current one.

Because subscribers hold no copy (§5), recovery is cheap: end the stream, open a
new one, receive a full projection. The requirement is not resync but
**honesty** — file views must render as unknown until that first frame lands,
rather than continuing to display what they last saw.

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
| **One daemon per conversation**, not per client | Subscribers hold no daemon, FS, or sandbox (§2). |
| Subscribers hold **nothing** | The `fs` stream is a projection, not replication. No second tree, so no divergence (§5). |
| Client and daemon are **separate connections** on one host | "No daemon attached" is detectable rather than a silent hang (§2). |
| **Everything relays** through the Connection Server | No client-to-client connections. The daemon sends once (§2). |
| Tool invocations are a **local loop** | The daemon drives its own sandbox directly; only output relays (§6). |
| Daemon, FS, and Sandbox share the **owner's machine** | They fail together — one event, not three (§6, §8.3). |
| Ownership moves by **explicit handover only** | The group freezes when the owner drops. The missing arrow in the diagram is intentional (§8.3). |

### Open

1. **Cloud-hosted daemons** — see `cloud.md`. The freeze in §8.3 is the
   constraint that motivates them, and it largely disappears once the daemon
   stops sharing a host with a client.
