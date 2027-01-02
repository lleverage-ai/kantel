# @kantel/compute

The compute plane's control-plane API: every route in `@kantel/api`'s `computeRoutes` (accounts and organisations,
sandboxes and their commands, files, ports, SSH, desktop and browser, snapshots, scoped API keys, the proxy's settings,
events, webhooks, OpenTelemetry export and the super-admin's hosts), served over a `SandboxBackend`. The self-hosted
gateway always serves it, and its console runs on it.

- `createComputeApi({ backend, store?, authenticatePerson?, fetch?, now?, basePath?, publicUrl? })` (`.`): answers a
  compute route, or resolves `undefined` for any other path so a gateway can chain it. It holds the webhook dispatcher
  and the telemetry exporter; start their timers, or call `drain()` and `flush()` yourself.
- `createGatewayApi(settings, own)` (`src/gateway-api.ts`): the same API as both gateways make it. The deployment's
  settings go on alike; every other option is written out by each gateway, `undefined` for one it leaves out, so an
  option the API gains doesn't compile until both say what they do with it. `joinCompute` (`@kantel/hosts/join-compute`)
  does the same for what hosts ask of the compute service.
- `SandboxBackend` (`src/backend.ts`, a map of its parts in `src/backend/`): what the API asks of the machines. The
  control plane keeps every record; the backend keeps machines and the bytes of their disks, and names a snapshot by an
  opaque `ref`. [`@kantel/hosts`](../hosts/README.md) implements it, placing sandboxes on the hosts that dialled in and
  relaying each call to the host agent.
- `createStubBackend()` (`./stub`): the same in memory, for tests and local runs. Each sandbox is a just-bash shell over
  an in-memory file tree, so commands and files really work; snapshots copy the tree. microVM-only features (SSH,
  desktop, browser, pause) answer `https://stub.kantel.invalid/…` URLs that go nowhere, and `not_supported` on an
  isolate, as hosts do. Nothing is isolated or persisted.
- `createMemoryStore()` (`src/store.ts`): the records, in memory, behind `ComputeStore`.
  `createSqlComputeStore(driver)` (`./sql`, over `@kantel/sql`; run `migrateComputeStore(driver)` first) keeps them
  in one SQL table instead, Postgres or SQLite, so a gateway keeps them across restarts and its replicas share them.
  It isn't exported from `.`, so the stub's bundle stays free of it. Each kind of record's part of both is in
  `src/store/`: `webhooks.ts` has what one holds and its memory store, and `webhooks-sql.ts` its SQL.
- Keys: `ksk_…`; only the SHA-256 of the secret is stored. A person's bearer goes to `authenticatePerson` (the
  gateway's sign-in); a person acts in their personal account unless `account` names an organisation they're in.
- Webhooks (`src/webhooks.ts`) are signed as [Standard Webhooks](https://www.standardwebhooks.com/)
  (`webhook-id`, `webhook-timestamp`, `webhook-signature: v1,…`); `verifyWebhook` checks one. A failed delivery is
  retried after 5 s, 30 s, 2 min, 10 min, 1 h, 6 h and 12 h, and a webhook that keeps failing is disabled. A
  dispatcher claims a delivery before sending it, so two gateways sharing a store send it once.
- OpenTelemetry (`src/telemetry.ts`): lifecycle events as OTLP logs and usage as OTLP metrics, over OTLP/HTTP JSON
  to the account's endpoint.
- Both go through the outbound guard (`src/outbound.ts`): HTTPS to public addresses only, no redirects followed, and
  errors in the guard's own words. On Node and Bun (`createNodeOutbound`, `./outbound-node`) it connects to the address
  it judged; on a Worker, which can't choose one, it judges the URL. A gateway passes it as `outbound`, with what its
  deployment allows besides (`KANTEL_OUTBOUND_ALLOW`, `parseOutboundAllow`).
- Costs come from `PLACEHOLDER_RATES` until a deployment sets its own prices (`rates`). Until then `getSandboxShapes`
  answers no `rates`, and the CLI and console show no cost.

## Where things are

`src/service.ts` makes the parts a group at a time, in this order, and joins their routes. A group is given the ones
before it that it needs, so a part may use its own group's earlier parts and those of the groups its file takes:

| Group | Makes |
| --- | --- |
| `service/ground.ts` | The store as all have it, sandboxes' records and claims, background work, wakes, idempotency, base images, and what the options come to |
| `service/hosts-and-disks.ts` | Pools' records, the host registry, which hosts hold which disks, snapshots' bytes |
| `service/access-and-events.ts` | Who may reach a sandbox, the fence of an account being deleted, events, failures, usage, a sandbox's view |
| `service/sandbox-use.ts` | Sticky disks, file URLs, mounts, guest calls, commands, snapshots, and stops |
| `service/egress-and-environments.ts` | Egress and Git signing, changes of policy, environments and their set-up |
| `service/sandbox-life.ts` | Templates, boots, moves, upgrades, losses and recreations, creates, and the routes that list, start and stop |
| `service/fleet.ts` | GitHub runners, and hosts as they are run: their routes, pools' routes, evacuations, what hosts report and ask |
| `service/accounts-and-callers.ts` | Keys and device logins, accounts and their deletion, who is calling |
| `service/timed-work.ts` | The sweep and the other duties |

A subject of many files has a folder of its own; the rest are in `src/`. Each file's header says what it decides and
what it leaves to others. A `*-outcomes.ts` or `*-plan.ts` only decides: it changes nothing, and the file beside it
carries out what it says.

| Subject | Decides | Serves the routes |
| --- | --- | --- |
| Making and forking a sandbox | `create-plan.ts`, `machine.ts`, `shapes.ts` | `creates.ts` |
| Starting, resuming, recovering | `boots.ts`, `boot-sources.ts`, `boot-outcomes.ts`, `stuck-starts.ts` | `starts.ts` |
| Stopping, pausing, deleting | `stops.ts`, `stop-outcomes.ts` | `stop-routes.ts` |
| Moving to another host | `move-outcomes.ts` | `moves.ts` |
| What becomes of exposed ports | `ports-kept.ts` | each step that ends them |
| Upgrading an isolate | `upgrade-plan.ts` | `upgrades.ts` |
| A lost host's sandboxes | `hosts/lost-hosts.ts`, `losses.ts`, `recreations.ts` | none |
| What is due, and what a gateway left part way | `due.ts`, `sweep.ts` and its parts in `sweep/`, `claims.ts` | none |
| A sandbox's record, who may reach it, what to do next | `sandbox-records.ts`, `store/sandbox-rules.ts`, `sandbox-access.ts`, `callers-now.ts`, `sandbox-sight.ts`, `sandbox-ready.ts`, `start-waits.ts`, `next-step.ts` | `sandbox-routes.ts` |
| Commands | `commands/command-runs.ts`, `commands/command-ends.ts`, `commands/command-kills.ts` | `commands/command-routes.ts` |
| Files, processes, ports, SSH, desktop, browser | `guest-calls.ts` | `guest-calls.ts`, `file-urls.ts` |
| Snapshots | `snapshots/snapshot-outcomes.ts`, `snapshots/snapshot-pools.ts`, `snapshots/snapshot-copies.ts`, `snapshots/snapshot-expiry.ts` | `snapshots/snapshots.ts` |
| Egress and Git signing | `egress/egress-resolution.ts`, `egress/egress-enforcement.ts`, `egress/egress-delivery.ts` | `egress/egress-routes.ts`, `egress/proxy-settings.ts` |
| Environments | `environments/environment-resolution.ts`, `environments/environment-forms.ts`, `environments/environment-setup.ts`, `environments/pending-set-up.ts` | `environments/environment-routes.ts`, `environments/environment-contents.ts`, `environments/environment-git-signing.ts`, `environments/sandbox-environments.ts` |
| Hosts | `hosts/host-eligibility.ts`, `hosts/host-access.ts`, `hosts/host-registry.ts`, `hosts/host-views.ts`, `hosts/host-joining.ts`, `hosts/host-revocation.ts` | `hosts/host-admin.ts` |
| Moving every sandbox off a host | `hosts/evacuation-outcomes.ts`, `hosts/evacuations.ts`, `hosts/evacuation-moves.ts` | `hosts/evacuation-routes.ts` |
| What hosts report and ask | `hosts/host-reports.ts`, `hosts/host-answers.ts` | none: over the host's link |
| Pools | `hosts/placement-pools.ts`, `hosts/host-pool-moves.ts` | `hosts/pools.ts` |
| Accounts, members, invites | `accounts/account-fence.ts` | `accounts/accounts.ts` |
| Deleting a person or an organisation | `accounts/account-deletion.ts`, `accounts/account-deletion-outcomes.ts`, `accounts/person-deletion.ts`, `accounts/organisation-deletion.ts`, `accounts/account-clearing.ts`, `accounts/still-owned.ts` | none: begun by `accounts/accounts.ts` |
| Leaving an organisation | `accounts/departures.ts`, `accounts/departure-outcomes.ts` | none: begun by `accounts/accounts.ts` |
| Who is calling, API keys, device login | `auth.ts` and its parts in `auth/` | `credentials.ts`, `caller.ts` |
| Events, webhooks, telemetry | `webhooks.ts`, `telemetry.ts` | `events.ts` |
| Usage and cost | `usage/usage-ticks.ts`, `usage/usage-arithmetic.ts` | `usage/usage-readings.ts` |
| Sticky disks, and which hosts hold what | `disks/holdings-outcomes.ts`, `disks/disk-locate.ts`, `disks/sticky-disk-pools.ts` | `disks/sticky-disks.ts` |
| Mounts | `mounts/mount-sources.ts`, `mounts/mount-statuses.ts` | `mounts/mounts-service.ts`, `mounts/bundle-records.ts`, `mounts/bucket-sources.ts`, `archives.ts` |
| Templates and base images | `templates/template-specs.ts`, `templates/template-starts.ts`, `templates/template-cache.ts`, `templates/base-status.ts` | `templates/template-routes.ts`, `templates/image-patching.ts` |
| GitHub runners | `runners/runner-plan.ts`, `runners/runner-room.ts`, `runners/runner-life.ts`, `runners/runner-kinds.ts` | `runners/runner-integrations.ts`, `runners/runner-connections.ts`, `runners/runner-kind-routes.ts`, `runners/runner-webhooks.ts` |

## A local server

```sh
node packages/compute/src/serve.ts --port 58190
```

It serves the API over the stub backend, makes a super-admin (`admin@localhost`) with an API key holding every scope,
and prints `KANTEL_URL=…` and `KANTEL_API_KEY=ksk_…` (`KANTEL_COMPUTE_BOOTSTRAP_KEY` fixes the secret). The CLI
(`apps/cli`) and its MCP server work against it:

```sh
printf %s "$KANTEL_API_KEY" | kantel login --key-stdin --url http://127.0.0.1:58190
kantel new
```
