# Compute state contract

What every backend for the compute plane's shared state must guarantee, so that several gateway instances (and the
hosts behind them) agree on sandbox state. The self-hosted gateway implements it in SQL (Postgres, or SQLite under
`node:sqlite`). The Cloudflare Worker can implement it in D1 or in Durable Objects. A backend that passes the conformance
suites below and keeps the guarantees in this file is equivalent, whatever it stores.

This file describes what the code does and marks what it leaves open. Status on 31 Dec 2026:

| Part | Interface | Where | Status |
| --- | --- | --- | --- |
| Records | `ComputeStore`, `Collection<T>` | `packages/compute/src/store.ts`, `sql-store.ts`, each kind's part of both in `store/` | on main (#577) |
| Host registry | `HostStore` | `packages/hosts/src/store.ts`, each kind's part of it in `store/` | on main (Postgres or SQLite, D1, DO) |
| Relay state | `RelayStore`, `TunnelTickets`, `RelayAccess` | `packages/hosts/src/relay-store.ts`, `tunnel.ts`, `relay-access.ts` | on main (#587) |
| Host connections | the hub (`packages/hosts/src/hub.ts`), `ClusterStore` and `HostCluster` | `packages/hosts/src/cluster.ts`, `apps/selfhosted/src/gateway/cluster.ts` | on main (#592): forwarded to the owning replica (§8) |

## 1. Records

`ComputeStore` is one `Collection<T>` per kind. Every record has a string `id`, and the store treats the rest as an
opaque JSON document.

| Kind | What it is | Secrets |
| --- | --- | --- |
| `users`, `accounts`, `members`, `invites` | people, personal accounts and organisations, membership | invite codes as SHA-256 |
| `sandboxes` | a sandbox: `state`, `hostId`, `latestSnapshotId`, `pausedSnapshotId`, `ports`, `runs`, `stopsAt`, labels | none |
| `commands` | a command run in a sandbox, its state and output | none |
| `snapshots` | automatic (stop) and saved snapshots, with the backend's opaque `ref` | none |
| `apiKeys` | `ksk_` keys with scopes, `revokedAt`, `expiresAt` | SHA-256 only |
| `webhooks`, `deliveries` | endpoints and queued deliveries | the signing secret, sealed or in the clear (below) |
| `environments` | what sandboxes start with: variables, secret files, repositories, grants, a signing key | protected values, files and keys sealed |
| `policyChanges` | changes to `environments` or `proxies` not yet marked on every sandbox they are for, written with the change | none |
| `telemetry`, `proxies` | OTLP export and egress proxy settings per account | header values, sealed or in the clear (below) |
| `hosts`, `joinTokens` | the API's view of hosts (name, labels, drain, revoke) and join tokens | SHA-256 only |
| `events` | the event log | none |
| `eventOutbox` | events whose webhook deliveries may not be queued yet, written with the event (`eventWrites`) | none |
| `idempotency` | an idempotent call's claim on its key while it works, then its first answer, by caller, operation and key | an answer holding a secret is sealed, or without a secrets key not kept; a webhook's secret is then in the clear, as are those kept by versions before it was sealed, until `KANTEL_SEAL_STORED_SECRETS` is `on` |
| `deviceLogins` | device sign-in (RFC 8628 style) | a key secret, until collected (at most 15 minutes) |

`HostStore` keeps hosts (credential as SHA-256), join tokens (as SHA-256) and placements: which host each sandbox is
on, with its tier, size and resources. A sandbox's disk and memory are on its host, so it is on one host at a time, and
changes host only by a move, or by being made again elsewhere once its host is lost (below).

**Who owns a moving sandbox.** Its placement names one host, whose sandbox it is. A move (or an isolate's upgrade on
another host) is kept on that placement (`move`, `upgrade`) before anything is sent, and until it ends the sandbox is
still its source's, while its target is held too (`occupying`). It becomes the target's in one conditional
`updatePlacement`, made only while that move is on it and no rollback of it has begun, which names the target, ends the
move, and records the source's copy as still to be deleted (`cleanup`). So of a switch and a rollback at once one wins,
a move cut short is settled from the placement alone (switched, it is done; not switched, it is undone), and both hosts
are held until the source's copy has gone. The sandbox's own record names the source until the target's machine is
published (`moving`, §3). A lost host's sandbox is made again on another host only over its fence (`fenced`), which has
the lost host delete its copy before it is used again.

**Webhooks' secrets and header values** (`stored-secrets.ts`) are what the control plane has to read again to send with.
A record holds one of two forms, and a gateway reads both: in the clear (`secret`, `headers`, `upstreamHeaders`), or
sealed with the deployment's secrets key (`sealedSecret`, `sealedHeaders`, `sealedUpstreamHeaders`: AES-256-GCM, bound to
the record and field). Where a record has both, an older gateway wrote the clear one after the sealing, and it wins.
Which form is written is the deployment's (`KANTEL_SEAL_STORED_SECRETS`), because a gateway from before the sealed form
can't read it: `off` until every gateway reads both, then `on`, and `undo` before going back. With `on` or `undo` each
gateway converts the stored records as a duty of its own (`ComputeService.runDuties`): a page of 100 a second from its
start until none is left, then all of them again every hour, those that failed included. A conversion is an `update`
(§2) that writes only over the value it read, so it never undoes a rotation and any number of gateways may run it.
Without a secrets key they stay in the clear.

**The secrets key** (`secrets.ts`, `resealing.ts`). A sealed value names the key that sealed it by an ID (`kid`), and one
from before keys were named has none and is tried with each. A gateway seals with one key and opens with any it is given
(`KANTEL_SECRETS_OTHER_KEYS`), so while the key is changed every gateway must open with the new one before any seals with
it. The same duty seals again what another key sealed, in every collection that holds sealed values (`SEALED_IN`), at
most a page of a collection a second (100 records, 10 of environments). The `sealKeys` setting holds the IDs of the keys
that may have sealed a stored value: a gateway adds its own before it looks, and a look that found nothing on another key
takes the rest out. So a gateway with one key looks only until it is the only one there, and one that lacks a key there
says so as it starts. A version from before `kid` ignores it, and reads what its one key sealed.

Nothing in the store may be logged.

## 2. Reads and writes

These hold for every collection (`Collection<T>` in `store/collection.ts`), and the memory store is the reference.

- **Copies in and out.** `get` and `list` answer copies. A caller changes a record only by writing it back.
- **`put` is an upsert.** It replaces the whole record and is last-writer-wins. It doesn't compare versions.
- **`insert` is insert-if-absent.** It writes the record only when no record has its ID and answers whether it did. Of
  several writers inserting one ID at once, on any gateway, exactly one gets `true`. A deleted record's ID can be
  inserted again. The SQL store does it in one statement (`INSERT … ON CONFLICT DO NOTHING RETURNING id`).
- **`update(id, change)` is a compare-and-set.** It reads the record, calls `change`, and writes the result only if
  nothing else wrote the record in between. If something did, it reads again and calls `change` again, so `change` must
  be pure and may run more than once. `change` answering `undefined` writes nothing. A missing record is never
  written (`update` answers `undefined`). The SQL store retries 50 times and then throws. A backend may retry fewer or
  more times, but it must never write over a version it didn't read.
- **`update(id, change, expected)`** takes the caller's copy of the record when it has one, such as the record it has
  just written. A backend **may** call `change` on that copy first and write only if the stored record is still
  exactly that copy, which saves the read. The SQL store does it in one statement (`UPDATE … WHERE data = ?`, the JSON
  it would have read). If the record is no longer the copy, or `change` answers `undefined` for it, the backend reads
  it as usual and calls `change` again. So the answer is the same as without `expected`. A backend may ignore
  `expected` (the memory store does).
- **`delete`** answers whether there was a record.
- **What must land together is one write**, never two in a row, as a failure or a stopped gateway between them would
  leave a half nobody finishes:
  - a sandbox's change and the events it says (`sandboxes.update` with `Says`), each with its outbox record (§5);
  - new sandboxes, all of them or none, with their events, and within the account's limit where there is one
    (`insertSandboxesWithinLimit`);
  - a saved snapshot let through, and the end of the one it replaces, only while its account's saved snapshots are as its
    name and their number were checked against (`admitSavedSnapshot`), with the events both say (§5);
  - a snapshot's deletion, only while its sandbox doesn't name it, and the event that says it (`changeUnnamed`);
  - a snapshot taken of a running sandbox, and that sandbox naming it as its newest (`putSnapshotOf`);
  - a change to an environment or to proxy settings that sandboxes must hear of, and the `policyChanges` record of it
    (`PolicyCollection`). It is deleted once each sandbox's `egressRevision` has moved on, and the sweep of any gateway
    carries out one still there after 30 s;
  - an organisation and its first owner, only while that person is there and isn't deleting their account
    (`ownerWrites.found`), in turn with every other write that may leave an organisation without an owner;
  - a join token's use, only while its account and its maker's membership and deletion are as they were read
    (`updateJoinToken`).
- **`list(where)`** answers the records whose top-level fields are `===` to each defined field of `where` (`matches`
  in `store/collection.ts`), **oldest first by first insertion**. A replace (`put` over an existing ID) keeps the
  record's place. A backend may narrow the query in its own query language, but it must answer exactly what `matches` would.
- **Reads after writes.** A write that has resolved is visible to every later read on every gateway. No backend may
  answer reads from a replica that lags or from a cache. The service caches no record either: every call reads the
  key, membership and account it acts on.
- **Fields that are kept loosely.** Two fields are written at most once a minute rather than on every call, so a
  busy key or host doesn't cost a write each time:
  - an API key's `lastUsedAt` is recorded only when the recorded one is 60 s old or more
    (`API_KEY_LAST_USED_PRECISION_MS`), and off the call's path: the call doesn't wait for it, and a write that fails
    is dropped. The `update` checks the age again against the stored record, so of many calls that saw it stale, on
    any gateway, one writes, and an older use never overwrites a newer one, a revoke or a rotation. It is a hint for
    people, and nothing decides access by it.
  - the API's host record's `lastSeenAt` is written when anything else about the host changed, or once it is 60 s
    stale (`HOST_SEEN_PRECISION_MS`). The host list and host reads answer it fresh from the host registry, and
    placement reads `lastSeenAt` from the registry's own record (§5), which the owning replica writes on every
    heartbeat.

The SQL store keeps one row per record in `compute_api_records(kind, id, seq, version, data)`. `seq` gives the order
and `version` the compare-and-set. `seq` comes from a sequence on Postgres, and from `MAX(seq)+1` per kind on SQLite,
which is safe only because SQLite has one writer.

## 3. Sandbox lifecycle

States are `starting`, `running`, `stopping`, `stopped`, `paused`, `error`, `lost`, `deleting` and `deleted` (and
`moving`, which the API answers for one with a move under way, its record keeping the state it is in). A lifecycle
call (create, stop, resume, start, fork, recover, delete) puts the sandbox in its passing state, answers at once
(unless `wait: true`), and finishes in the background: `starting` becomes `running` or `error`, `stopping` becomes
`stopped` or `paused`, and `deleting` becomes `deleted`.

**What the contract needs.** Each move into a passing state must be **conditional on the state it was read in**. A
gateway that loses the race to another gateway must answer as if the other gateway's call had come first: a second
`stop` on a `stopping` sandbox is a `conflict`, or the same answer, and never a second `backend.stop`. Only the gateway
that won the transition may call the backend for it. The background step that finishes it (`running`, `stopped`, …)
must also be conditional on the passing state still being the one it set. Otherwise a `delete` that landed meanwhile
would be overwritten.

**How (#597).** Every lifecycle write goes through `transition()` (`sandbox-records.ts`), an `update` (§2) that
writes only while the sandbox is still in the state the call read it in:

- **Into a passing state.** `stop` (and pause), `start`, `resume` and `recover` move from the state they read. A
  call that loses answers `409 conflict` ("The sandbox is stopping") and calls nothing on the backend. A `start` or
  `resume` that finds the sandbox already `starting` or `running` answers it as it is. `delete` moves from any state
  but `deleted`, and answers a deleted sandbox as it is. A delete already under way (on another gateway, or one that
  died) is done again: destroying is idempotent, and only one of them writes `deleted`.
- **Out of it.** `boot()` writes `running` only from `starting`, the stop's background step writes `stopped` or
  `paused` only from `stopping`, and the delete's writes `deleted` only from `deleting`. A step that finds the sandbox
  moved on writes nothing and emits no event.
- **`fail()`** writes `error` only from the passing state its own work set (`starting`, `stopping` or `deleting`), so
  a stale step never writes `error` over a state another call left.
- **The auto-stop sweep** still runs on every gateway. Its move to `stopping` is conditional on the sandbox being
  `running` *and* still past its `stopsAt`, so exactly one gateway stops an expired sandbox, and one that another
  gateway extended meanwhile isn't stopped.
- **Every stop is claimed.** The move to `stopping` writes when (`stopClaimedAt`) and what was asked (`stopAsked`: its
  reason, whether it keeps the memory), whoever asked, and its gateway moves the claim on every 20 s while it is at it.
  One quiet for 5 minutes is a stop whose gateway died: any gateway's sweep hands the sandbox back as `running`, owed
  that stop (`stopFor`), and makes it again. The first gateway's late writes are fenced by `lifecycle`.
- **Every boot is claimed.** The write that makes a sandbox `starting` (a create or fork as it is stored, a start, a
  making again on another host) says when, and its gateway says so again every 20 s until the boot ends. One quiet for 2
  minutes is a boot whose gateway died: any gateway's sweep takes what its host has, asking it, and ends as `error` one no
  host was given. A host that is away settles it as it comes back, or is lost.
- **A boot ends only the lifecycle it began.** Its success, its failure and its clean-up are conditional on that
  `lifecycle`: a sandbox given up on and started again is the later start's, whatever comes of the first. What it made
  late is let go by its attempt (`DestroyOptions.attempt`), never by the sandbox's ID alone.
- **"It isn't there" is the weakest evidence.** It counts only where the host was asked after the boot's gateway last said
  it was at it, that lease is unchanged as it is written, and the host has nothing under way that could still make it: it
  says so (`HOST_FEATURES.making`), or as long has passed as it may carry on unasked (`HOST_UNASKED_MS`).
- **What is owed, and when, is one table** (`src/due.ts`). The sweep acts on what it says is due, and each gateway is
  woken (by its own timer, or `wakeAt` where it sleeps between requests) for the soonest of the rest, armed on every
  write of a sandbox. No sweep runs every few seconds: a self-hosted gateway otherwise looks once a minute, for what
  another replica left behind.
- **Use is recorded late, and an idle stop allows for it.** A gateway writes a sandbox's first use after a quiet spell at
  once, and then at most one every 15 s (`ACTIVITY_WRITE_MS`). It holds the latest one back, writes it by a timer of its
  own once that window ends, whether or not a sweep runs, and tries again one that failed. So the store may be a window
  and a write behind, and an idle stop falls due only 30 s (`IDLE_STOP_GRACE_MS`) past the idle time: a use only another
  gateway saw has landed by then. A gateway counts its own unstored use at once.
- **A change of state says its event in the same write.** `transition` is given what the change says
  (`Events.saying`), and the store writes the change, the event and its outbox record together (§2). So there is an event
  of each change that landed, and one only: a gateway that stops straight after leaves nothing owed but the event's
  deliveries, which its outbox record has another queue, and a change that didn't land, or lost to another, says nothing.
  A new sandbox is stored before the last checks that can refuse it, so its record says that it owes `sandbox.created`
  (`createdOwed`). Its create's last write clears that and says the event; a refused one is deleted, with no event to take
  back. Where the gateway went first, the next change that says an event says this one before it.
  A loss is the exception, because which event it has (`sandbox.lost`, or `sandbox.recreated`) is known only once making
  the sandbox again has been tried: its move to `lost` keeps the event's ID on the record (`lostEvent`, `recreating`),
  the event is stored under that ID, which storing again changes nothing, and only then is the marker cleared.
  A saved snapshot's save, replacement and deletion say theirs the same way (`Events.sayingOfSnapshot`), each once: of
  two calls that delete one at once, the one whose write moved it to `deleting` says so.
- **Writes of other fields** (`updateSandbox`, port exposures, usage samples, `latestSnapshotId`) are `update`s too,
  so they never put back a state they read before a transition.
- **A sandbox's newest snapshot is never put back to an older one.** What moves a sandbox on (a stop, a move, an upgrade,
  a loss, a delete) writes its `latestSnapshotId`, or clears it, in that same write. A snapshot taken as it runs becomes
  its newest only while its `lifecycle` is as it was when the snapshot was asked for and no later-asked one has: else it
  is history only. Two that overlap are of the same run, and ordered by the clocks of the gateways that took them: near
  enough, as either is one to resume from.
- **A sandbox never names a snapshot that was deleted.** Until its sandbox names it, a snapshot is seen only while a stop
  that took it has its sandbox `stopping`: one taken as it runs is stored and named in one write. So a delete reads the
  snapshot, then the sandbox, and is refused while that is `stopping`, or named by one that resumes from it. A stop whose
  gateway died is made again (above), which lets go of the snapshot nothing came to name. A delete of a running sandbox's
  newest first moves the sandbox back to an older one, named only while that is there (`nameSnapshot`), and a record goes
  only while its sandbox doesn't name it (`deleteUnnamed`): of two deletes, the second sees the first.

The queue inside each process (`pending`) still orders one gateway's own work on a sandbox. It no longer has to
protect anything across gateways.

**Round trips (TASK-4754).** A `wait: true` create, called with an API key, makes 16 statements in 12 rounds
(statements sent together share a round), where it made 28, each its own round. Reads that don't depend on each other
go together: the membership and the account; the host registry, the API's host records and the proxy settings. A sandbox
and its event are one write (who may see an event is decided by its sandbox, so an event must never be visible before
it), and an event's webhook deliveries are queued once it has landed. An
event's outbox record (§5) is written in the same request, so neither costs the create a round: one statement in
Postgres (each a data-modifying `WITH`, since a Postgres batch is a request a statement), one batch in D1
and SQLite, whose driver answers the batch's rows (`batchQuery`); the record's insert is
conditional on a webhook that wants the event, so an event none wants (the create's, here) needs no statement to clear
it either. The backend's hosts are read once per create, not
twice, and without their placements. Nothing written is read back: the host registry answers the placement it wrote,
`boot()` moves the sandbox to `running` from the record as written (`update` with `expected`, §2), and the call
answers the record `boot()` wrote. `packages/hosts/test/create-statements.test.ts` fails if the create needs more.
Revocation is unchanged (§7), as nothing is cached.

Seen on two replicas before the fix: 1 of 10 simultaneous double stops ended `error` ("is stopped, not running")
after `sandbox.stopped`. `packages/compute/test/replica-lifecycle.test.ts` runs two compute APIs over one database
and one backend: a stop, a resume and a sweep that read the sandbox before the other replica moved it, ten double
stops at once (one `backend.stop` each, none `error`), and two sweeps of one expired sandbox (one stop).

## 4. Idempotency

`createSandbox`, `forkSandbox` and `runCommand` take an `Idempotency-Key`. The same caller, operation and key must
create **at most one** sandbox (or fork set, or command), whichever gateway each attempt lands on, and must answer the
first answer to every retry.

**How (#596).** `once()` in `idempotency.ts` **claims the key before it does the work**, with `insert`
(§2): a record `{id, createdAt, claim, claimExpiresAt}` with no `body`. Then:

- The call that wins the insert does the work and `put`s the answer as `body`. That is the same two round trips as
  before (the claim replaces the read that looked for an answer).
- A call that loses reads the record. With a `body`, it answers that body. While the claim is pending, it answers
  **`409 conflict`** ("still in progress; retry it once that call has answered"), and does nothing. On the gateway
  that holds the claim, a concurrent call with the same key instead waits for the answer (`inflight`, in memory), as
  before.
- **A claim lapses 60 s** (`IDEMPOTENCY_CLAIM_MS`) after it was taken or last renewed. The holder renews it every
  20 s while the work runs, so a long `wait: true` create or command keeps it. A gateway that dies mid-call stops
  renewing, and once the claim has lapsed the next call with the key takes it over with `update` (conditional on the
  claim still being lapsed and unanswered) and does the work. So a crashed claim holds a key for at most 60 s.
- A call that **fails** (throws) deletes its claim, so a retry does the work again, as before.

The one way two calls can still both do the work is a holder that stalls for over 60 s without renewing (for example a
frozen process) while another call takes over. Whichever answers last is stored.

Seen on two replicas before the fix: one key sent to both at once made two sandboxes. The two-replica test in
`packages/compute/test/sql-store.test.ts` holds the first create in the backend and checks that the other replica
answers `conflict`, then the same sandbox, with one backend create.

`stop`, `resume`, `start` and `delete` take no key. They are idempotent by state: stopping a stopped sandbox, resuming
a running one or deleting a deleted one answers the sandbox as it is. Section 3's conditional transitions keep that true
across gateways.

## 5. Acquisition, claims and leases

- **No warm pools.** Hosts keep no idle microVMs waiting for a create, hosted or self-hosted: an idle VM holds its
  memory. A create of a named size restores that size's template snapshot on the host (about 210 ms); a shape off the
  sizes cold-boots. There is nothing to claim, so nothing two gateways could double-claim. The welcome still sends
  `pools: {}` so a host from before pools were removed ends any it kept; `KANTEL_COMPUTE_POOLS` is ignored. Inside an
  isolate tier VM, kantel-isolate still keeps isolates pre-loaded for its account (`ISOLATE_POOL_SIZE`).
- **Placement.** The scheduler (`packages/hosts/src/scheduler.ts`) picks among the hosts *this gateway* sees as
  connected. It subtracts what it has placed since each host's last heartbeat (`reserved`, kept in memory per process).
  Two gateways placing at once don't see each other's reservations, so they can place more on one host than its
  heartbeat allows, until the next heartbeat. The host then refuses what doesn't fit, and the create ends in `error`
  rather than in a lost or duplicated sandbox. A shared reservation isn't required for correctness, and this contract
  leaves it open.

  **Reservations expire with the host's next report (#599).** Each reservation is stamped with when it was
  made. The replica holding the host's socket clears its own on each hello and heartbeat, as before. Every replica
  also counts a reservation only while it is newer than the host's `lastSeenAt` in the shared registry, which the
  owning replica writes on each hello and heartbeat. So a replica that places on a host held elsewhere stops counting
  its placements once the host reports again (every 15 s by default), and never sees the host as full for longer.
  Before this, such a replica refused creates as `full` until it restarted. The stamp and `lastSeenAt` come from
  different replicas' clocks, so clock skew between replicas moves the expiry by that much. A backend that keeps
  reservations shared (or in one Durable Object per host) may expire them however it likes, as long as one host's
  report ends them.
- **Join tokens** are spent once by one conditional update (`spendJoinToken`). Two hosts racing with the same token
  can't both join. An account's token is spent only while whoever made it may still add hosts there, under the membership
  they made it in, and neither they nor the account are being deleted, judged in that same write (`updateJoinToken`). It
  is asked again once the host is stored (`stillGood`), and a host whose token stopped being good in between is revoked
  before its credential is handed over. So of a join and a removal, demotion or deletion, one sees the other.
- **Webhook deliveries** are leased. A dispatcher claims a due delivery by moving `nextAttemptAt` past its request
  timeout plus 5 s, with `update`. If the dispatcher dies, the delivery falls due again when that lease expires, so a
  delivery is sent at least once and normally exactly once.
- **Every stored event is delivered (LLE-19603).** An event and its outbox record (`eventOutbox`, the event's ID) are
  written together or not at all (`eventWrites.put`: one statement in Postgres, one batch in D1 and SQLite, one turn in
  memory), when a webhook wants the
  event. It is held for the gateway that wrote it (`claimedUntil`) for `OUTBOX_GRACE_MS` (30 s). Its deliveries are
  queued once the write has landed, and only then is the record deleted. A record still there after that is one whose
  gateway died, or failed to queue, in between: any dispatcher's `drain()` claims it (leased, as deliveries are), queues
  the event's deliveries and deletes it. A
  delivery's ID comes from its event's and its webhook's, and is `insert`ed, so queueing an event twice (that
  catch-up, a retry, or an event stored again under its ID) adds no delivery. Receivers drop the duplicates that
  at-least-once delivery still allows by `webhook-id`, which is the event's ID on every attempt. A webhook created as
  an event is written may or may not get it.
- **Device sign-ins** move `pending` → `approved`/`denied` with `update`. The secret is collected once.

## 6. Relay: tunnel tickets, port exposures and grants

These live in `RelayStore`. They are shared by every gateway and survive a restart.

- **Tunnel tickets** (desktop, CDP, SSH): a ticket is `{id}.{secret}`. The store keeps the ID, the SHA-256 of the
  secret, the sandbox, the port, `expiresAt` (at most 60 minutes ahead), the grantee and, for a desktop ticket, its
  mode (`control` or `view`; a row with any other mode is refused). A desktop ticket opens only the desktop's route, and
  any other ticket never opens it. `verify` finds the row by ID,
  compares the hash in constant time and checks expiry. Expiry limits when a connection may *start*. A ticket can be
  used for several connections until it expires, and a connection that opened in time stays open until revoked (§7).
  The store has no signing key, so there is nothing to share or rotate between gateways. Expired rows are swept.
- **Port exposures**: keyed by the label `{port}-{subdomain}`. A row holds the sandbox, the port, the SHA-256 of the
  token (absent for a public port) and the grantee. Exposing a port again replaces the row, which ends the old token.
  Hiding the port or deleting the sandbox removes its rows. A stop, a move and a recovery keep them, and a boot removes those of ports
  the sandbox no longer lists. The token appears only in the answer to the expose call. The sandbox record keeps the URL without it.
- **Grantee**: who the access was given to, as JSON: `{"kind":"key","keyId":…}` or
  `{"kind":"person","userId":…,"session":…}` (`encodeGrantee` in `packages/compute/src/auth/grantees.ts`). The store doesn't
  parse it.

## 7. Revocation

`ComputeService.stillAllowed(grantee, sandboxId)` decides whether access may go on. It is true only if the key is
neither revoked nor expired (or the person's sign-in is live), and the grantee can still see the sandbox with the
`access` scope. It reads only shared records, so every gateway gives the same answer.

- A **new** tunnel connection or port request asks first. It may reuse an answer up to 1 s old.
- An **open** session (WebSocket, SSH) is held by the gateway that carries it and asked about again every 2 s. When
  the answer is no, the session is closed with code 4003.
- If the check fails (the store is unreachable), the relay refuses: access must not outlive a revocation it couldn't
  check.

So revoking a key, signing out or leaving the organisation on any gateway ends sessions on every gateway within about
one interval (≤ 2 s plus one check). No message passes between gateways: the shared records are the signal. A backend
that pushes revocations (for example a Durable Object holding the sessions) may end them sooner, but never later.

## 8. Host connections

Each host keeps one outbound WebSocket to one gateway (the hub). Calls to a host (`create`, `stop`, `fork`, a tunnel's
bytes, a port's request) must reach the gateway that holds that socket, whichever gateway the client called. The
contract requires that every gateway can reach every connected host.

The self-hosted gateway **forwards to the replica that holds the socket** (`ClusterStore`, `HostCluster`):

- `compute_gateway_replicas`: each live replica's address (`KANTEL_REPLICA_URL`) and Ed25519 public key, with a
  heartbeat. A replica not seen for 10 s is gone, and nothing is routed to it.
- `compute_host_owners`: which replica holds each host's socket, with an epoch that grows with each claim. A replica
  releases only its own claim, so a late close of an old socket never erases a newer one. A replica that finds its host
  claimed by another live replica closes its own socket, and the host reconnects.
- A call for a host held elsewhere goes to the owner over HTTP (NDJSON: the call's events, then its answer), and a port
  stream over a WebSocket. A replica serves a peer only for hosts connected to itself, so nothing bounces.
- Every request between replicas is signed with the sender's private key (never stored) over the recipient's ID, the
  operation, the time (±30 s), a nonce the recipient hasn't seen and the body's SHA-256. Anything else is a 404.

A Worker can meet this differently (§9.7).

## 9. Implementing it on D1 or Durable Objects

A Worker backend is equivalent if:

1. **It passes the conformance suites** that the memory and SQL stores pass: `packages/compute/test/sql-store.test.ts`
   (order, `update` with 20 concurrent writers ending at 20, `update` from a stale copy, copies, NUL and lone
   surrogates) and `one-write.test.ts` (§2's writes that land together, each failing part-way), and in
   `packages/hosts/test` the `HostStore` (`store.test.ts`, who owns a moving sandbox among them), tickets (`tunnel.test.ts`), exposures (`ports.test.ts`)
   and revocation (`relay-access.test.ts`) tests. `createSqlComputeStore` already runs on D1 (Miniflare) in that suite, so
   **D1 can use the SQL store as it is**.
2. **`update` is a real compare-and-set** (§2). In a Durable Object with SQLite storage, one object serialises its own
   requests, so a read-modify-write inside one request is atomic, as long as nothing is `await`ed on another object
   between the read and the write. If records are sharded across objects (for example one per account), every record
   that one `update` touches must live in one object.
3. **Reads see every resolved write** (§2): no read replicas and no KV in front of the records. D1's read replication,
   if turned on, must not serve these reads.
4. **Order** is first insertion, kept across replaces (§2).
5. **Secrets** are kept only in the forms listed in §1, and records are never logged.
6. **Revocation** reaches open relay sessions within 2 s plus one check (§7), by polling `stillAllowed` or by pushing.
7. **Host connections** (§8): a Durable Object per host holding the host's (hibernatable) WebSocket gives each host one
   owner, and every Worker request can reach it by the host's ID. That meets §8 without anything forwarding between
   gateways.
8. **`insert` is atomic** (§2): of concurrent inserts of one ID, exactly one wins. In a Durable Object, check and
   write in one request with nothing awaited between. The conformance suite inserts one ID 20 times at once.
9. Sections 3 and 4 are service behaviour, not store behaviour. They hold on any backend whose `update` and `insert`
   meet §2.

## 10. Open questions

- Gateway-local state that isn't shared and isn't covered here:
  - the abort switches of detached commands (a `kill` that lands on another gateway marks the command killed but
    doesn't abort it)
  - the per-process placement reservations (§5), which now expire with the host's next report
  - the usage samples and events the telemetry exporter batches: a gateway that stops loses those it hadn't sent
- Two writes in a row still, where the second failing leaves the first: a sandbox's environments and
  `sandbox.environments_changed`, an environment's delete and its sandboxes' records of it, a key made for a device
  sign-in or a runner integration and the record that names it.
- Event delivery order across gateways: `events` are ordered by insertion. Two gateways emitting for one sandbox at once
  may interleave, and nothing orders them by sandbox.
