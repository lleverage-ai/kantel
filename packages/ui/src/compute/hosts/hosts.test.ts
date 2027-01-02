import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Host, Pool } from "../compute-model.ts";
import { createComputeFixtures, HOSTS } from "../fixtures.ts";
import { parseLabels } from "./host-add.tsx";
import { limitBytes, limitText } from "./host-dialogs.tsx";
import { joinedHost, looksLikeOrigin } from "./host-join.tsx";
import { MoveHostDialog, oneAtATime, poolGroups, poolNameError, poolSummaryText } from "./host-pools.tsx";
import { diskFigures } from "./host-row.tsx";
import { HostGraphs } from "./host-usage.tsx";
import { HostsList } from "./hosts-list.tsx";

describe("the public URL field", () => {
	it("takes an origin, with or without its trailing slash", () => {
		expect(looksLikeOrigin("https://kantel.example.com")).toBe(true);
		expect(looksLikeOrigin(" http://10.0.0.5:58090/ ")).toBe(true);
	});

	it("refuses a path, a query or something that isn't http(s)", () => {
		expect(looksLikeOrigin("https://kantel.example.com/console")).toBe(false);
		expect(looksLikeOrigin("https://kantel.example.com?x=1")).toBe(false);
		expect(looksLikeOrigin("kantel.example.com")).toBe(false);
		expect(looksLikeOrigin("ftp://kantel.example.com")).toBe(false);
	});
});

describe("a host's disk in the table", () => {
	it("always names its unit, in GB under 1,000 GB and in TB from 1,000 GB", () => {
		expect(diskFigures(22, 200)).toEqual({ used: "22", total: "200 GB" });
		expect(diskFigures(310, 960)).toEqual({ used: "310", total: "960 GB" });
		expect(diskFigures(310, 1_000)).toEqual({ used: "0.3", total: "1 TB" });
		expect(diskFigures(3_570, 3_840)).toEqual({ used: "3.5", total: "3.8 TB" });
		expect(diskFigures(90_112, 98_304)).toEqual({ used: "88", total: "96 TB" });
	});

	it("uses a unitless Disk column heading alongside both GB and TB cells", () => {
		const { hosts: source } = createComputeFixtures();
		if (source === undefined) throw new Error("no hosts source in fixtures");
		const html = renderToStaticMarkup(
			createElement(HostsList, {
				hosts: HOSTS,
				pools: undefined,
				accountHosts: [],
				poolActions: () => ({ onAdd: () => {}, onRename: () => {}, onDelete: () => {}, onMakeDefault: () => {} }),
				usage: true,
				narrow: false,
				row: (host) => ({
					host,
					source,
					now: 0,
					names: new Map(),
					actions: { onDrain: () => {}, onRemove: () => {} },
					opened: false,
					openings: 0,
					poll: false,
				}),
			}),
		);
		const text = html.replace(/<[^>]+>/g, "");
		expect(html).toContain(">Disk<");
		expect(html).not.toContain("Disk (GB)");
		expect(text).toContain("22 of 200 GB");
		expect(text).toContain("0.3 of 1 TB");
	});
});

describe("the host a join command waits for", () => {
	const [host] = HOSTS;
	if (host === undefined) throw new Error("no host in the fixtures");
	const joined = (id: string, joinTokenId?: string): Host => ({
		...host,
		id,
		...(joinTokenId === undefined ? {} : { joinTokenId }),
	});
	const known = new Set(["host_before"]);

	it("is the one that joined with any command made there, not one someone else's joined", () => {
		const theirs = [joined("host_before", "hjt_first"), joined("host_theirs", "hjt_theirs")];
		const tokens = new Set(["hjt_first", "hjt_second"]);
		expect(joinedHost(theirs, known, tokens)).toBeUndefined();
		expect(joinedHost([...theirs, joined("host_ours", "hjt_first")], known, tokens)?.id).toBe("host_ours");
	});

	it("is never one that doesn't say how it joined", () => {
		expect(joinedHost([joined("host_before"), joined("host_new")], known, new Set(["hjt_first"]))).toBeUndefined();
	});
});

describe("a new host's labels", () => {
	it("reads key=value pairs, skipping empty ones", () => {
		expect(parseLabels("site=fsn1, tier=microvm,")).toEqual({ labels: { site: "fsn1", tier: "microvm" } });
	});

	it("says which pair is wrong", () => {
		expect(parseLabels("site=fsn1, tier").error).toBe("Write tier as key=value, such as site=fsn1.");
	});
});

describe("a saved snapshot limit as typed", () => {
	it("reads whole and decimal GB", () => {
		expect(limitBytes("50")).toBe(50 * 1024 ** 3);
		expect(limitBytes(" 1.5 ")).toBe(1.5 * 1024 ** 3);
	});

	it("refuses nothing, zero, a negative number and a unit", () => {
		for (const text of ["", "0", "-5", "50 GB", "abc"]) expect(limitBytes(text)).toBeUndefined();
	});
});

describe("a saved snapshot limit to edit", () => {
	it("shows the limit unrounded, so reading it back gives the same bytes", () => {
		expect(limitText(50 * 1024 ** 3)).toBe("50");
		expect(limitText(1.25 * 1024 ** 3)).toBe("1.25");
		for (const bytes of [1, 1_000, Math.round(0.01 * 1024 ** 3), 1.25 * 1024 ** 3 + 7, 123_456_789_012]) {
			const text = limitText(bytes);
			expect(text).toMatch(/^\d+(\.\d+)?$/);
			expect(limitBytes(text)).toBe(bytes);
		}
	});
});

describe("an opened host's graphs", () => {
	it("give each figure and its peak in its unit", () => {
		const host = { ...(HOSTS[0] as Host), vcpus: 8 };
		const GB = 1024 ** 3;
		const point = (at: number, memGb: number) => ({ at, cpu: 0.5, memUsedBytes: memGb * GB });
		const series = { intervalMs: 5_000, memLimitBytes: 256 * GB, points: [point(5_000, 136), point(10_000, 120)] };
		const html = renderToStaticMarkup(createElement(HostGraphs, { host, live: { status: "ready", series } }));
		const text = html.replace(/<[^>]+>/g, "");
		expect(text).toContain("50% of 8 vCPU, peak 50%");
		expect(text).toContain("120 of 256 GB, peak 136 GB");
	});
});

describe("the sample hosts' public URL", () => {
	it("starts at a default install's loopback, and the join command carries it", async () => {
		const hosts = createComputeFixtures({ hosting: "self-hosted" }).hosts;
		const url = await hosts?.publicUrl?.get();
		expect(url).toMatchObject({ publicUrl: "http://127.0.0.1:58090", setHere: false, loopback: true });
		expect((await hosts?.join({}))?.command).toContain("--url http://127.0.0.1:58090 ");
	});

	it("sets one hosts can reach, then goes back to the deployment's", async () => {
		const hosts = createComputeFixtures({ hosting: "self-hosted" }).hosts;
		const set = await hosts?.publicUrl?.set("https://kantel.example.com/");
		expect(set).toMatchObject({ publicUrl: "https://kantel.example.com", setHere: true, loopback: false });
		expect((await hosts?.join({}))?.command).toContain("--url https://kantel.example.com ");
		const cleared = await hosts?.publicUrl?.set(null);
		expect(cleared).toMatchObject({ publicUrl: "http://127.0.0.1:58090", setHere: false });
	});
});

describe("hosts by pool", () => {
	const pool = (id: string, name: string, isDefault = false): Pool => ({
		id,
		name,
		default: isDefault,
		hosts: 0,
		createdAt: 0,
	});
	const host = (id: string, poolId?: string): Host => {
		const { poolId: _, ...sample } = HOSTS[0] as Host;
		return { ...sample, id, ...(poolId === undefined ? {} : { poolId }) };
	};

	it("lists the default first, then the rest by name, an empty pool too", () => {
		const groups = poolGroups(
			[host("a", "pool_ci"), host("b", "pool_default")],
			[pool("pool_workflows", "workflows"), pool("pool_ci", "ci"), pool("pool_default", "default", true)],
		);
		expect(groups.map((group) => [group.pool.name, group.hosts.map((each) => each.id)])).toEqual([
			["default", ["b"]],
			["ci", ["a"]],
			["workflows", []],
		]);
	});

	it("puts a host in no known pool in the default, as Kantel does", () => {
		const groups = poolGroups(
			[host("a"), host("b", "pool_gone")],
			[pool("pool_ci", "ci"), pool("pool_default", "default", true)],
		);
		expect(groups[0]?.hosts.map((each) => each.id)).toEqual(["a", "b"]);
		expect(groups[1]?.hosts).toEqual([]);
	});

	it("says what a pool's hosts hold, or that it has none", () => {
		expect(poolSummaryText([])).toBe("No hosts");
		expect(poolSummaryText(HOSTS.slice(0, 2))).toBe(
			"2 hosts, 2 connected, 1 taking new sandboxes, 50 of 128 vCPU in use, 133 sandboxes",
		);
	});

	it("takes a pool's name only as the API does", () => {
		expect(poolNameError("ci-runners")).toBeUndefined();
		expect(poolNameError("")).toBeUndefined();
		for (const name of ["CI", "-ci", "ci-", "ci runners", "ci_runners"]) expect(poolNameError(name)).toBeDefined();
	});
});

describe("the sample hosts' pools", () => {
	it("move only a drained host with no sandboxes, with the API's reasons", async () => {
		const { hosts } = createComputeFixtures({ hostOverrides: { hst_mac: { state: "draining" } } });
		if (hosts?.move === undefined || hosts.pools === undefined) throw new Error("No pools in the sample");
		await expect(hosts.move("hst_hetzner_1", "pool_workflows")).rejects.toThrow("Drain the host");
		await expect(hosts.move("hst_hetzner_2", "pool_workflows")).rejects.toThrow("still has sandboxes");
		expect((await hosts.move("hst_mac", "pool_workflows")).poolId).toBe("pool_workflows");
		expect((await hosts.pools.list()).find((each) => each.id === "pool_workflows")?.hosts).toBe(1);
	});

	it("delete only an empty pool that isn't the default", async () => {
		const { hosts } = createComputeFixtures();
		const pools = hosts?.pools;
		if (pools === undefined) throw new Error("No pools in the sample");
		await expect(pools.remove("pool_default")).rejects.toThrow("default pool");
		await expect(pools.remove("pool_ci")).rejects.toThrow("2 hosts");
		await pools.remove("pool_workflows");
		expect((await pools.list()).map((each) => each.name)).toEqual(["default", "ci"]);
	});
});

describe("Move to pool", () => {
	const pools: Pool[] = [
		{ id: "pool_default", name: "default", default: true, hosts: 2, createdAt: 0 },
		{ id: "pool_ci", name: "ci", default: false, hosts: 2, createdAt: 0 },
	];
	const render = (host: Host) =>
		renderToStaticMarkup(
			createElement(MoveHostDialog, {
				host,
				pools,
				onClose: () => {},
				onDrain: async () => {},
				onMove: async () => {},
			}),
		);
	const sample = (id: string): Host => HOSTS.find((each) => each.id === id) as Host;

	it("says the rule, and that an online host isn't drained, with Drain", () => {
		const html = render(sample("hst_hetzner_1"));
		expect(html).toContain("Only a drained host with no sandboxes moves.");
		expect(html).toContain("not drained.");
		expect(html).toContain(">Drain<");
		// Only the pools it isn't in.
		expect(html).toContain('value="pool_default"');
		expect(html).not.toContain('value="pool_ci"');
	});

	it("says a drained host still has sandboxes", () => {
		expect(render(sample("hst_hetzner_2"))).toContain("still has 7 sandboxes");
	});

	it("has nothing in the way for a drained host with none", () => {
		const html = render({ ...sample("hst_mac"), state: "draining" });
		expect(html).not.toContain("not drained");
		expect(html).not.toContain("still has");
	});
});

describe("one change of default at a time", () => {
	/** A task that waits until it's told to settle. */
	const deferred = () => {
		let settle: (fail: boolean) => void = () => {};
		const task = () =>
			new Promise<void>((resolve, reject) => {
				settle = (fail) => (fail ? reject(new Error("refused")) : resolve());
			});
		return { task, settle: (fail = false) => settle(fail) };
	};

	it("doesn't start another while one is under way, and takes the next once it succeeds", async () => {
		const gate = oneAtATime();
		const first = deferred();
		const running = gate.run(first.task);
		expect(gate.busy()).toBe(true);
		let ran = false;
		expect(
			await gate.run(async () => {
				ran = true;
			}),
		).toBe(false);
		expect(ran).toBe(false);
		first.settle();
		expect(await running).toBe(true);
		expect(gate.busy()).toBe(false);
		expect(await gate.run(async () => {})).toBe(true);
	});

	it("takes the next once one fails", async () => {
		const gate = oneAtATime();
		const first = deferred();
		const running = gate.run(first.task);
		first.settle(true);
		await expect(running).rejects.toThrow("refused");
		expect(gate.busy()).toBe(false);
		expect(await gate.run(async () => {})).toBe(true);
	});
});

describe("the sample hosts", () => {
	it("say the same of a disk in the table, the chart and the breakdown", () => {
		const measured = HOSTS.flatMap(({ used, diskGb, disk }) => (disk === undefined ? [] : [{ used, diskGb, disk }]));
		expect(measured.length).toBeGreaterThan(0);
		for (const { used, diskGb, disk } of measured) {
			const { totalBytes, usedBytes, measuredAt: _, ...parts } = disk;
			expect([usedBytes, totalBytes]).toEqual([used.diskGb * 1024 ** 3, diskGb * 1024 ** 3]);
			expect(Object.values(parts).reduce((sum, bytes) => sum + bytes, 0)).toBe(usedBytes);
			expect(parts.other).toBeGreaterThan(0);
		}
	});
});
