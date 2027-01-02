# Hosts' links in objects of their own

Experimental, off by default (`KANTEL_HOST_OBJECTS`). Off, `KantelStack` holds every host's WebSocket and carries every
tunnel, as before. On, each host's is held by a `KantelHostLink` object named by the host's ID, and what passes between a
client and a sandbox's port goes client → that object → host. The stack keeps every decision and every record.

```
host ──WebSocket──► Worker ──► KantelHostLink ◄── Worker ◄── client of a port
                                  │   ▲
             hello, reports, asks │   │ calls to the host        (one RPC session, opened by the object)
                                  ▼   │
                               KantelStack
```

- The object runs a gateway's own hub (`createHostHub`): the same windows, timeouts and close codes. What the hub asks
  of its service goes to the stack (`@kantel/hosts/link-holder`), whose service has a hub that reaches those links
  (`@kantel/hosts/held-hosts`) and still takes a host that dials it.
- The Worker asks the stack once what becomes of a host's dial or a port's client (`wayTo`): the way to an object, a
  refusal, a redirect, or the page itself where the stack holds the link. Only a WebSocket over a link the stack holds is
  asked for again, once a session, as none can be handed back over RPC.
- The way says only what the stack decided, under 1 KB beside the request's own headers (Cloudflare takes 128 KB in all).
  The object reads the path, cookies and the rest off the request. One whose way it can't read (from a Worker of another
  version, during a deploy) it answers 503 with `Retry-After`: hosts dial again on it.

- A page, tunnel or WebSocket is opened only where its sandbox is still placed as it was when the stack sent the client
  on. The way names that placement and the host's *seat* (below) as it was read. Every hello of a host's takes a new seat,
  so the object opens the port at once while the link still has that one, and otherwise asks the stack first. A sandbox its
  host no longer has is refused by the stack, and never reaches the object.

**The replicas' seams.** Reused: `HostHub`, `createReliableHub`, `createRelayAccess` and their tests, which run over both
kinds of link. Not reused: `ClusterStore`'s claims and heartbeats, and signed requests. Replicas are equals that meet
through a database. Here the stack is the one authority, and only this Worker's bindings reach either side.

## Who may connect a host

The stack checks the credential before the Worker hands the socket over, and the host's record again at its hello.

| What ends a connection today | Here |
| --- | --- |
| Host revoked, or its account deleted, which revokes it (4003) | The same, one message later. If that can't arrive, the object's next word is refused, within 15 s |
| Key revoked, sign-in ended, person left, port hidden (4003, asked every 2 s) | The same code in the object, asking the stack for all its sessions in one call |
| Newer connection (4008), silent host (4009) | The same, by the object's hub |
| Sandbox stopped or deleted | The same: its host ends the stream |

### Why each page's request still asks the stack

A page with 80 assets is 80 calls of the stack, though its bytes pass it by. A port hidden, or given another token, is
refused from the next request; a key revoked, a sign-in ended or a person removed, within the second an answer is reused
for (`RelayAccess.allowed`). For the host's object to decide instead:

- The Worker would have to know the host by the port's name. A guess kept from the last answer would do, if the object
  checked it.
- The object would have to hear of every change before the stack answers whoever made it: ports, keys, sign-ins,
  members and who sees a sandbox. Those are in several stores, some end by the clock, and none says so today. While an
  object can't be told, either the change waits or the port stays open.
- With an answer kept for a time instead, a hidden port would stay open for that time.

So access would end later than now, or a revocation would depend on an object answering. A call is about 1 ms of CPU
(the Worker's part included, on a busy machine), so those 80 are under a tenth of a second of the stack's time: not worth
either. If the calls themselves become the load, the object can ask about all the requests that reach it in one turn
together, as it does for open sessions. That is as prompt as now, but saves calls, not checks, and still needs the guess.

## One owner

A *seat* is the stack's record, in memory, of who holds a host's link. It lasts as long as the RPC session the object took
it over. A newer seat, or the host dialling the stack, ends it, and an ended seat's words are refused.

- **Two objects** can't be: the name is the host's ID. In a **reconnect storm** the hub keeps the newest socket, and an
  older one's **late close** isn't a disconnect.
- **A deploy that turns it on or off** restarts every object, so every host dials again and goes where the new version
  says. An old Worker may still send one to the stack, which takes it. Switched off, the stack refuses seats, and the
  object closes its host for it to dial again.
- **Either side's reset** breaks the session for both at once. Nothing about ownership is stored, so nothing is stale.

## When an object doesn't answer

Reset: calls in flight fail as a dropped link's do, with the host's `run`, so `createReliableHub` waits up to 10 s and
asks again under the same operation ID, which the host carries out once. Silent: its seat ends after four heartbeats
(60 s), with the same result, and every call has its own limit. An object with no host connected says so, so a call never
sent isn't mistaken for one unanswered.

## The stack's own reset

Links and tunnels stay up. A tunnel outlives its last yes by 60 s, as when a gateway loses its database. Requests the
stack was answering fail, as now. The object takes a new seat at once, then every 0.25 to 5 s, with a hello made afresh:
the host's facts, `sandbox.list` asked now, and its last capacity. It is reconciled, and lost sandboxes fenced, as ever.

| Said meanwhile | |
| --- | --- |
| Usage ticks | Kept until taken, in order; numbered, so never counted twice |
| Egress and signing records, mounts | Kept. One whose answer was lost is said twice rather than lost |
| Sandboxes' states, heartbeats | Asked for again: the new hello has them |
| `secrets.fetch` and the like | Waits 5 s, then `unavailable`, which the host tries again |

Past 8 MiB unsaid, the object closes its host's link, and the host says everything again.

## Limits and cost

- **Memory:** 128 MB for one host. The stack's budgets are now each object's: 32 MiB waiting for the host, 32 MiB of
  relayed messages, 24 MiB of pages, 12 MiB of uploads, 8 MiB unsaid. All full they come close to it, as in the stack
  today, but then only that host's object goes.
- **RPC:** none for a port's frame. One for a page's request, a session's opening, a heartbeat or a tick. For a command,
  one, and one per batch of output.
- **A quiet host, a day:** its object never sleeps, so 10,800 GB-s, about $0.14 at list price. Its 23,040 messages count as
  1,152 requests.
- **Hibernation: later.** It needs 10 s of quiet and a host ticks every 5 s, and it wouldn't keep links up over a deploy.
  Worth it once hosts tick less while nobody watches.

## Turning it on

1. Deploy with the variable unset: the class isn't bound, and the deploy is as it was.
2. Set `off` and deploy. This adds the class and its migration, `v8`. **Never unset it after that, nor deploy a version
   from before this one:** Cloudflare refuses a config without a migration it has applied.
3. Name a few hosts by ID, separated by commas, then set `on`. `off` turns it off. Each deploy reconnects every host once.

An old host or CLI sees nothing. After a stack reset a host gets one more welcome, as when its settings change.

## Changing what they say to each other

A deploy reaches the Worker at once, and the stack and each host's object some minutes later, each in its own time. So once
the class has been deployed, a change to `wayTo`, to `HostWay` or to what an object asks of the stack takes two deploys: the
first reads the new form beside the old, and the second writes it. A rollback is the same in reverse. A field that the other
side may pass over, and does as it did without, takes one: `HostWay.sent` is one.

## Measured

kantel-host's link code to the Worker in workerd, on one busy machine (`test/host-objects-drill.ts`). The objects share a
process there, so the network between them isn't in it.

| | Off | On |
| --- | --- | --- |
| A command, 1,000 each in turn | median 8.1 ms, p95 13.4 | median 8.6 ms, p95 13.9 |
| The stack's sockets, per MB of a port's | 2.0 MB, 51 messages | nothing |
| Stack reset: 20 commands, 5 port sockets under way | 20 failed to their callers, 5 dropped | 20 failed to their callers, none dropped |
| Host's object reset | | none failed, 5 dropped |
| Both, as in a deploy | 20 failed, 5 dropped | 20 failed, 5 dropped |

Every command was done once, in every case.
