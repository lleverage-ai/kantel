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

## Where things are

`internal/agent` takes a call for either kind of sandbox and does what both need; `internal/microvm` does it to a VM. Each
file's header says more.

| Subject | `internal/agent` | `internal/microvm` |
| --- | --- | --- |
| The daemon, the connection and its calls | `host.go`, `conn.go`, `calls.go`, `operations.go`, `streams.go`, `tier.go`, `local.go` | `microvm.go` |
| What the host is set up as, and says it can do | `config.go`, `facts.go` | `config.go` |
| Making and forking a sandbox | `lifecycle.go`, `admission.go`, `making.go` | `create.go`, `origin.go`, `fork.go`, `captures.go` |
| Starting, resuming, recovering | `lifecycle.go` | `resume.go`, `machine.go`, `identity.go`, `timings.go` |
| Stopping, pausing, deleting | `lifecycle.go` | `stop.go`, `delete.go`, `spool.go` |
| A sandbox that exits or stops answering, and the host's own restart | none | `exits.go`, `health.go`, `recovery.go` |
| A sandbox's record and disk | none | `sandbox.go`, `disk.go` |
| Moving to another host | `peersync.go`, `mesh.go` | `sandboxmove.go`, `sandboxmemory.go` |
| Upgrading an isolate | `upgrade.go` | none: made as any sandbox is |
| Room, sizes and memory | `capacity.go`, `memory.go`, `spoolmount.go` | `admission.go`, `sizes.go`, `memory.go` |
| What is used, for graphs and cost | `usage.go`, `diskusage.go`, `processes.go` | `usage.go`, `diskusage.go` |
| Commands | `commands.go` | `commands.go` |
| Files | `files.go`, `fileparts.go`, `filestream.go` | `files.go` |
| Changes inside a running guest, and what its agent can do | `inguest.go`, `env.go` | `guest.go`, `guestwait.go`, `guestreport.go` |
| Egress, its certificates and protected variables | `egress.go`, `protect.go` | `egress.go`, `trust.go` |
| Git signing | `signing.go`, `signingjournal.go` | `signing.go` |
| Snapshots | `snapshots.go` | `snapshots.go`, `livesnapshot.go`, `snapshotroom.go`, `snapshotsize.go`, `snapfs.go`, `writewatch.go` |
| Which CPU and runtime a snapshot's memory restores on | `templates.go` | `fingerprint.go` |
| Templates, and the snapshots new sandboxes start from | `templates.go` | `templates.go`, `builder.go`, `rootfs.go`, `snapshotboot.go`, `shared.go`, `sizetemplates.go` |
| Host images, and the one a sandbox is on | `images.go`, `imagesource.go` | `base.go` |
| Sticky disks | `sticky.go` | `sticky.go`, `stickymap.go` |
| Bundle and bucket mounts | `bundles.go`, `mounts.go` | `bundles.go`, `mounts.go` |
| Disks, snapshots and templates fetched from the pool's other hosts | `peersync.go`, `holdings.go` | `stickysync.go`, `snapshotsync.go`, `templatesync.go`, `rootfssync.go` |
| Running each VM's Firecracker confined | `confinement.go` | `machine.go` |

## One call, from the WebSocket to the guest

A command in a sandbox arrives as `sandbox.exec`:

1. `internal/agent/conn.go` reads the frame and hands it to `Host.Call` (`calls.go`), which picks the handler.
2. `execCommand` (`commands.go`) finds which tier has the sandbox and calls its `Exec`.
3. For a microVM, `internal/microvm/commands.go` sends `POST /exec` to the guest agent over vsock, and `kantel-guest`
   (`internal/guest/exec.go`) runs it. For an isolate, `internal/isolate/exec.go` has the account's `kantel-isolate`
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
