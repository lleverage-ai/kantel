/**
 * The protocol between Kantel and `kantel-host`, the agent on a machine that runs sandboxes. The Go side is
 * apps/host/internal/proto/proto.go. Both are tested against testdata/samples.json there: a change starts with its sample.
 *
 * A host registers once (`POST /v1/hosts/register` with a one-time join token, `kth_…`) and gets a host credential
 * (`khc_…`), stored hashed. It then keeps one WebSocket open to `GET /v1/hosts/connect` with
 * `Authorization: Bearer khc_…`, dialling out, so a host needs no inbound port.
 *
 * Text frames are JSON `HostMessage`s. Binary frames carry port streams: 4 bytes of stream ID (big-endian), then the
 * payload; an empty payload closes that direction.
 *
 * Calls go both ways. Kantel calls the host (`HostMethods`); the host calls Kantel for what its sandboxes need
 * (`secrets.fetch`, `env.fetch`, `signing.fetch`, `bucket.fetch`, `disk.locate`), with IDs starting `h` so they never
 * clash with Kantel's, and Kantel answers for that host alone. Every addition since version 1 is optional, so the
 * version stays 1.
 *
 * Its parts, in `protocol/`; import them from here:
 * - `link.ts`: the connection: its messages, `hello` and `welcome`, errors, events and stream frames
 * - `methods.ts`: every call, each way (`HostMethods`)
 * - `features.ts`: what a host can do beyond version 1 (`HOST_FEATURES`)
 * - `hosts.ts`: a host's machine, runtimes and images
 * - `capacity.ts`: what a host has free, holds and is fetching, with its memory and disk
 * - `mesh.ts`: a pool's WireGuard mesh
 * - `lifecycle.ts`: a sandbox as its host sees it, and what its boots carry
 * - `guest.ts`: what a guest agent says of its image and processes
 * - `commands.ts`: commands, and their output
 * - `files.ts`: files streamed and written in parts
 * - `snapshots.ts`: snapshots, and the bytes they share
 * - `egress.ts`: a sandbox's way out, protected values and Git signing
 * - `moves.ts`: a microVM moved to another host
 * - `disks.ts`: sticky disks, and the disk store's objects
 * - `mounts.ts`: read-only mounts
 * - `templates.ts`: templates and their builds
 * - `usage.ts`: usage ticks
 */
export * from "./protocol/capacity.ts";
export * from "./protocol/commands.ts";
export * from "./protocol/disks.ts";
export * from "./protocol/egress.ts";
export * from "./protocol/features.ts";
export * from "./protocol/files.ts";
export * from "./protocol/guest.ts";
export * from "./protocol/hosts.ts";
export * from "./protocol/lifecycle.ts";
export * from "./protocol/link.ts";
export * from "./protocol/mesh.ts";
export * from "./protocol/methods.ts";
export * from "./protocol/mounts.ts";
export * from "./protocol/moves.ts";
export * from "./protocol/snapshots.ts";
export * from "./protocol/templates.ts";
export * from "./protocol/usage.ts";
