# @kantel/hosts

The control plane's side of the hosts: which machines joined, which one each sandbox is on, and every call to them. It is
the `SandboxBackend` that `@kantel/compute` serves its API over, and both gateways use it (`apps/selfhosted`,
`apps/cloudflare`). The other side is `kantel-host` ([apps/host](../../apps/host/README.md)), which dials out to the
gateway and keeps one WebSocket open.

It doesn't decide who may use which sandbox, which is `@kantel/compute`'s, only where one runs and how it is reached.

## The parts

| In `src/` | What |
| --- | --- |
| `backend.ts`, `backend-*.ts` | `createHostBackend`, the `SandboxBackend`, put together from a file for each subject |
| `service.ts` | `createHostsService`: the registry, and sandboxes placed on hosts and called through them |
| `scheduler.ts`, `placing*.ts` | Which host a create goes on, and what becomes of it once the host has answered, or hasn't |
| `moves.ts`, `move-*.ts`, `upgrades.ts`, `upgrade-*.ts` | A microVM moved to another host, and an isolate made a microVM |
| `hub*.ts`, `host-calls.ts` | The hosts' connections, and calls that outlast a dropped one |
| `cluster.ts`, `peer-calls.ts` | Several gateway replicas: a call for a host connected to another goes to that one |
| `send-rules.ts`, `stated-calls.ts` | What must still hold of a sandbox as its host is sent something, and its answer recorded |
| `held-hosts.ts`, `held-link.ts`, `link-holder.ts` | A host's connection held somewhere other than the control plane, as on Cloudflare |
| `tunnel.ts`, `ports.ts`, `desktop.ts`, `relay-access.ts` | Ways into a sandbox from outside, and ending them when access does |
| `store.ts`, `store/`, `relay-store.ts` | The records, in SQL or in memory: `store.ts` is the way in, with each kind of record's two stores in `store/` |
| `http.ts` | The routes hosts call (registration, bundles) and the operator's for hosts |
| `join-compute.ts` | What hosts ask of the compute service, joined the same way on both gateways |
| `protocol.ts`, `protocol/` | The protocol with `kantel-host`, in TypeScript: a map of it, and a file for each subject |

## One call, from the API to the guest

`POST /v1/sandboxes/{sandboxId}/commands`, on a microVM:

1. `@kantel/compute` checks the caller, records the command and calls its backend's `exec` (`command-runs.ts`).
2. `backend-commands.ts` makes it a `sandbox.exec` with the command's ID, and `sandbox-calls.ts` looks up the sandbox's
   host.
3. `checked-calls.ts` refuses it where the host couldn't enforce what the call carries, `host-calls.ts` waits for a host
   whose link has just dropped, and `cluster.ts` passes it on when the host is connected to another replica. Whichever
   has the host's link checks, as it sends the call, that the sandbox is still placed there as it was (`send-rules.ts`).
4. `hub-calls.ts` sends it on the host's WebSocket and waits for the answer with its ID.
5. `kantel-host` runs it in the guest ([apps/host](../../apps/host/README.md#one-call-from-the-websocket-to-the-guest)).

## The protocol's samples

`protocol.ts` and the Go in `apps/host/internal/proto` describe one protocol by hand. Both are held to
[`apps/host/internal/proto/testdata/samples.json`](../../apps/host/internal/proto/testdata/samples.json), a sample of
every frame and of every call's params and answer, so a change starts there. Hosts and gateways of different versions talk to
each other: a new field is optional, and what a host can do beyond version 1 is a feature it reports (`HOST_FEATURES`).

## Tests

From the repository root:

```sh
npx vitest run packages/hosts
```

They need no host: `test/fake-host.ts` stands in for `kantel-host`, and fails a test where what it is sent or answers
differs from the samples. Scripts that use real ones are in `apps/host/test`.
