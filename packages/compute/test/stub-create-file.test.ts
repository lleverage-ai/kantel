// The stand-in backend makes a file where there is none in one step, whatever else writes, reads or runs there meanwhile.
import { expect, it } from "vitest";
import { createStubBackend, STUB_HOST_ID } from "../src/stub-backend.ts";

const bytes = (text: string) => new TextEncoder().encode(text);

it("puts the whole file there or refuses, however another's write of it falls", async () => {
	const stub = createStubBackend();
	await stub.create({
		sandboxId: "sbx_1",
		accountId: "acc_1",
		type: "microvm",
		size: "standard",
		env: {},
		eligibleHosts: [STUB_HOST_ID],
	} as never);
	const seen = new Set<string>();
	for (let turns = 0; turns < 24; turns++) {
		const path = `/home/user/new/${turns}`;
		const ours = stub.writeFile("sbx_1", path, bytes("ours"), 0o600, { ifAbsent: true }).then(
			() => "made",
			(error: { details?: object }) => JSON.stringify(error.details),
		);
		for (let turn = 0; turn < turns; turn++) {
			await Promise.resolve();
			const read = await stub.readFile("sbx_1", path).catch(() => undefined);
			// Never there before its content is.
			if (read !== undefined) expect(new TextDecoder().decode(read.bytes)).toBe("ours");
		}
		await stub.writeFile("sbx_1", path, bytes("theirs"));
		seen.add(await ours);
		// Theirs replaces whatever is there, so it is last whichever of the two was first.
		expect(new TextDecoder().decode((await stub.readFile("sbx_1", path)).bytes)).toBe("theirs");
	}
	expect(seen).toContain("made");
});

it("gives it the permissions asked for, and follows a folder that is a link to where it is put", async () => {
	const stub = createStubBackend();
	await stub.create({
		sandboxId: "sbx_1",
		accountId: "acc_1",
		type: "microvm",
		size: "standard",
		env: {},
		eligibleHosts: [STUB_HOST_ID],
	} as never);
	const run = async (command: string) => (await stub.exec("sbx_1", { command, cwd: "/home/user" } as never)).stdout;
	await run("mkdir real; ln -s /home/user/real linked");
	const made = await stub.writeFile("sbx_1", "/home/user/linked/run.sh", bytes("x"), 0o755, { ifAbsent: true });
	expect(made).toMatchObject({ name: "run.sh", path: "/home/user/linked/run.sh", size: 1 });
	expect((await run("stat -c %a real/run.sh")).trim()).toBe("755");
	await expect(
		stub.writeFile("sbx_1", "/home/user/real/run.sh", bytes("y"), undefined, { ifAbsent: true }),
	).rejects.toMatchObject({ code: "conflict", details: { reason: "file_exists" } });
	// One to the root is no different: a file there, or a link that leads nowhere, stays.
	await run("ln -s / root; echo theirs > /a; ln -s /nowhere /b");
	for (const name of ["a", "b"]) {
		await expect(
			stub.writeFile("sbx_1", `/home/user/root/${name}`, bytes("y"), undefined, { ifAbsent: true }),
		).rejects.toMatchObject({ code: "conflict", details: { reason: "file_exists" } });
	}
	await stub.writeFile("sbx_1", "/home/user/root/c", bytes("ours"), 0o600, { ifAbsent: true });
	expect(await run("cat /a /c; readlink /b; stat -c %a /c")).toBe("theirs\nours/nowhere\n600\n");
});
