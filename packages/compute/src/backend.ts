/**
 * The seam between the control plane and the machines: what the API asks of wherever sandboxes really run.
 * `createHostBackend` (`packages/hosts/src/backend.ts`) implements it by placing sandboxes on the hosts that dialled in
 * and relaying each call to the host agent. `createStubBackend` (`stub-backend.ts`) implements it in memory, with a real
 * just-bash shell per sandbox, for tests and local runs.
 *
 * The control plane owns every record (sandboxes, snapshots, commands, ports); the backend owns only machines and the
 * bytes of their disks. A snapshot is named to the backend by an opaque `ref` it answered, so the control plane never
 * sees a host's address or a provider's ID. Every method rejects with a `KantelError`: `not_found` for a path or a
 * machine it doesn't have, `not_supported` for what the sandbox's type can't do (SSH on an isolate), `unavailable` when
 * no host can take the work.
 *
 * Its parts, in `backend/`; import them from here:
 * - `backend/sandbox-backend.ts`: `SandboxBackend`, which the rest are the questions and answers of
 * - `backend/hosts.ts`: the hosts, the shapes they give, and the scheduler's placements
 * - `backend/lifecycle.ts`: making, booting and ending a machine, and where it is then
 * - `backend/outcomes.ts`: what became of a create, boot or stop that failed or was never answered
 * - `backend/moves.ts`: a microVM moved to another host
 * - `backend/upgrades.ts`: an isolate made a microVM
 * - `backend/commands.ts`: commands, and what is kept of them
 * - `backend/files.ts`: files read, listed, streamed and written in parts
 * - `backend/guest.ts`: processes, SSH and a usage reading
 * - `backend/snapshots.ts`: snapshots, and where each can start
 * - `backend/egress.ts`: egress and Git signing
 * - `backend/disks.ts`: sticky disks, and hosts fetching from each other's
 * - `backend/mounts.ts`: read-only mounts
 * - `backend/templates.ts`: templates and their builds
 */
export * from "./backend/commands.ts";
export * from "./backend/disks.ts";
export * from "./backend/egress.ts";
export * from "./backend/files.ts";
export * from "./backend/guest.ts";
export * from "./backend/hosts.ts";
export * from "./backend/lifecycle.ts";
export * from "./backend/mounts.ts";
export * from "./backend/moves.ts";
export * from "./backend/outcomes.ts";
export * from "./backend/sandbox-backend.ts";
export * from "./backend/snapshots.ts";
export * from "./backend/templates.ts";
export * from "./backend/upgrades.ts";
export type { BackendUsageReport } from "./usage/usage-series.ts";
