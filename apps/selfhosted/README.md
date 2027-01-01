# @kantel/selfhosted

The self-hosted gateway: one process that serves the console, the compute API, sign-in, identity and audit, and that
hosts connect to. It makes no machines itself: sandboxes run on hosts ([apps/host](../host/README.md)). To run the whole
stack, see [deploy/compose](../../deploy/compose/README.md); to install it,
[Install Kantel](../../docs/site/src/content/docs/self-hosting/install.md).

## The parts

| In `src/gateway/` | What |
| --- | --- |
| `main.ts` | The entry, with the environment it reads listed at the top |
| `compute-config.ts` | The compute plane's settings, each with what it does |
| `gateway.ts` | The one fetch handler, with every route listed at the top |
| `compute.ts` | The compute plane: `@kantel/compute` over `@kantel/hosts`, or over the in-memory stub |
| `components.ts`, `durable.ts` | Identity, sign-in, audit and the records, in memory or in Postgres |
| `cluster.ts`, `live-relay.ts` | Several replicas over one database: calls to a host connected to another, and live changes |
| `node-http.ts`, `upgrade-refusal.ts` | HTTP and WebSockets on `node:http`, which Bun and Node both run |
| `static.ts`, `mail.ts`, `fresh-socket.ts` | The console's build, email, and database connections that look the host name up again |

## One call, from the API to the guest

`POST /v1/sandboxes/{sandboxId}/commands`:

1. `node-http.ts` makes it a `Request`, and `gateway.ts` passes it to the compute API.
2. `@kantel/compute` checks the caller, records the command and calls its backend.
3. `@kantel/hosts` sends it on the WebSocket of the sandbox's host
   ([its README](../../packages/hosts/README.md#one-call-from-the-api-to-the-guest)).
4. `kantel-host` has the guest run it ([apps/host](../host/README.md#one-call-from-the-websocket-to-the-guest)).

The protocol's samples are in
[`apps/host/internal/proto/testdata/samples.json`](../host/internal/proto/testdata/samples.json).

## Running and testing it

From the repository root, after `pnpm install`:

```sh
pnpm --filter @kantel/selfhosted gateway   # needs Bun; in memory on port 8080, with the stub's sandboxes
pnpm --filter @kantel/selfhosted test
```

The tests need no services. `test/gateway/durable.stack.test.ts` is skipped unless
`KANTEL_TEST_POSTGRES_URL` names a Postgres; `bun apps/selfhosted/test/bindings.ts` runs it, with the other suites that
need services, against the Compose stack.
