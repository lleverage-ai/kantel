// Which host a create goes on, and what it is admitted as and asked of that host, one row each.
import { KantelError, placementReasonOf } from "@kantel/contracts";
import { describe, expect, it } from "vitest";
import type { CreateSandboxInput } from "../src/placing.ts";
import { admissionOf, chosenHost, createParams, shapeIn, takersOf } from "../src/placing-choice.ts";
import { HOST_FEATURES, type HostTemplateBoot } from "../src/protocol.ts";
import type { Candidate } from "../src/scheduler.ts";
import type { HostRecord } from "../src/store.ts";
import { facts } from "./fake-host.ts";

const host = (id: string, features: readonly string[] = [], over: object = {}) =>
	({
		id,
		name: id,
		facts: facts({}, features),
		capacity: { freeMemoryMiB: 30_000, freeDiskGiB: 400, running: 0, stopped: 0, load1: 0 },
		...over,
	}) as unknown as HostRecord;
const candidate = (record: HostRecord, freeMemoryMiB = 30_000): Candidate => ({
	host: { ...record, capacity: { ...record.capacity, freeMemoryMiB } } as HostRecord,
	connected: true,
	reservedMemoryMiB: 0,
	reservedDiskGiB: 0,
	owners: new Set(),
});
const template = { templateId: "tpl_1", snapshot: "tsn_1" } as unknown as HostTemplateBoot;
const { snapshot: _snapshot, ...freshly } = template;

/** What `call` answers, or the code, reason and words it is refused with. */
function outcome<T>(call: () => T) {
	try {
		return call();
	} catch (error) {
		if (!(error instanceof KantelError)) throw error;
		return [error.code, placementReasonOf(error), error.message] as const;
	}
}
const invalid = (words: string) => ["invalid", undefined, expect.stringContaining(words)];

describe("a shape", () => {
	it.each([
		[{ vcpus: 2, memoryMiB: 512 }, "microvm", { vcpus: 2, memoryMiB: 512 }],
		[{ vcpus: 2, memoryMiB: 512, diskGiB: 5 }, "microvm", { vcpus: 2, memoryMiB: 512, diskGiB: 5 }],
		[{ vcpus: 0, memoryMiB: 128 }, "isolate", { vcpus: 0, memoryMiB: 128 }],
		[{ vcpus: 1.5, memoryMiB: 512 }, "microvm", invalid("whole vCPUs")],
		[{ vcpus: 1, memoryMiB: 127 }, "microvm", invalid("at least 128 MiB")],
		[{ vcpus: 0, memoryMiB: 512 }, "microvm", invalid("at least 1 vCPU")],
		[{ vcpus: 1, memoryMiB: 512 }, "isolate", invalid("no vCPUs")],
		[{ vcpus: 0, memoryMiB: 512, diskGiB: 5 }, "isolate", invalid("no disk of its own")],
		[{ vcpus: 1, memoryMiB: 512, diskGiB: 0.5 }, "microvm", invalid("whole GiB")],
	] as const)("%j of a %s is as asked, or refused", (shape, tier, is) => {
		expect(outcome(() => shapeIn(shape, tier))).toEqual(is);
	});
});

describe("the hosts that can take a create", () => {
	const all = [
		host("plain"),
		host("templates", [HOST_FEATURES.templates]),
		host("disks", [HOST_FEATURES.stickyDisks]),
		host("signs", [HOST_FEATURES.gitSigning]),
		host("enforces", [HOST_FEATURES.egressPolicy]),
		host("theirs", [], { accountId: "acc_2" }),
	];
	const stickyDisks = [{ diskId: "dsk_1" }] as unknown as CreateSandboxInput["stickyDisks"];

	it.each([
		["any but another account's own", {}, ["plain", "templates", "disks", "signs", "enforces"]],
		["that account's own too", { owner: "acc_2" }, ["plain", "templates", "disks", "signs", "enforces", "theirs"]],
		["those named", { hostIds: ["disks", "theirs"] }, ["disks"]],
		["of a template, those that run them", { template: freshly }, ["templates"]],
		["with a sticky disk, those that attach them", { stickyDisks }, ["disks"]],
		["of a microVM that signs, those that sign", { gitSigning: {} }, ["signs"]],
		["of an isolate that would sign, any", { tier: "isolate", gitSigning: {}, hostIds: ["plain"] }, ["plain"]],
		[
			"with a protected variable, those that enforce it",
			{ egress: { protected: { version: 1, intercept: [] } } },
			["enforces"],
		],
		[
			"of a template, none of those named running them",
			{ template: freshly, hostIds: ["plain"] },
			["not_supported", "no_host_for_template", expect.any(String)],
		],
		[
			"with a sticky disk, none of those named attaching them",
			{ stickyDisks, hostIds: ["plain"] },
			["not_supported", "no_host_for_type", expect.any(String)],
		],
		["none there, whatever it needs", { stickyDisks, hostIds: [] }, []],
		["with a sticky disk, an isolate", { tier: "isolate", stickyDisks }, invalid("Sticky disks are a microVM's")],
		["of a template, an isolate", { tier: "isolate", template: freshly }, invalid("is a microVM")],
		["from a snapshot, on no host named", { from: "snap_1" }, invalid("goes on a host that holds it")],
		["of a template snapshot, on no host named", { template, hostIds: [] }, invalid("template snapshot goes on")],
		["of no tier there is", { tier: "vm" }, invalid("tier is microvm or isolate")],
	] as const)("are %s", (_name, over, hosts) => {
		const input = { tier: "microvm", ...over } as CreateSandboxInput;
		expect(outcome(() => takersOf(input, all).hosts.map(({ id }) => id))).toEqual(hosts);
	});

	it("are those with a template's snapshot, and those that may boot it fresh instead", () => {
		const hosts = ["held", "other", "unnamed"].map((id) => host(id, [HOST_FEATURES.templates]));
		const input = { tier: "microvm", template, hostIds: ["held"], freshHosts: ["held", "other"] } as const;
		const takers = takersOf(input, hosts);
		expect(takers.hosts.map(({ id }) => id)).toEqual(["held", "other"]);
		expect([...takers.fresh]).toEqual(["other"]);
	});
});

describe("the host chosen", () => {
	const [held, other] = [host("held"), host("other")];
	const takers = { tier: "microvm", shape: undefined, fresh: new Set(["other"]) } as const;
	const templateSnapshots = { held: "tsn_held", other: "tsn_other" };
	const refused = (reason: string) => ["exhausted", reason, expect.any(String)];

	it.each([
		["has the template's snapshot", { template }, [candidate(held), candidate(other)], ["held", template]],
		[
			"restores its own snapshot of it",
			{ template, templateSnapshots },
			[candidate(held), candidate(other)],
			["held", { ...template, snapshot: "tsn_held" }],
		],
		[
			"boots it fresh, where those with it are much fuller",
			{ template, templateSnapshots },
			[candidate(held, 4_000), candidate(other)],
			["other", freshly],
		],
		[
			"isn't one without it where those with it have no room",
			{ template },
			[candidate(held, 100), candidate(other)],
			refused("insufficient_capacity"),
		],
		["isn't up, of those with it", { template }, [candidate(other)], refused("host_unavailable")],
		["isn't up, of those with its snapshot", { from: "snap_1" }, [], refused("host_unavailable")],
		["isn't there at all", {}, [], refused("no_host")],
	] as const)("%s", (_name, input, candidates, chosen) => {
		const choose = () => {
			const made = chosenHost(input, takers, candidates);
			return [made.chosen.host.id, made.template];
		};
		expect(outcome(choose)).toEqual(chosen);
	});
});

describe("a create", () => {
	const size = { name: "default", vcpus: 2, memoryMiB: 2048, diskGiB: 20 };
	const on = { host: host("held"), size, custom: false, fullness: 0 };
	const named = { sandboxId: "sbx_1", admission: "adm_1", owed: undefined };
	const base = { sandboxId: "sbx_1", admission: "adm_1", hostId: "held", tier: "microvm", size: "default" };

	it.each([
		["restoring its template", template, { templateSnapshotId: "tsn_1", templateImage: "img_1" }],
		["booting it fresh instead", freshly, { templateBootedFresh: true }],
	] as const)("is admitted as what its host makes, %s", (_name, boots, says) => {
		const input = { tier: "microvm", attempt: 2, template, templateSnapshotImages: { held: "img_1" } } as const;
		const { name: _size, ...resources } = size;
		expect(admissionOf(input, { chosen: on, template: boots as HostTemplateBoot }, named, 5)).toEqual({
			...base,
			...resources,
			state: "starting",
			createdAt: 5,
			updatedAt: 5,
			attempt: 2,
			...says,
		});
	});

	const signing = { gitSigning: {}, signingVersion: 3 } as unknown as Partial<CreateSandboxInput>;
	const sent = { sandboxId: "sbx_1", admission: "adm_1" };
	const shape = { vcpus: 0, memoryMiB: 256 };
	it.each([
		["a named size by its name", "microvm", on, {}, { size: "default" }],
		[
			"a custom shape by its numbers",
			"microvm",
			{ ...on, custom: true },
			{},
			{ size: "", vcpus: 2, memoryMiB: 2048, diskGiB: 20 },
		],
		["a microVM's Git signing", "microvm", on, signing, { size: "default", ...signing }],
		["no isolate's", "isolate", on, signing, { size: "" }],
		[
			"an isolate's memory, to a host that records it",
			"isolate",
			{ ...on, host: host("held", [HOST_FEATURES.customShapes]) },
			{ shape },
			{ size: "", memoryMiB: 256 },
		],
		["no isolate's memory to one that doesn't", "isolate", on, { shape }, { size: "" }],
	] as const)("sends its host %s", (_name, tier, chosen, over, says) => {
		const input = { tier, ...over } as CreateSandboxInput;
		const made = { tier, shape: input.shape, chosen, template: undefined };
		expect(createParams(input, sent, made)).toEqual({ ...sent, tier, ...says });
	});
});
