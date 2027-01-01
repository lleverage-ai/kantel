# kantel-host

The agent on a machine that runs sandboxes, and what runs inside them (Go, and Rust for the isolate runtime). It dials
out to a Kantel gateway and runs the microVMs and isolates it is sent, so the machine needs no open port. The gateway's
side is [packages/hosts](../../packages/hosts/README.md). To add a machine, see
[Hosts](../../docs/site/src/content/docs/hosts.md).

## The parts

| Path | What |
| --- | --- |
| `cmd/kantel-host` | The command: `install`, `doctor`, `run` (the daemon) and the rest, listed at the top of `main.go` |
| `cmd/kantel-guest` | The agent inside every microVM |
| `internal/agent` | The daemon: the connection to Kantel, each call's handler, and the two kinds of sandbox behind one `Tier` |
| `internal/microvm`, `internal/fc` | MicroVMs, and Firecracker's API |
| `internal/isolate` | Isolates, run by `kantel-isolate` |
| `internal/guest`, `internal/vsock` | What the host and the guest agent say to each other, and the vsock it goes over |
| `internal/egress`, `internal/network` | The egress proxy, the only way out of a sandbox, and the network that leaves no other |
| `internal/mesh`, `internal/disksync` | The pool's WireGuard mesh, and disks fetched from its other hosts |
| `internal/proto` | The protocol with the gateway, in Go |
| `guest` | The microVM's image and kernel ([README](guest/README.md)) |
| `isolate-runtime` | `kantel-isolate`, in Rust ([README](isolate-runtime/README.md)) |
| `install.sh` | The installer kantel.dev serves as `host.sh` |

## One call, from the WebSocket to the guest

A command in a sandbox arrives as `sandbox.exec`:

1. `internal/agent/conn.go` reads the frame and hands it to `Host.Call` (`calls.go`), which picks the handler.
2. `execCommand` (`commands.go`) finds which tier has the sandbox and calls its `Exec`.
3. For a microVM, `internal/microvm/commands.go` sends `POST /exec` to the guest agent over vsock, and `kantel-guest`
   (`internal/guest/server.go`) runs it. For an isolate, `internal/isolate/exec.go` has the account's `kantel-isolate`
   run it.
4. The result goes back on the same WebSocket, with the call's ID.

## The protocol's samples

[`internal/proto/testdata/samples.json`](internal/proto/testdata/samples.json) has a sample of every frame and of every
call's params and answer. The Go here and the TypeScript in `packages/hosts/src/protocol.ts` are both tested against
it, so a change starts with its sample.

## Tests

```sh
cd apps/host
go vet ./...
go test ./...
```

They start no VM. Tests that do are behind the `vmtest` build tag and need root, `/dev/kvm`, Firecracker and the guest
images. Run them through the scripts in `test/`, which put them in containers of their own: `test/isolation.sh`, say.
Other scripts there try a feature on a whole stack with real hosts, which `test/local-stack.sh` starts.

`guest/isolate-runtime.sh test` checks and tests the isolate runtime, in a Docker container.
