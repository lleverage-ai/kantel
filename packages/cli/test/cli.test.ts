// The kantel command line, through `run`, with a fake Kantel behind an injected fetch and a temporary config directory.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Caller, Command, Host, Sandbox, SandboxPage } from "@kantel/api/sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	AGENTS_END,
	AGENTS_START,
	claudeSetup,
	codexSetup,
	codexToml,
	mcpServersJson,
	upsertAgentsBlock,
} from "../src/agents.ts";
import { parseArgs } from "../src/args.ts";
import { commandLine, type Input, run } from "../src/commands.ts";
import { DEFAULT_URL, normaliseUrl, resolveConfig } from "../src/config.ts";

interface Call {
	readonly method: string;
	readonly url: string;
	readonly path: string;
	readonly query: URLSearchParams;
	readonly body: unknown;
	/** A raw body's bytes (a part of a file). */
	readonly raw?: Uint8Array;
	readonly authorization: string | null;
}

type Route = (call: Call) => unknown;

const json = (value: unknown, status = 200): Response =>
	new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

const kantelError = (status: number, code: string, message: string): Response =>
	json({ error: { code, message } }, status);

/** A fake Kantel: routes by `METHOD /v1/path`, answering what the route returns (a Response as it is, else JSON). */
function fakeKantel(routes: { readonly [route: string]: Route }) {
	const calls: Call[] = [];
	/** Each call's `Idempotency-Key`, or null. */
	const keys: (string | null)[] = [];
	const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
		const method = init?.method ?? "GET";
		const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
		const authorization = new Headers(init?.headers).get("authorization");
		const raw = init?.body instanceof Uint8Array ? init.body : undefined;
		const call: Call = {
			method,
			url: url.href,
			path: url.pathname,
			query: url.searchParams,
			body,
			...(raw === undefined ? {} : { raw }),
			authorization,
		};
		calls.push(call);
		keys.push(new Headers(init?.headers).get("idempotency-key"));
		const route = routes[`${method} ${url.pathname}`];
		if (route === undefined) return kantelError(404, "not_found", `No route ${method} ${url.pathname}`);
		const answer = await route(call);
		if (answer instanceof Response) return answer;
		return answer === undefined ? new Response(null, { status: 204 }) : json(answer);
	};
	return { fetch, calls, keys };
}

function capture(isTTY = false) {
	const chunks: string[] = [];
	const raw: Uint8Array[] = [];
	const decoder = new TextDecoder();
	return {
		isTTY,
		write(chunk: string | Uint8Array) {
			chunks.push(typeof chunk === "string" ? chunk : decoder.decode(chunk));
			raw.push(typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk);
			return true;
		},
		text: () => chunks.join(""),
		/** What was written, as bytes. */
		bytes: () => Uint8Array.from(raw.flatMap((chunk) => [...chunk])),
	};
}

function input(text?: string, isTTY = false): Input {
	return {
		isTTY,
		async *[Symbol.asyncIterator]() {
			if (text !== undefined) yield text;
		},
	};
}

const ENV = { KANTEL_URL: "https://kantel.test", KANTEL_API_KEY: "ksk_test" };

const SANDBOX: Sandbox = {
	id: "sbx_test1",
	accountId: "acc_1",
	name: "brave-otter",
	subdomain: "brave-otter",
	type: "isolate",
	state: "running",
	visibility: "private",
	grants: [],
	capabilities: {
		exec: true,
		files: true,
		javascript: false,
		python: false,
		ssh: false,
		desktop: false,
		browser: false,
		ports: true,
		docker: false,
		kvm: false,
		pause: false,
	},
	labels: {},
	autoStopMinutes: 60,
	createdBy: { kind: "api_key", id: "key_1" },
	createdAt: Date.now(),
	cost: { currency: "USD", total: 0, ratePerHour: 0 },
	usage: { runningSeconds: 0, cpuSeconds: 0, recentCpu: [], recentMemory: [] },
};

const CALLER: Caller = {
	apiKey: { id: "key_1", name: "laptop", scopes: ["sandboxes:read", "exec"] },
	accountId: "acc_1",
	accounts: [],
	superAdmin: false,
	mode: "selfhosted",
};

const command = (overrides: Partial<Command>): Command => ({
	id: "cmd_1",
	sandboxId: "sbx_test1",
	command: "true",
	state: "exited",
	exitCode: 0,
	stdout: "",
	stderr: "",
	truncated: false,
	startedAt: Date.now(),
	...overrides,
});

let configDir = "";

beforeEach(async () => {
	configDir = await mkdtemp(join(tmpdir(), "kantel-cli-"));
});

afterEach(async () => {
	await rm(configDir, { recursive: true, force: true });
});

interface KantelOptions {
	readonly routes?: { readonly [route: string]: Route };
	readonly env?: { readonly [name: string]: string };
	readonly stdin?: Input;
	/** stdout is a terminal, as when a person runs it. */
	readonly tty?: boolean;
	readonly cwd?: string;
	/** This CLI by its full paths, for `agents` when `kantel` isn't on the PATH. */
	readonly self?: readonly string[];
	/** Kantel's config directory; default the temporary one. */
	readonly configDir?: string;
}

/** A run of ssh, which the tests don't start: its arguments and the environment added. */
interface SshRun {
	readonly args: readonly string[];
	readonly env?: Readonly<Record<string, string>>;
}

/** The `self` every run gets unless it says otherwise: Node and the installed CLI's link. */
const SELF = ["/usr/local/bin/node", "/home/me/.local/bin/kantel"];

async function kantel(argv: readonly string[], options: KantelOptions = {}) {
	const api = fakeKantel(options.routes ?? {});
	const stdout = capture(options.tty);
	const stderr = capture();
	const opened: string[] = [];
	const slept: number[] = [];
	const ssh: SshRun[] = [];
	const code = await run(argv, {
		fetch: api.fetch,
		env: options.env ?? ENV,
		stdout,
		stderr,
		stdin: options.stdin ?? input(undefined, true),
		configDir: options.configDir ?? configDir,
		cwd: options.cwd ?? configDir,
		home: join(configDir, "home"),
		self: options.self ?? SELF,
		openUrl: (url) => opened.push(url),
		sleep: async (ms) => {
			slept.push(ms);
		},
		runSsh: async (args, env) => {
			ssh.push({ args, ...(env === undefined ? {} : { env }) });
			return 0;
		},
	});
	return {
		code,
		stdout: stdout.text(),
		stdoutBytes: stdout.bytes(),
		stderr: stderr.text(),
		calls: api.calls,
		keys: api.keys,
		opened,
		slept,
		ssh,
	};
}

describe("parsing", () => {
	const specs = {
		name: { type: "string", description: "" },
		label: { type: "string", multiple: true, description: "" },
		all: { type: "boolean", description: "" },
		wait: { type: "boolean", description: "" },
		help: { type: "boolean", short: "h", description: "" },
	} as const;

	it("reads --flag value, --flag=value, repeats, booleans and what follows --", () => {
		const parsed = parseArgs(
			["a", "--name", "x", "--label=k=v", "--label", "j=w", "--all", "--no-wait", "-h", "b", "--", "ls", "--all"],
			specs,
		);
		expect(parsed.flags).toEqual({ name: "x", label: ["k=v", "j=w"], all: true, wait: false, help: true });
		expect(parsed.positionals).toEqual(["a", "b"]);
		expect(parsed.rest).toEqual(["ls", "--all"]);
	});

	it("leaves rest undefined with no --, and takes --flag=false", () => {
		const parsed = parseArgs(["--all=false", "x"], specs);
		expect(parsed.flags).toEqual({ all: false });
		expect(parsed.rest).toBeUndefined();
	});

	it("refuses an unknown flag and a flag with no value", () => {
		expect(() => parseArgs(["--nope"], specs)).toThrow(/unknown flag --nope/);
		expect(() => parseArgs(["--name"], specs)).toThrow(/--name needs a value/);
		expect(() => parseArgs(["--name", "--all"], specs)).toThrow(/--name needs a value/);
		expect(() => parseArgs(["-x"], specs)).toThrow(/unknown flag -x/);
	});

	it("refuses a mistyped flag before it calls Kantel", async () => {
		const info = await kantel(["info", "sbx_test1", "-json"]);
		expect(info.code).toBe(2);
		expect(info.stderr).toContain("unknown flag -json");
		expect(info.calls).toEqual([]);
	});

	it("quotes several words after -- for the shell, and keeps one as a command line", () => {
		expect(commandLine(["sh", "-c", "echo hi; exit 3"])).toBe("sh -c 'echo hi; exit 3'");
		expect(commandLine(["echo", "it's"])).toBe("echo 'it'\\''s'");
		expect(commandLine(["make && make test"])).toBe("make && make test");
	});

	it("finds a command after global flags, and its aliases", async () => {
		const routes = { "GET /v1/sandboxes": (): SandboxPage => ({ items: [SANDBOX] }) };
		const listed = await kantel(["--url", "https://kantel.test", "sb", "ls", "--all"], { routes });
		expect(listed.code).toBe(0);
		expect(listed.calls[0]?.query.get("all")).toBe("true");
		expect(listed.stdout).toContain("brave-otter");
	});

	it("generates help from the command table", async () => {
		const help = await kantel(["help"]);
		expect(help.code).toBe(0);
		expect(help.stdout).toMatch(/^ {2}new {2,}Create a sandbox/m);
		expect(help.stdout).toContain("exec <id> [command…] -- <command…>");
		expect(help.stdout).not.toContain("port expose");
		const create = await kantel(["sandbox", "create", "--help"]);
		expect(create.stdout).toContain("Usage: kantel new");
		expect(create.stdout).toContain("--no-wait");
		expect(create.stdout).toContain("--label <k=v>…");
		const group = await kantel(["sandbox"]);
		expect(group.stdout).toContain("delete <id>");
	});

	it("exits 2 on an unknown command or a missing argument, without calling Kantel", async () => {
		const unknown = await kantel(["frobnicate"]);
		expect(unknown.code).toBe(2);
		expect(unknown.stderr).toContain('there is no command "frobnicate"');
		const missing = await kantel(["sandbox", "get"]);
		expect(missing.code).toBe(2);
		expect(missing.stderr).toContain("needs <id>");
		expect(missing.stderr).toContain("Usage: kantel info <id>");
		expect(missing.calls).toEqual([]);
	});

	it("takes boat-style verbs, and the first CLI's sandbox … spellings", async () => {
		const stopped = { ...SANDBOX, state: "stopped" };
		const routes = {
			"GET /v1/sandboxes/sbx_test1": () => SANDBOX,
			"POST /v1/sandboxes/sbx_test1/stop": () => stopped,
			"POST /v1/sandboxes/sbx_test1/resume": () => SANDBOX,
		};
		for (const argv of [
			["info", "sbx_test1"],
			["get", "sbx_test1"],
			["sandbox", "get", "sbx_test1"],
			["sb", "info", "sbx_test1"],
		]) {
			const result = await kantel(argv, { routes });
			expect(result.code, argv.join(" ")).toBe(0);
			expect(result.calls.map((call) => `${call.method} ${call.path}`)).toEqual(["GET /v1/sandboxes/sbx_test1"]);
		}
		expect((await kantel(["stop", "sbx_test1"], { routes })).stdout).toBe("sbx_test1 stopped\n");
		expect((await kantel(["sandbox", "resume", "sbx_test1"], { routes })).stdout).toBe("sbx_test1 running\n");
	});

	it("sends operators' commands to kantel-admin", async () => {
		const moved = await kantel(["host", "join-token"]);
		expect(moved.code).toBe(2);
		expect(moved.stderr).toContain("kantel-admin host add");
		expect(moved.calls).toEqual([]);
	});

	it("keeps put working as files put, saying on stderr what to use now", async () => {
		await writeFile(join(configDir, "notes.txt"), "hello\n");
		const routes = {
			"PUT /v1/sandboxes/sbx_test1/files": () => ({ path: "/home/user/notes.txt", kind: "file", size: 6 }),
		};
		const put = await kantel(["put", "sbx_test1", "notes.txt", "/home/user/notes.txt"], { routes });
		expect(put.code).toBe(0);
		expect(put.calls.map((call) => `${call.method} ${call.path}`)).toEqual(["PUT /v1/sandboxes/sbx_test1/files"]);
		expect(put.calls[0]?.body).toMatchObject({ path: "/home/user/notes.txt", content: "hello\n" });
		expect(put.stdout).toContain("Wrote /home/user/notes.txt");
		expect(put.stderr).toBe(
			'kantel: "kantel put" is going: use kantel files put <id> <local> <remote> (a file of up to 1 MiB), or kantel scp <local> <id>:<remote> for bigger files and directories\n',
		);
		// Not in the help, and the help for it is files put's.
		expect((await kantel(["help"])).stdout).not.toMatch(/^ {2}put /m);
		expect((await kantel(["help", "put"])).stdout).toContain("Usage: kantel files put <id> <local> <remote>");
		const missing = await kantel(["put", "sbx_test1"]);
		expect(missing.code).toBe(2);
		expect(missing.stderr).toContain("Usage: kantel files put");
	});

	it("prints the version", async () => {
		const version = await kantel(["--version"]);
		expect(version.code).toBe(0);
		expect(version.stdout).toMatch(/^\d+\.\d+\.\d+/);
	});
});

describe("retries", () => {
	it("sends a call that takes an Idempotency-Key again with the same key when Kantel can't be reached", async () => {
		let attempts = 0;
		const result = await kantel(["exec", "sbx_test1", "--", "make"], {
			routes: {
				"POST /v1/sandboxes/sbx_test1/commands": () => {
					attempts++;
					if (attempts === 1) throw new TypeError("fetch failed");
					if (attempts === 2) return new Response("Bad gateway", { status: 502 });
					return command({ exitCode: 0, stdout: "built\n" });
				},
			},
		});
		expect(result.code).toBe(0);
		expect(result.stdout).toBe("built\n");
		// The start, sent three times under one key (then its output, asked for once a stream, has none of this fake's).
		const starts = result.calls.flatMap((call, i) => (call.method === "POST" ? [result.keys[i]] : []));
		expect(starts).toHaveLength(3);
		expect(starts[0]).toMatch(/^[0-9a-f-]{36}$/);
		expect(new Set(starts)).toEqual(new Set([starts[0]]));
		expect(result.slept).toEqual([500, 1_000]);
	});

	it("gives each invocation its own key, and gives up after the last retry", async () => {
		const routes = { "POST /v1/sandboxes/sbx_test1/commands": () => command({}) };
		const first = await kantel(["exec", "sbx_test1", "--", "true"], { routes });
		const second = await kantel(["exec", "sbx_test1", "--", "true"], { routes });
		expect(first.keys[0]).not.toBe(second.keys[0]);

		const down = await kantel(["exec", "sbx_test1", "--", "true"], {
			routes: { "POST /v1/sandboxes/sbx_test1/commands": () => new Response("Unavailable", { status: 503 }) },
		});
		expect(down.code).not.toBe(0);
		// Five tries, each wait twice the last, then the error.
		expect(down.calls).toHaveLength(5);
		expect(down.slept).toEqual([500, 1_000, 2_000, 4_000]);
	});

	it("reads again with a doubling backoff while Kantel can't be reached, then gives up with why", async () => {
		// A blip on a poll: the same read, sent again as it is, gets the answer.
		let looks = 0;
		const blip = await kantel(["info", "sbx_test1"], {
			routes: {
				"GET /v1/sandboxes/sbx_test1": () => {
					looks++;
					if (looks === 1) throw new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED") });
					if (looks === 2) return new Response("Bad gateway", { status: 502 });
					if (looks === 3) return new Response("Gateway timeout", { status: 504 });
					return SANDBOX;
				},
			},
		});
		expect(blip.code).toBe(0);
		expect(blip.stdout).toContain("brave-otter");
		expect(blip.stderr).toBe("");
		expect(blip.calls.map((call) => `${call.method} ${call.path}`)).toEqual(
			Array.from({ length: 4 }, () => "GET /v1/sandboxes/sbx_test1"),
		);
		// A read takes no key: it is safe to send again without one.
		expect(blip.keys).toEqual([null, null, null, null]);
		expect(blip.slept).toEqual([500, 1_000, 2_000]);

		const down = await kantel(["list"], {
			routes: {
				"GET /v1/sandboxes": () => {
					throw new TypeError("fetch failed", { cause: new Error("getaddrinfo ENOTFOUND kantel.test") });
				},
			},
		});
		expect(down.code).toBe(1);
		expect(down.calls).toHaveLength(5);
		expect(down.slept).toEqual([500, 1_000, 2_000, 4_000]);
		expect(down.stderr).toBe(
			"kantel: couldn't reach Kantel at https://kantel.test: getaddrinfo ENOTFOUND kantel.test\n",
		);
	});

	it("reads once when Kantel itself answers, even a 503, as that is its answer", async () => {
		const result = await kantel(["snapshot", "files", "snap_1"], {
			routes: {
				"GET /v1/snapshots/snap_1/files": () => kantelError(503, "unavailable", "The compute API failed"),
			},
		});
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("kantel: unavailable: The compute API failed");
		expect(result.calls).toHaveLength(1);
		expect(result.slept).toEqual([]);
	});

	it("never sends a change again that a retry could do twice: a delete", async () => {
		const unkeyed = await kantel(["delete", "sbx_test1", "--yes"], {
			routes: {
				"DELETE /v1/sandboxes/sbx_test1": () => new Response("Bad gateway", { status: 502 }),
			},
		});
		expect(unkeyed.code).not.toBe(0);
		expect(unkeyed.calls).toHaveLength(1);
		expect(unkeyed.slept).toEqual([]);
	});

	it("writes a file again, the same bytes to the same path, when Kantel can't be reached (#800)", async () => {
		await writeFile(join(configDir, "notes.txt"), "hello\n");
		let writes = 0;
		const written = await kantel(["files", "put", "sbx_test1", "notes.txt", "/home/user/notes.txt"], {
			routes: {
				"PUT /v1/sandboxes/sbx_test1/files": () => {
					writes++;
					if (writes === 1) throw new TypeError("fetch failed", { cause: new Error("read ECONNRESET") });
					if (writes === 2) return new Response("Bad gateway", { status: 502 });
					return { name: "notes.txt", path: "/home/user/notes.txt", type: "file", size: 6, mode: 420 };
				},
			},
		});
		expect(written.code).toBe(0);
		expect(written.calls).toHaveLength(3);
		// Each try sends the same body.
		expect(new Set(written.calls.map((call) => JSON.stringify(call.body)))).toEqual(
			new Set([JSON.stringify(written.calls[0]?.body)]),
		);
		expect(written.calls[0]?.body).toMatchObject({ path: "/home/user/notes.txt", content: "hello\n" });
		expect(written.slept).toEqual([500, 1_000]);

		// Kantel's own refusal is final.
		const refused = await kantel(["files", "put", "sbx_test1", "notes.txt", "/home/user/notes.txt"], {
			routes: {
				"PUT /v1/sandboxes/sbx_test1/files": () => kantelError(503, "unavailable", "The compute API failed"),
			},
		});
		expect(refused.code).not.toBe(0);
		expect(refused.calls).toHaveLength(1);
		expect(refused.slept).toEqual([]);
	});

	it("sends a keyed call once when Kantel itself answers, even a 503, and never loops on a held key's 409", async () => {
		for (const answer of [
			() => kantelError(503, "unavailable", "The host didn't answer the command; its outcome is unknown"),
			() =>
				json(
					{
						error: {
							code: "conflict",
							message: "A call with this Idempotency-Key didn't finish: check, then use a new key",
							details: { idempotencyKey: "held" },
						},
					},
					409,
				),
		]) {
			const result = await kantel(["exec", "sbx_test1", "--", "make"], {
				routes: { "POST /v1/sandboxes/sbx_test1/commands": answer },
			});
			expect(result.code).not.toBe(0);
			expect(result.calls).toHaveLength(1);
			expect(result.slept).toEqual([]);
		}
	});

	it("sends a newer keyed call with its key but once, as an older control plane would do it again", async () => {
		// A control plane from before this route took keys: the save happened, and only its answer was lost.
		let saves = 0;
		const result = await kantel(["snapshot", "save", "sbx_test1", "base"], {
			routes: {
				"POST /v1/snapshots": () => {
					saves++;
					return new Response("Bad gateway", { status: 502 });
				},
			},
		});
		expect(result.code).not.toBe(0);
		expect(saves).toBe(1);
		expect(result.keys[0]).toMatch(/^[0-9a-f-]{36}$/);
		expect(result.slept).toEqual([]);
	});

	it("shows a guest's memory pressure and OOM kills in info and usage, and nothing where it has none", async () => {
		const memory = { at: Date.now(), oomKills: 2, pressureSome: 0.85, pressureFull: 0.415 };
		const usage = {
			sandboxId: "sbx_test1",
			intervalSeconds: 300,
			points: [],
			totals: { runningSeconds: 60, cpuSeconds: 30, cost: { currency: "USD", total: 0, ratePerHour: 0 } },
			series: { intervalMs: 5000, points: [] },
		};
		const routes = {
			"GET /v1/sandboxes/sbx_test1": () => ({ ...SANDBOX, usage: { ...SANDBOX.usage, memory } }),
			"GET /v1/sandboxes/sbx_test1/usage": () => ({ ...usage, memory: { at: memory.at, oomKills: 1 } }),
			"GET /v1/sandboxes/sbx_plain": () => SANDBOX,
			"GET /v1/sandboxes/sbx_plain/usage": () => usage,
		};
		const info = await kantel(["info", "sbx_test1"], { routes });
		expect(info.stdout).toMatch(/memory +pressure 85% \(full 42%\), 2 processes killed for memory since boot/);
		const used = await kantel(["usage", "sbx_test1"], { routes });
		expect(used.stdout).toMatch(/memory +1 process killed for memory since boot/);
		const plainInfo = await kantel(["info", "sbx_plain"], { routes });
		expect(plainInfo.stdout).not.toContain("memory");
		const plainUsage = await kantel(["usage", "sbx_plain"], { routes });
		expect(plainUsage.stdout).not.toContain("memory");
	});

	it("saves a snapshot with the least memory a sandbox made from it may have, in GB", async () => {
		const routes = {
			"POST /v1/snapshots": () => ({ id: "snap_1", name: "checks", kind: "saved", minMemoryMb: 16_384 }),
		};
		const saved = await kantel(["snapshot", "save", "sbx_test1", "checks", "--min-memory", "16"], { routes });
		expect(saved.code).toBe(0);
		expect(saved.calls[0]?.body).toMatchObject({ sandboxId: "sbx_test1", name: "checks", minMemoryMb: 16_384 });
		const cleared = await kantel(["snapshot", "save", "sbx_test1", "checks", "--replace", "--min-memory", "0"], {
			routes,
		});
		expect(cleared.calls[0]?.body).toMatchObject({ replace: true, minMemoryMb: 0 });
		const plain = await kantel(["snapshot", "save", "sbx_test1", "checks"], { routes });
		expect(plain.calls[0]?.body).not.toHaveProperty("minMemoryMb");
		const wrong = await kantel(["snapshot", "save", "sbx_test1", "checks", "--min-memory", "16GB"], { routes });
		expect(wrong.code).toBe(2);
		expect(wrong.calls).toEqual([]);
	});

	it("sends a call that takes no key once, however it fails", async () => {
		const result = await kantel(["stop", "sbx_test1"], {
			routes: {
				"POST /v1/sandboxes/sbx_test1/stop": () => {
					throw new TypeError("fetch failed");
				},
			},
		});
		expect(result.code).not.toBe(0);
		expect(result.stderr).toContain("couldn't reach Kantel");
		expect(result.calls).toHaveLength(1);
		expect(result.keys).toEqual([null]);
		expect(result.slept).toEqual([]);
	});
});

describe("exec", () => {
	it("routes stdout and stderr to the matching streams and exits with the command's exit code", async () => {
		const result = await kantel(
			["exec", "sbx_test1", "--cwd", "/app", "--env", "A=1", "--timeout", "5", "--", "sh", "-c", "echo hi; exit 3"],
			{
				routes: {
					"POST /v1/sandboxes/sbx_test1/commands": () => command({ exitCode: 3, stdout: "out\n", stderr: "err\n" }),
				},
			},
		);
		expect(result.code).toBe(3);
		expect(result.stdout).toBe("out\n");
		expect(result.stderr).toBe("err\n");
		// Started with its limit and followed by its ID (here it had ended by its start's answer).
		expect(result.calls[0]?.body).toEqual({
			command: "sh -c 'echo hi; exit 3'",
			cwd: "/app",
			env: { A: "1" },
			timeoutMs: 5000,
			detached: true,
		});
		expect(result.calls[0]?.authorization).toBe("Bearer ksk_test");
	});

	it("exits 0 for a command that succeeds, and 124 for one that timed out", async () => {
		const ok = await kantel(["exec", "sbx_test1", "--", "true"], {
			routes: { "POST /v1/sandboxes/sbx_test1/commands": () => command({ exitCode: 0, stdout: "fine\n" }) },
		});
		expect(ok.code).toBe(0);
		expect(ok.stdout).toBe("fine\n");
		const slow = await kantel(["exec", "sbx_test1", "--timeout", "10", "--", "sleep 5"], {
			routes: {
				"POST /v1/sandboxes/sbx_test1/commands": () => command({ state: "timed_out", exitCode: undefined }),
			},
		});
		expect(slow.code).toBe(124);
		expect(slow.stderr).toContain("timed out after 10 s");
		expect(slow.calls[0]?.body).toEqual({ command: "sleep 5", timeoutMs: 10_000, detached: true });
	});

	it("prints the command as JSON with --json, still exiting with its code", async () => {
		const answer = command({ exitCode: 2, stdout: "x" });
		const result = await kantel(["exec", "sbx_test1", "--json", "--", "false"], {
			routes: { "POST /v1/sandboxes/sbx_test1/commands": () => answer },
		});
		expect(result.code).toBe(2);
		expect(JSON.parse(result.stdout)).toEqual(answer);
	});

	it("needs a command, which may come without --", async () => {
		const none = await kantel(["exec", "sbx_test1"]);
		expect(none.code).toBe(2);
		expect(none.stderr).toContain("give the command");
		expect(none.calls).toEqual([]);
		const routes = { "POST /v1/sandboxes/sbx_test1/commands": () => command({}) };
		const unseparated = await kantel(["exec", "sbx_test1", "make && make test"], { routes });
		expect(unseparated.code).toBe(0);
		// With the default limit of 30 s.
		expect(unseparated.calls[0]?.body).toEqual({ command: "make && make test", timeoutMs: 30_000, detached: true });
	});

	it("detaches, printing the command's ID, and attach follows it to its exit code", async () => {
		const started = await kantel(["exec", "sbx_test1", "-d", "--", "npm", "run", "dev"], {
			routes: {
				"POST /v1/sandboxes/sbx_test1/commands": () => command({ state: "running", exitCode: undefined }),
			},
		});
		expect(started.code).toBe(0);
		expect(started.stdout).toBe("cmd_1\n");
		expect(started.stderr).toContain("kantel attach sbx_test1 cmd_1");
		expect(started.calls[0]?.body).toEqual({ command: "npm run dev", detached: true });

		const views = [
			command({ state: "running", exitCode: undefined, stdout: "one\n" }),
			command({ state: "running", exitCode: undefined, stdout: "one\ntwo\n", stderr: "warn\n" }),
			command({ state: "exited", exitCode: 4, stdout: "one\ntwo\nthree\n", stderr: "warn\n" }),
		];
		const attached = await kantel(["attach", "sbx_test1", "cmd_1"], {
			routes: { "GET /v1/sandboxes/sbx_test1/commands/cmd_1": () => views.shift() },
		});
		expect(attached.code).toBe(4);
		expect(attached.stdout).toBe("one\ntwo\nthree\n");
		expect(attached.stderr).toBe("warn\n");
	});

	it("attach reads output past 1 MiB by range, and says where the rest is when it can't", async () => {
		const MiB = 1024 * 1024;
		const record = "a".repeat(MiB);
		const whole = `${record}${"b".repeat(MiB)}end\n`;
		const kept =
			(stdout: string, extra: { truncated?: boolean } = {}) =>
			(call: Call) => {
				const text = call.query.get("stream") === "stderr" ? "" : stdout;
				const offset = Math.min(Number(call.query.get("offset") ?? 0), text.length);
				const part = text.slice(offset, offset + MiB);
				return {
					commandId: "cmd_1",
					stream: call.query.get("stream"),
					encoding: "base64",
					content: btoa(part),
					offset,
					size: text.length,
					ended: true,
					truncated: extra.truncated === true && call.query.get("stream") === "stdout",
					limit: 64 * MiB,
				};
			};
		const ended = command({ state: "exited", exitCode: 0, stdout: record, truncated: true });
		const views = [command({ state: "running", exitCode: undefined, stdout: record, truncated: true }), ended];
		const read = await kantel(["attach", "sbx_test1", "cmd_1"], {
			routes: {
				"GET /v1/sandboxes/sbx_test1/commands/cmd_1": () => views.shift() ?? ended,
				"GET /v1/sandboxes/sbx_test1/commands/cmd_1/output": kept(whole),
			},
		});
		expect(read.code).toBe(0);
		expect(read.stdout).toBe(whole);
		expect(read.stderr).toBe("");
		const first = read.calls.find((call) => call.path.endsWith("/output") && call.query.get("stream") === "stdout");
		// From its start, never from its record.
		expect(first?.query.get("offset")).toBe("0");
		expect(first?.query.get("encoding")).toBe("base64");

		const cut = await kantel(["attach", "sbx_test1", "cmd_1"], {
			routes: {
				"GET /v1/sandboxes/sbx_test1/commands/cmd_1": () => ended,
				"GET /v1/sandboxes/sbx_test1/commands/cmd_1/output": kept(`${record}more`, { truncated: true }),
			},
		});
		expect(cut.stdout).toBe(`${record}more`);
		// Short of its limit: it may be missing its end (it ended with its machine).
		expect(cut.stderr).toContain("kantel: the end of its stdout may be missing");

		const stopped = await kantel(["attach", "sbx_test1", "cmd_1"], {
			routes: {
				"GET /v1/sandboxes/sbx_test1/commands/cmd_1": () => ended,
				"GET /v1/sandboxes/sbx_test1/commands/cmd_1/output": () =>
					kantelError(409, "conflict", "The sandbox is stopped; resume it first"),
			},
		});
		expect(stopped.stdout.length).toBe(MiB);
		expect(stopped.stderr).toContain(
			"the rest of its output is kept in the sandbox, which isn't running: resume it, then kantel attach sbx_test1 cmd_1",
		);
		expect(stopped.stderr.split("kept in the sandbox").length).toBe(2);

		// A gateway from before readCommandOutput: its record is all there is.
		const old = await kantel(["attach", "sbx_test1", "cmd_1"], {
			routes: { "GET /v1/sandboxes/sbx_test1/commands/cmd_1": () => ended },
		});
		expect(old.stdout.length).toBe(MiB);
		expect(old.stderr).toBe("kantel: the output was cut at 1 MiB\n");
	});

	it("attach writes the bytes it reads by range as they are, a BOM and bytes that aren't UTF-8 too", async () => {
		const kept = new Uint8Array([0xef, 0xbb, 0xbf, 0xff, 0x41, 0x0a]);
		const result = await kantel(["attach", "sbx_test1", "cmd_1"], {
			routes: {
				"GET /v1/sandboxes/sbx_test1/commands/cmd_1": () =>
					command({ state: "exited", exitCode: 0, stdout: "\uFFFDA\n" }),
				"GET /v1/sandboxes/sbx_test1/commands/cmd_1/output": (call) => {
					const bytes = call.query.get("stream") === "stdout" ? kept : new Uint8Array();
					const offset = Math.min(Number(call.query.get("offset")), bytes.length);
					return {
						commandId: "cmd_1",
						stream: call.query.get("stream"),
						encoding: "base64",
						content: btoa(String.fromCharCode(...bytes.subarray(offset))),
						offset,
						size: bytes.length,
						ended: true,
						truncated: false,
						limit: 64 * 1024 * 1024,
					};
				},
			},
		});
		expect(result.code).toBe(0);
		expect(result.stdoutBytes).toEqual(kept);
	});

	it("with --timeout 0 runs it detached and follows it", async () => {
		const views = [command({ state: "exited", exitCode: 0, stdout: "built\n" })];
		const result = await kantel(["exec", "sbx_test1", "--timeout", "0", "--", "make"], {
			routes: {
				"POST /v1/sandboxes/sbx_test1/commands": () => command({ state: "running", exitCode: undefined }),
				"GET /v1/sandboxes/sbx_test1/commands/cmd_1": () => views.shift(),
			},
		});
		expect(result.code).toBe(0);
		expect(result.stdout).toBe("built\n");
		expect(result.calls[0]?.body).toEqual({ command: "make", detached: true });
		// Its ID, and how to follow it again, from the start.
		expect(result.stderr).toContain("kantel attach sbx_test1 cmd_1 follows it again");
	});

	it("follows a command on while Kantel is out of reach for a moment, printing each part of its output once", async () => {
		const dropped = new TypeError("fetch failed", { cause: new Error("read ECONNRESET") });
		const views: (Command | Response | Error)[] = [
			command({ state: "running", exitCode: undefined, stdout: "Reading package lists...\n" }),
			dropped,
			kantelError(503, "unavailable", "The gateway is restarting"),
			kantelError(502, "bad_gateway", "Bad gateway"),
			command({ state: "running", exitCode: undefined, stdout: "Reading package lists...\nSetting up gcc\n" }),
			command({ state: "exited", exitCode: 0, stdout: "Reading package lists...\nSetting up gcc\nDone\n" }),
		];
		const result = await kantel(["exec", "sbx_test1", "--timeout", "0", "--", "apt-get install -y gcc"], {
			routes: {
				"POST /v1/sandboxes/sbx_test1/commands": () => command({ state: "running", exitCode: undefined }),
				"GET /v1/sandboxes/sbx_test1/commands/cmd_1": () => {
					const view = views.shift();
					if (view instanceof Error) throw view;
					return view;
				},
			},
		});
		expect(result.code).toBe(0);
		expect(result.stdout).toBe("Reading package lists...\nSetting up gcc\nDone\n");
		// The dropped connection was read again at once (the client's retry); Kantel's own 503 is follow's to wait out.
		expect(result.stderr).not.toContain("read ECONNRESET");
		expect(result.stderr).toContain("kantel: Kantel can't answer for now (The gateway is restarting); trying again");
	});

	it("gives up following once Kantel has been out of reach for a while, saying the command may still run and how to attach", async () => {
		const result = await kantel(["attach", "sbx_test1", "cmd_1"], {
			routes: {
				"GET /v1/sandboxes/sbx_test1/commands/cmd_1": () => kantelError(503, "unavailable", "The gateway is down"),
			},
		});
		expect(result.code).toBe(1);
		expect(result.stderr).toContain(
			"Kantel can't answer for now (The gateway is down); cmd_1 may still be running: kantel attach sbx_test1 cmd_1",
		);
		// Asked again for two minutes of waits, then no more: the last wait is cut to what is left.
		expect(result.slept.reduce((sum, ms) => sum + ms, 0)).toBe(120_000);
		expect(result.calls.length).toBeLessThan(30);
	});

	it("follows a plain exec by its ID, printing its output as it comes, and exits with its code", async () => {
		const views = [
			command({ state: "running", exitCode: undefined, stdout: "Reading package lists...\n" }),
			command({ state: "running", exitCode: undefined, stdout: "Reading package lists...\nSetting up gcc\n" }),
			command({
				state: "exited",
				exitCode: 3,
				stdout: "Reading package lists...\nSetting up gcc\n",
				stderr: "E: broken\n",
			}),
		];
		const result = await kantel(["exec", "sbx_test1", "--", "apt-get install -y gcc"], {
			routes: {
				"POST /v1/sandboxes/sbx_test1/commands": () => command({ state: "running", exitCode: undefined }),
				"GET /v1/sandboxes/sbx_test1/commands/cmd_1": () => views.shift(),
			},
		});
		expect(result.code).toBe(3);
		expect(result.stdout).toBe("Reading package lists...\nSetting up gcc\n");
		// Nothing of kantel's own on a plain exec's stderr: only the command's.
		expect(result.stderr).toBe("E: broken\n");
		// A gateway with no followCommand (this fake's 404) is asked once, and one with no readCommandOutput once a stream,
		// then its record is shown.
		expect(result.calls.map((call) => call.method)).toEqual(["POST", "GET", "GET", "GET", "GET", "GET", "GET"]);
		// Looked at soon after its start, so a short command's end comes quickly.
		expect(result.slept[0]).toBeLessThanOrEqual(100);
	});

	it("gives a plain exec's ID and how to attach when its connection to Kantel resets while it runs", async () => {
		const views: (Command | Error)[] = [command({ state: "running", exitCode: undefined, stdout: "Progress: 10%\n" })];
		const result = await kantel(["exec", "sbx_test1", "--timeout", "600", "--", "pnpm install"], {
			routes: {
				"POST /v1/sandboxes/sbx_test1/commands": () => command({ state: "running", exitCode: undefined }),
				"GET /v1/sandboxes/sbx_test1/commands/cmd_1": () => {
					const view = views.shift() ?? new TypeError("fetch failed", { cause: new Error("read ECONNRESET") });
					if (view instanceof Error) throw view;
					return view;
				},
			},
		});
		expect(result.code).toBe(1);
		expect(result.stdout).toBe("Progress: 10%\n");
		expect(result.stderr).toContain("read ECONNRESET; trying again");
		expect(result.stderr).toContain("cmd_1 may still be running: kantel attach sbx_test1 cmd_1");
		// In JSON too: the ID on stderr, and not a success.
		const json = await kantel(["exec", "sbx_test1", "--json", "--", "pnpm install"], {
			routes: {
				"POST /v1/sandboxes/sbx_test1/commands": () => command({ state: "running", exitCode: undefined }),
				"GET /v1/sandboxes/sbx_test1/commands/cmd_1": () => {
					throw new TypeError("fetch failed", { cause: new Error("read ECONNRESET") });
				},
			},
		});
		expect(json.code).toBe(1);
		expect(json.stderr).toContain("cmd_1 may still be running: kantel attach sbx_test1 cmd_1");
	});

	it("says how to find a command whose start went unanswered, which may have started", async () => {
		const result = await kantel(["exec", "sbx_test1", "--", "pnpm install"], {
			routes: {
				"POST /v1/sandboxes/sbx_test1/commands": () => {
					throw new TypeError("fetch failed", { cause: new Error("read ECONNRESET") });
				},
			},
		});
		expect(result.code).toBe(1);
		// Sent five times under one key, then given up on.
		expect(result.calls).toHaveLength(5);
		expect(result.stderr).toContain("read ECONNRESET");
		expect(result.stderr).toContain("it may have started: kantel ps sbx_test1 lists it");
	});

	it("leaves a plain exec's limit to Kantel, following it however long Kantel reports it running", async () => {
		// Running long past its limit as far as the CLI can tell (its host out of reach, say, with its end still to come):
		// never killed from here, which would throw away an end its host may yet report, and its timeout is Kantel's.
		let looks = 0;
		let killed = false;
		const result = await kantel(["exec", "sbx_test1", "--timeout", "10", "--", "sleep 9999"], {
			routes: {
				"POST /v1/sandboxes/sbx_test1/commands": () => command({ state: "running", exitCode: undefined }),
				"GET /v1/sandboxes/sbx_test1/commands/cmd_1": () =>
					++looks < 120
						? command({ state: "running", exitCode: undefined, stdout: "a" })
						: command({ state: "timed_out", exitCode: undefined, stdout: "ab" }),
				"DELETE /v1/sandboxes/sbx_test1/commands/cmd_1": () => {
					killed = true;
					return command({ state: "killed", exitCode: 137 });
				},
			},
		});
		expect(result.slept.reduce((sum, ms) => sum + ms, 0)).toBeGreaterThan(100_000);
		expect(killed).toBe(false);
		expect(result.code).toBe(124);
		expect(result.stdout).toBe("ab");
		expect(result.stderr).toContain("timed out after 10 s");
	});

	it("answers a plain exec's command as JSON once it has ended", async () => {
		const views = [command({ state: "exited", exitCode: 2, stdout: "x" })];
		const json = await kantel(["exec", "sbx_test1", "--json", "--", "false"], {
			routes: {
				"POST /v1/sandboxes/sbx_test1/commands": () => command({ state: "running", exitCode: undefined }),
				"GET /v1/sandboxes/sbx_test1/commands/cmd_1": () => views.shift(),
			},
		});
		expect(json.code).toBe(2);
		expect(JSON.parse(json.stdout)).toMatchObject({ id: "cmd_1", state: "exited", stdout: "x" });
		expect(json.stderr).toBe("");
		// A detached start is a success.
		const started = await kantel(["exec", "sbx_test1", "--json", "-d", "--", "./serve"], {
			routes: {
				"POST /v1/sandboxes/sbx_test1/commands": () => command({ state: "running", exitCode: undefined }),
			},
		});
		expect(started.code).toBe(0);
	});

	it("follows on after a connection that drops while an answer's body comes", async () => {
		const cut = () =>
			new Response(
				new ReadableStream({
					start(controller) {
						controller.enqueue(new TextEncoder().encode('{"id":"cmd_1",'));
						const socket = Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" });
						controller.error(new TypeError("terminated", { cause: socket }));
					},
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		const views: (() => Command | Response)[] = [
			cut,
			() => command({ state: "exited", exitCode: 0, stdout: "Done\n" }),
		];
		const result = await kantel(["attach", "sbx_test1", "cmd_1"], {
			routes: { "GET /v1/sandboxes/sbx_test1/commands/cmd_1": () => views.shift()?.() },
		});
		expect(result.code).toBe(0);
		expect(result.stdout).toBe("Done\n");
		expect(result.stderr).toContain("the connection to Kantel dropped (other side closed); trying again");
	});

	it("doesn't ask again after an answer that won't change, such as an unknown command", async () => {
		const result = await kantel(["attach", "sbx_test1", "cmd_9"], {
			routes: {
				"GET /v1/sandboxes/sbx_test1/commands/cmd_9": () => kantelError(404, "not_found", "No such command"),
			},
		});
		expect(result.code).toBe(1);
		// Followed, which an older gateway answers the same way, then asked for by itself, which says it is unknown.
		expect(result.calls.map((call) => call.path)).toEqual([
			"/v1/sandboxes/sbx_test1/commands/cmd_9/follow",
			"/v1/sandboxes/sbx_test1/commands/cmd_9",
		]);
		expect(result.stderr).toContain("No such command");
	});

	describe("with looks Kantel holds", () => {
		const FOLLOW = "GET /v1/sandboxes/sbx_test1/commands/cmd_1/follow";
		const COMMAND = "GET /v1/sandboxes/sbx_test1/commands/cmd_1";
		const start = {
			"POST /v1/sandboxes/sbx_test1/commands": () => command({ state: "running", exitCode: undefined }),
		};
		const MiB = 1024 * 1024;

		/** A command's answers to followCommand: its streams so far and whether it has ended, a step a call. */
		function followed(
			steps: readonly { readonly stdout?: string; readonly stderr?: string; readonly end?: Partial<Command> }[],
		) {
			const asked: { [name: string]: string }[] = [];
			let step = 0;
			const route = (call: Call) => {
				asked.push(Object.fromEntries(call.query));
				const { stdout = "", stderr = "", end } = steps[Math.min(step++, steps.length - 1)] ?? {};
				const part = (stream: "stdout" | "stderr", kept: string) => {
					const from = call.query.get(`${stream}Offset`);
					const bytes = Buffer.from(kept);
					const offset = Math.min(Number(from), bytes.length);
					if (from === null || (end === undefined && offset >= bytes.length)) return {};
					return {
						[stream]: {
							commandId: "cmd_1",
							stream,
							encoding: "base64",
							content: bytes.subarray(offset, offset + MiB).toString("base64"),
							offset,
							size: bytes.length,
							ended: end !== undefined,
							truncated: false,
							limit: 64 * MiB,
						},
					};
				};
				const {
					stdout: _o,
					stderr: _e,
					truncated: _t,
					...status
				} = command(end ?? { state: "running", exitCode: undefined });
				return { command: status, ...part("stdout", stdout), ...part("stderr", stderr) };
			};
			return { route, asked };
		}

		it("prints each part as it comes and exits with its code, asking for nothing twice", async () => {
			const kantelSide = followed([
				{ stdout: "one\n" },
				{ stdout: "one\n" },
				{ stdout: "one\ntwo\n", stderr: "warn\n" },
				{ stdout: "one\ntwo\nthree\n", stderr: "warn\n", end: { exitCode: 4 } },
			]);
			const result = await kantel(["exec", "sbx_test1", "--", "./build"], {
				routes: { ...start, [FOLLOW]: kantelSide.route },
			});
			expect(result.code).toBe(4);
			expect(result.stdout).toBe("one\ntwo\nthree\n");
			expect(result.stderr).toBe("warn\n");
			expect(kantelSide.asked.map((query) => [query.stdoutOffset, query.stderrOffset, query.waitMs])).toEqual([
				["0", "0", "20000"],
				["4", "0", "20000"],
				["4", "0", "20000"],
				["8", "5", "20000"],
			]);
			expect(result.calls).toHaveLength(5);
			// One answered at once with nothing new (a gateway closing) isn't asked again at once.
			expect(result.slept).toEqual([1000]);
		});

		it("reads on past one answer's 1 MiB, and with --json prints the command's record once it ends", async () => {
			const large = `${"a".repeat(MiB)}${"b".repeat(MiB)}end\n`;
			const big = await kantel(["attach", "sbx_test1", "cmd_1"], {
				routes: { [FOLLOW]: followed([{ stdout: large, end: {} }]).route },
			});
			expect(big.code).toBe(0);
			expect(big.stdout).toBe(large);
			const waiting = followed([{ stdout: "x" }, { stdout: "x", end: { exitCode: 2 } }]);
			const record = command({ exitCode: 2, stdout: "x" });
			const json = await kantel(["attach", "sbx_test1", "cmd_1", "--json"], {
				routes: { [FOLLOW]: waiting.route, [COMMAND]: () => record },
			});
			expect(json.code).toBe(2);
			expect(JSON.parse(json.stdout)).toEqual(record);
			expect(waiting.asked[0]).toEqual({ waitMs: "20000" });
		});

		it("carries on from where it was when the gateway changes for one that can't hold", async () => {
			const kantelSide = followed([{ stdout: "one\n" }]);
			let calls = 0;
			const result = await kantel(["exec", "sbx_test1", "--", "./build"], {
				routes: {
					...start,
					[FOLLOW]: (call) => (++calls > 1 ? kantelError(404, "not_found", "No such route") : kantelSide.route(call)),
					[COMMAND]: () => command({ stdout: "one\ntwo\n" }),
					[`${COMMAND}/output`]: (call) => {
						const kept = call.query.get("stream") === "stdout" ? "one\ntwo\n" : "";
						const offset = Math.min(Number(call.query.get("offset")), kept.length);
						return {
							commandId: "cmd_1",
							stream: call.query.get("stream"),
							encoding: "base64",
							content: btoa(kept.slice(offset)),
							offset,
							size: kept.length,
							ended: true,
							truncated: false,
							limit: 64 * MiB,
						};
					},
				},
			});
			expect(result.code).toBe(0);
			expect(result.stdout).toBe("one\ntwo\n");
		});

		it("looks at a quiet command every 5 s at most where Kantel can't hold, and each second while output comes", async () => {
			const views = [
				...Array.from({ length: 12 }, () => command({ state: "running", exitCode: undefined })),
				...["a", "ab", "abc"].map((stdout) => command({ state: "running", exitCode: undefined, stdout })),
				command({ stdout: "abc" }),
			];
			const result = await kantel(["attach", "sbx_test1", "cmd_1"], { routes: { [COMMAND]: () => views.shift() } });
			expect(result.stdout).toBe("abc");
			expect(Math.max(...result.slept)).toBe(5000);
			expect(result.slept.slice(-2)).toEqual([1000, 1000]);
		});
	});

	it("lists a sandbox's commands and kills one", async () => {
		const routes = {
			"GET /v1/sandboxes/sbx_test1/commands": () => ({ items: [command({ command: "npm run dev" })] }),
			"DELETE /v1/sandboxes/sbx_test1/commands/cmd_1": () => command({ state: "killed", exitCode: undefined }),
		};
		const listed = await kantel(["ps", "sbx_test1"], { routes });
		expect(listed.stdout).toMatch(/cmd_1\s+exited 0/);
		expect(listed.stdout).toContain("npm run dev");
		const killed = await kantel(["kill", "sbx_test1", "cmd_1"], { routes });
		expect(killed.code).toBe(0);
		expect(killed.stdout).toBe("cmd_1 killed\n");
	});
});

describe("sandboxes", () => {
	it("refuses to delete a sandbox without --yes, and calls Kantel nothing", async () => {
		const routes = { "DELETE /v1/sandboxes/sbx_test1": () => ({ ...SANDBOX, state: "deleting" }) };
		const refused = await kantel(["sandbox", "delete", "sbx_test1"], { routes });
		expect(refused.code).toBe(2);
		expect(refused.stderr).toContain("permanent");
		expect(refused.calls).toEqual([]);
		const deleted = await kantel(["sandbox", "rm", "sbx_test1", "--yes"], { routes });
		expect(deleted.code).toBe(0);
		expect(deleted.calls.map((call) => `${call.method} ${call.path}`)).toEqual(["DELETE /v1/sandboxes/sbx_test1"]);
		expect(deleted.stdout).toContain("deleting");
	});

	it("creates a sandbox and waits for it by default", async () => {
		const routes = { "POST /v1/sandboxes": () => SANDBOX };
		const created = await kantel(["sandbox", "create", "--type", "microvm", "--label", "task=PROJ-12"], { routes });
		expect(created.code).toBe(0);
		expect(created.calls[0]?.body).toEqual({ type: "microvm", labels: { task: "PROJ-12" }, wait: true });
		expect(created.stdout).toContain("Created sbx_test1");
		const unwaited = await kantel(["sandbox", "create", "--no-wait", "--auto-stop", "never"], { routes });
		expect(unwaited.calls[0]?.body).toEqual({ autoStopMinutes: null, wait: false });
		const wrong = await kantel(["sandbox", "create", "--type", "vm"], { routes });
		expect(wrong.code).toBe(2);
		expect(wrong.calls).toEqual([]);
	});

	it("says how a create's start took its time, and gives the phases with --json", async () => {
		const startup = { disk: "copy", diskMs: 18_200, bootMs: 1_900, agentMs: 600, hostMs: 21_400, totalMs: 22_000 };
		const routes = { "POST /v1/sandboxes": () => ({ ...SANDBOX, startup }) };
		const created = await kantel(["new", "--from", "warm"], { routes });
		expect(created.stdout).toContain(
			"Started in:     21.4 s on its host (22.0 s in all): disk copied 18.2 s, boot 1.9 s, guest agent 0.6 s",
		);
		const json = await kantel(["new", "--from", "warm", "--json"], { routes });
		expect(JSON.parse(json.stdout).startup).toEqual(startup);
		const plain = await kantel(["new"], { routes: { "POST /v1/sandboxes": () => SANDBOX } });
		expect(plain.stdout).not.toContain("Started in");
	});

	it("sizes a microVM with --vcpus and --memory, beside --disk", async () => {
		const routes = { "POST /v1/sandboxes": () => SANDBOX };
		const created = await kantel(["new", "--type", "microvm", "--vcpus", "8", "--memory", "16", "--disk", "60"], {
			routes,
		});
		expect(created.code).toBe(0);
		expect(created.calls[0]?.body).toEqual({
			type: "microvm",
			resources: { vcpus: 8, memoryMb: 16384, diskGb: 60 },
			wait: true,
		});
		const half = await kantel(["new", "--type", "microvm", "--vcpus", "1", "--memory", "0.5"], { routes });
		expect(half.calls[0]?.body).toMatchObject({ resources: { vcpus: 1, memoryMb: 512 } });
		for (const [args, message] of [
			[["--type", "microvm", "--vcpus", "8"], "give --vcpus and --memory together"],
			[["--type", "microvm", "--memory", "lots", "--vcpus", "2"], "--memory is in GB"],
			[["--vcpus", "2", "--memory", "4"], "are a microVM's"],
			[["--type", "microvm", "--size", "large", "--vcpus", "2", "--memory", "4"], "not both"],
			[["--type", "isolate", "--from", "snap_1", "--vcpus", "2", "--memory", "4"], "are a microVM's"],
			[["--type", "isolate", "--from", "snap_1", "--disk", "60"], "--disk is a microVM's"],
			[["--disk", "60"], "--disk is a microVM's"],
		] as const) {
			const refused = await kantel(["new", ...args], { routes });
			expect(refused.code).toBe(2);
			expect(refused.stderr).toContain(message);
			expect(refused.calls).toEqual([]);
		}
	});

	it("starts a snapshot of the disk alone at the shape --vcpus and --memory ask for", async () => {
		const routes = { "POST /v1/sandboxes": () => ({ ...SANDBOX, type: "microvm" }) };
		// --type can be left out: from a snapshot, the sandbox is the snapshot's type.
		const created = await kantel(["new", "--from", "monorepo-ci", "--vcpus", "8", "--memory", "16"], { routes });
		expect(created.code).toBe(0);
		expect(created.calls[0]?.body).toEqual({
			from: "monorepo-ci",
			resources: { vcpus: 8, memoryMb: 16384 },
			wait: true,
		});
		const sized = await kantel(["new", "--from", "monorepo-ci", "--size", "large"], { routes });
		expect(sized.calls[0]?.body).toEqual({ from: "monorepo-ci", size: "large", wait: true });
		// --disk grows the snapshot's disk, beside a shape or alone; Kantel refuses one smaller than the snapshot's.
		const grown = await kantel(["new", "--from", "monorepo-dev", "--vcpus", "16", "--memory", "32", "--disk", "100"], {
			routes,
		});
		expect(grown.code).toBe(0);
		expect(grown.calls[0]?.body).toEqual({
			from: "monorepo-dev",
			resources: { vcpus: 16, memoryMb: 32768, diskGb: 100 },
			wait: true,
		});
		const diskOnly = await kantel(["new", "--type", "microvm", "--from", "monorepo-dev", "--disk", "100"], { routes });
		expect(diskOnly.calls[0]?.body).toEqual({
			type: "microvm",
			from: "monorepo-dev",
			resources: { diskGb: 100 },
			wait: true,
		});

		// One that holds its sandbox's memory has that sandbox's machine: Kantel refuses another before it makes anything.
		const held = await kantel(["new", "--type", "microvm", "--from", "paused-dev", "--vcpus", "8", "--memory", "16"], {
			routes: {
				"POST /v1/sandboxes": () =>
					kantelError(
						400,
						"invalid",
						"Snapshot snap_1 holds its sandbox's memory, so a sandbox made from it has that sandbox's machine (size large, 4 vCPU and 8192 MB of memory). Leave resources and size out, or ask for that machine",
					),
			},
		});
		expect(held.code).toBe(1);
		expect(held.stderr).toContain("holds its sandbox's memory");
		expect(held.calls).toHaveLength(1);
	});

	it("names no size the hosts may not offer, lists theirs with kantel sizes, and points there when one is refused", async () => {
		const help = await kantel(["new", "--help"]);
		expect(help.stdout).toContain("--size <size>");
		expect(help.stdout).not.toContain("xlarge");
		expect(help.stdout).toContain("kantel sizes lists");

		const wrong = await kantel(["new", "--type", "microvm", "--size", "checks"]);
		expect(wrong.code).toBe(2);
		expect(wrong.stderr).toContain('--size takes a named size, such as small, default or large, not "checks"');
		expect(wrong.stderr).toContain("kantel sizes lists");
		expect(wrong.calls).toEqual([]);

		const shapes = {
			isolate: { memoryMb: { min: 128, max: 512, step: 64, default: 256 }, enforced: false },
			microvm: {
				vcpus: { min: 1, max: 32, step: 1, default: 4 },
				memoryMb: { min: 1024, max: 65536, step: 256, default: 2048 },
				memoryMbPerVcpu: { min: 256, max: 8192 },
				diskGb: { min: 10, max: 1024, step: 1, default: 20 },
				presets: [
					{ name: "small", vcpus: 1, memoryMb: 1024, diskGb: 10 },
					{ name: "default", vcpus: 4, memoryMb: 2048, diskGb: 20 },
					{ name: "large", vcpus: 4, memoryMb: 8192, diskGb: 50 },
				],
				custom: true,
			},
			rates: { currency: "USD", microvmPerVcpuHour: 0.0075, microvmPerGbHour: 0.00125, isolatePerGbHour: 0.001 },
		};
		const sizes = await kantel(["sizes", "--on", "hetzner-1"], { routes: { "GET /v1/sandbox-shapes": () => shapes } });
		expect(sizes.code).toBe(0);
		expect(sizes.calls[0]?.query.get("host")).toBe("hetzner-1");
		expect(sizes.stdout).toMatch(/^large +4 +8 GB +50 GB +0\.040 USD$/m);
		expect(sizes.stdout).toMatch(/^small +1 +1 GB +10 GB +0\.009 USD$/m);
		expect(sizes.stdout).not.toContain("xlarge");
		expect(sizes.stdout).toContain("1 to 32 vCPUs and 1 to 64 GB of memory, 0.25 to 8 GB a vCPU");
		expect(sizes.stdout).toContain("A disk of 10 to 1024 GB with --disk");
		const presetsOnly = await kantel(["sizes"], {
			routes: { "GET /v1/sandbox-shapes": () => ({ ...shapes, microvm: { ...shapes.microvm, custom: false } }) },
		});
		expect(presetsOnly.stdout).toContain("No other shapes");
		const none = await kantel(["sizes"], { routes: { "GET /v1/sandbox-shapes": () => ({ isolate: shapes.isolate }) } });
		expect(none.stdout).toContain("No host this account may use runs microVMs");

		const refused = await kantel(["new", "--type", "microvm", "--size", "xlarge"], {
			routes: {
				"POST /v1/sandboxes": () =>
					json(
						{
							error: {
								code: "not_supported",
								message: "This deployment doesn't offer the size xlarge",
								details: { reason: "no_host_offers_size" },
							},
						},
						400,
					),
			},
		});
		expect(refused.code).toBe(1);
		expect(refused.stderr).toContain("This deployment doesn't offer the size xlarge");
		expect(refused.stderr).toContain("kantel sizes lists the sizes and shapes the hosts offer.");
	});

	it("lists one sandbox's snapshots by its ID, and shows a small rate to a tenth of a cent", async () => {
		const routes = {
			"GET /v1/snapshots": () => ({ items: [] }),
			"GET /v1/sandboxes/sbx_test1": () => ({ ...SANDBOX, cost: { currency: "USD", total: 0, ratePerHour: 0.035 } }),
		};
		const listed = await kantel(["snapshot", "list", "sbx_test1"], { routes });
		expect(listed.code).toBe(0);
		expect(listed.calls[0]?.query.get("sandboxId")).toBe("sbx_test1");
		const flagged = await kantel(["snapshot", "list", "--sandbox", "sbx_test1"], { routes });
		expect(flagged.calls[0]?.query.get("sandboxId")).toBe("sbx_test1");
		const both = await kantel(["snapshot", "list", "sbx_test1", "--sandbox", "sbx_other"], { routes });
		expect(both.code).toBe(2);
		expect(both.calls).toEqual([]);

		const info = await kantel(["info", "sbx_test1"], { routes });
		expect(info.stdout).toContain("0.00 USD (0.035 USD an hour)");
	});

	it("sets an idle stop with --idle-stop on new and extend, apart from the auto-stop", async () => {
		const idle = { ...SANDBOX, idleStopMinutes: 30, idleStopsAt: Date.now() + 30 * 60_000 };
		const routes = {
			"POST /v1/sandboxes": () => idle,
			"PATCH /v1/sandboxes/sbx_test1": () => idle,
			"GET /v1/sandboxes/sbx_test1": () => idle,
		};
		const created = await kantel(["new", "--auto-stop", "never", "--idle-stop", "30"], { routes });
		expect(created.code).toBe(0);
		expect(created.calls[0]?.body).toEqual({ autoStopMinutes: null, idleStopMinutes: 30, wait: true });

		const set = await kantel(["extend", "sbx_test1", "--idle-stop", "30"], { routes });
		expect(set.code).toBe(0);
		expect(set.calls[0]?.body).toEqual({ idleStopMinutes: 30 });
		expect(set.stdout).toMatch(/idle stop: after 30 min unused \(stops in \d+m unless used\)/);
		const off = await kantel(["extend", "sbx_test1", "--idle-stop", "never"], { routes });
		expect(off.calls[0]?.body).toEqual({ idleStopMinutes: null });
		const both = await kantel(["extend", "sbx_test1", "60", "--idle-stop", "15"], { routes });
		expect(both.calls[0]?.body).toEqual({ extendMinutes: 60, idleStopMinutes: 15 });
		// Plain extend is as before.
		const plain = await kantel(["extend", "sbx_test1", "60"], { routes });
		expect(plain.calls[0]?.body).toEqual({ extendMinutes: 60 });

		for (const args of [
			["extend", "sbx_test1"],
			["extend", "sbx_test1", "--idle-stop", "0"],
			["new", "--idle-stop", "x"],
		]) {
			const refused = await kantel(args, { routes });
			expect(refused.code).toBe(2);
			expect(refused.calls).toEqual([]);
		}
		const shown = await kantel(["sandbox", "get", "sbx_test1"], { routes });
		expect(shown.stdout).toMatch(/idle stop\s+after 30 min unused/);
	});

	it("prints Kantel's answer as it is with --json, and compact text without", async () => {
		const page: SandboxPage = { items: [SANDBOX], nextCursor: "c2" };
		const routes = { "GET /v1/sandboxes": () => page };
		const asJson = await kantel(["sandbox", "list", "--json"], { routes });
		expect(asJson.code).toBe(0);
		expect(JSON.parse(asJson.stdout)).toEqual(page);
		const asText = await kantel(["sandbox", "list"], { routes });
		expect(asText.stdout).toMatch(/^ID\s+NAME\s+TYPE\s+STATE/);
		expect(asText.stdout).toContain("kantel list --cursor c2");
		// A filtered page's next command keeps its filters, so the cursor walks the same list.
		const filtered = await kantel(["sandbox", "list", "--all", "--mine", "--label", "team=a b", "--on", "box 1"], {
			routes,
		});
		expect(filtered.calls[0]?.query.get("host")).toBe("box 1");
		expect(filtered.calls[0]?.query.get("mine")).toBe("true");
		expect(filtered.stdout).toContain("kantel list --all --mine --label 'team=a b' --on 'box 1' --cursor c2");
		expect((await kantel(["list"], { routes })).calls[0]?.query.has("mine")).toBe(false);
	});

	it("pauses with stop --pause", async () => {
		const routes = { "POST /v1/sandboxes/sbx_test1/stop": () => ({ ...SANDBOX, state: "paused" }) };
		const paused = await kantel(["sandbox", "stop", "sbx_test1", "--pause"], { routes });
		expect(paused.code).toBe(0);
		expect(paused.calls[0]?.body).toEqual({ keepMemory: true });
		expect(paused.stdout).toBe("sbx_test1 paused\n");
	});
});

describe("snapshots", () => {
	const SAVED = {
		id: "snap_1",
		accountId: "acc_1",
		kind: "saved",
		name: "checks-warm",
		description: "Warm Turbo cache",
		labels: { "git.base": "9540593c" },
		sandboxId: "sbx_test1",
		sandboxType: "microvm",
		state: "ready",
		memory: false,
		uses: 3,
		createdAt: Date.UTC(2026, 10, 6, 12),
		takenAt: Date.UTC(2026, 10, 6, 9),
	};

	it("saves and takes a snapshot with --label", async () => {
		const routes = { "POST /v1/snapshots": () => SAVED, "POST /v1/sandboxes/sbx_test1/snapshots": () => SAVED };
		const saved = await kantel(
			["snapshot", "save", "sbx_test1", "checks-warm", "--label", "git.base=9540593c", "--label", "node=24"],
			{ routes },
		);
		expect(saved.code).toBe(0);
		expect(saved.calls[0]?.body).toEqual({
			sandboxId: "sbx_test1",
			name: "checks-warm",
			labels: { "git.base": "9540593c", node: "24" },
		});
		const taken = await kantel(["snapshot", "take", "sbx_test1", "--label", "git.base=abc"], { routes });
		expect(taken.calls[0]?.body).toEqual({ labels: { "git.base": "abc" } });
		const wrong = await kantel(["snapshot", "save", "sbx_test1", "x", "--label", "git.base"], { routes });
		expect(wrong.code).toBe(2);
		expect(wrong.calls).toEqual([]);
	});

	it("shows a snapshot by ID or saved name, with its labels and when it was taken and saved", async () => {
		const routes = {
			"GET /v1/snapshots": (call: Call) =>
				call.query.get("cursor") === null
					? { items: [{ ...SAVED, id: "snap_0", name: "other" }], nextCursor: "c2" }
					: { items: [SAVED] },
			"GET /v1/snapshots/snap_1": () => SAVED,
		};
		const byName = await kantel(["snapshot", "info", "checks-warm"], { routes });
		expect(byName.code).toBe(0);
		expect(byName.calls.map((call) => call.path)).toEqual(["/v1/snapshots", "/v1/snapshots", "/v1/snapshots/snap_1"]);
		expect(byName.calls[0]?.query.get("kind")).toBe("saved");
		expect(byName.stdout).toMatch(/^labels\s+git\.base=9540593c$/m);
		expect(byName.stdout).toMatch(/^description\s+Warm Turbo cache$/m);
		expect(byName.stdout).toMatch(/^taken\s+2026-11-06 09:00/m);
		expect(byName.stdout).toMatch(/^saved\s+2026-11-06 12:00/m);
		const byId = await kantel(["snapshot", "info", "snap_1", "--json"], { routes });
		expect(byId.calls.map((call) => call.path)).toEqual(["/v1/snapshots/snap_1"]);
		expect(JSON.parse(byId.stdout).labels).toEqual({ "git.base": "9540593c" });
		// Saved straight from a running sandbox, its state is the save's: one time.
		const now = await kantel(["snapshot", "info", "snap_1"], {
			routes: { "GET /v1/snapshots/snap_1": () => ({ ...SAVED, takenAt: SAVED.createdAt }) },
		});
		expect(now.stdout).not.toMatch(/^taken/m);
		const missing = await kantel(["snapshot", "info", "nope"], {
			routes: { "GET /v1/snapshots": () => ({ items: [] }) },
		});
		expect(missing.code).toBe(1);
		expect(missing.stderr).toContain('there is no snapshot nope, or saved one called "nope"');
		// A saved name may start as an ID does: not found as an ID, it is looked for by name.
		const prefixed = await kantel(["snapshot", "info", "snap_checks"], {
			routes: {
				"GET /v1/snapshots": () => ({ items: [{ ...SAVED, name: "snap_checks" }] }),
				"GET /v1/snapshots/snap_1": () => ({ ...SAVED, name: "snap_checks" }),
			},
		});
		expect(prefixed.code).toBe(0);
		expect(prefixed.calls.map((call) => call.path)).toEqual([
			"/v1/snapshots/snap_checks",
			"/v1/snapshots",
			"/v1/snapshots/snap_1",
		]);
		expect(prefixed.stdout).toMatch(/^name\s+snap_checks$/m);
		// Any other failure of the ID lookup is that failure, not a missing name.
		const failing = await kantel(["snapshot", "info", "snap_1"], {
			routes: { "GET /v1/snapshots/snap_1": () => kantelError(403, "forbidden", "No") },
		});
		expect(failing.code).not.toBe(0);
		expect(failing.calls).toHaveLength(1);
	});
});

describe("hosts", () => {
	const HOST: Host = {
		id: "host_own1",
		name: "tom-box",
		state: "online",
		version: "0.4.0",
		os: "linux",
		arch: "x86_64",
		tiers: ["microvm", "isolate"],
		kvm: true,
		nestedVirtualisation: false,
		capacity: { vcpus: 8, memoryMb: 16_384, diskGb: 200 },
		allocated: { sandboxes: 2, vcpus: 4, memoryMb: 4096, diskGb: 40 },
		labels: { site: "home" },
		accountId: "acc_org",
		joinedAt: Date.now(),
		lastSeenAt: Date.now(),
	};

	it("makes a join token for the account it acts in and prints the command to run on the machine", async () => {
		const routes = {
			"POST /v1/hosts/join-tokens": (call: Call) => ({
				id: "enr_1",
				accountId: (call.body as { account: string }).account,
				token: "kth_secret",
				command: "curl -fsSL https://x/install.sh | sudo sh -s -- --url https://kantel.test --token kth_secret",
				expiresAt: Date.now() + 3_600_000,
			}),
		};
		const enrolled = await kantel(
			["hosts", "add", "tom-box", "--label", "site=home", "--expires", "30", "--account", "acc_org"],
			{ routes },
		);
		expect(enrolled.code).toBe(0);
		expect(enrolled.calls[0]?.body).toEqual({
			account: "acc_org",
			name: "tom-box",
			labels: { site: "home" },
			expiresInMinutes: 30,
		});
		expect(enrolled.stdout).toContain("--token kth_secret");
		expect(enrolled.stdout).toContain("It joins account acc_org");
		// Too short a token's life is refused before calling Kantel.
		const short = await kantel(["hosts", "add", "--expires", "1"], { routes });
		expect(short.code).toBe(2);
		expect(short.calls).toEqual([]);
	});

	it("lists, shows, drains and removes the account's hosts", async () => {
		const routes = {
			"GET /v1/hosts": () => ({ items: [HOST] }),
			"GET /v1/hosts/host_own1": () => HOST,
			"PATCH /v1/hosts/host_own1": (call: Call) => ({
				...HOST,
				state: (call.body as { draining: boolean }).draining ? "draining" : "online",
			}),
			"DELETE /v1/hosts/host_own1": () => ({ ...HOST, state: "revoked" }),
		};
		const listed = await kantel(["hosts", "ls"], { routes });
		expect(listed.stdout).toMatch(/^ID\s+NAME\s+STATE\s+TIERS\s+SANDBOXES/);
		expect(listed.stdout).toContain("host_own1");
		const shown = await kantel(["hosts", "info", "host_own1"], { routes });
		expect(shown.stdout).toContain("acc_org");
		expect(shown.stdout).toContain("site=home");
		const drained = await kantel(["hosts", "drain", "host_own1"], { routes });
		expect(drained.calls[0]?.body).toEqual({ draining: true });
		expect(drained.stdout).toContain("draining");
		const undrained = await kantel(["hosts", "drain", "host_own1", "--off"], { routes });
		expect(undrained.calls[0]?.body).toEqual({ draining: false });
		const removed = await kantel(["hosts", "rm", "host_own1"], { routes });
		expect(removed.calls.map((call) => `${call.method} ${call.path}`)).toEqual(["DELETE /v1/hosts/host_own1"]);
		expect(removed.stdout).toContain("revoked");
		const empty = await kantel(["hosts", "list"], { routes: { "GET /v1/hosts": () => ({ items: [] }) } });
		expect(empty.stdout).toContain("kantel hosts add");
	});

	it("passes on a deployment's refusal while account hosts are off", async () => {
		const routes = {
			"GET /v1/hosts": () =>
				kantelError(501, "not_supported", "Account hosts are off on this deployment (KANTEL_ACCOUNT_HOSTS)"),
		};
		const result = await kantel(["hosts", "list"], { routes });
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("not_supported: Account hosts are off");
	});

	it("keeps `host` for a sandbox's port and points the operators' host commands at kantel-admin", async () => {
		const moved = await kantel(["host", "list"], { routes: {} });
		expect(moved.code).toBe(2);
		expect(moved.stderr).toContain("kantel-admin host list (your own hosts: kantel hosts list)");
		expect(moved.calls).toEqual([]);
	});
});

describe("errors", () => {
	it("prints a Kantel error as kantel: <code>: <message> and exits 1", async () => {
		const routes = { "GET /v1/sandboxes/sbx_gone": () => kantelError(404, "not_found", "No such sandbox") };
		const result = await kantel(["sandbox", "get", "sbx_gone"], { routes });
		expect(result.code).toBe(1);
		expect(result.stderr).toBe("kantel: not_found: No such sandbox\n");
		expect(result.stdout).toBe("");
	});

	it("names why a sandbox can't be placed", async () => {
		const routes = {
			"POST /v1/sandboxes": () =>
				json(
					{
						error: {
							code: "exhausted",
							message: "The account may run 5 sandboxes at once",
							details: { reason: "account_limit" },
						},
					},
					429,
				),
		};
		const result = await kantel(["sandbox", "create"], { routes });
		expect(result.code).toBe(1);
		expect(result.stderr).toBe("kantel: exhausted: The account may run 5 sandboxes at once (reason: account_limit)\n");
	});

	it("tells the caller how to resume a sandbox that isn't running", async () => {
		const notRunning = (code: string, state: string, message: string, stopReason?: string) => () =>
			json(
				{
					error: {
						code: "conflict",
						message,
						details: {
							code,
							sandboxId: "sbx_test1",
							state,
							...(stopReason === undefined ? {} : { stopReason }),
							hint: "Resume it with kantel resume sbx_test1 or POST /v1/sandboxes/sbx_test1/resume, then try again",
						},
					},
				},
				409,
			);
		const stopped = await kantel(["exec", "sbx_test1", "ls"], {
			routes: {
				"POST /v1/sandboxes/sbx_test1/commands": notRunning(
					"sandbox_stopped",
					"stopped",
					"The sandbox is stopped (auto-stop); resume it first",
					"auto-stop",
				),
			},
		});
		expect(stopped.code).toBe(1);
		expect(stopped.stderr).toBe(
			"kantel: conflict: The sandbox is stopped (auto-stop); resume it first\nResume it with: kantel resume sbx_test1\n",
		);

		const starting = await kantel(["exec", "sbx_test1", "ls"], {
			routes: {
				"POST /v1/sandboxes/sbx_test1/commands": notRunning(
					"sandbox_starting",
					"starting",
					"The sandbox is still starting after 60 seconds; send the call again",
				),
			},
		});
		expect(starting.stderr).toContain("It is still starting: run the command again in a moment.");

		// A conflict of another kind prints no hint.
		const other = await kantel(["exec", "sbx_test1", "ls"], {
			routes: { "POST /v1/sandboxes/sbx_test1/commands": () => kantelError(409, "conflict", "Busy") },
		});
		expect(other.stderr).toBe("kantel: conflict: Busy\n");
	});

	it("tells an unauthenticated caller to log in", async () => {
		const routes = { "GET /v1/whoami": () => kantelError(401, "unauthenticated", "A bearer is needed") };
		const result = await kantel(["whoami"], { routes, env: { KANTEL_URL: "https://kantel.test" } });
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("kantel: unauthenticated: A bearer is needed");
		expect(result.stderr).toContain("Sign in with: kantel login");
		expect(result.stderr).not.toContain("npx");
	});

	it("says which Kantel it couldn't reach", async () => {
		const stdout = capture();
		const stderr = capture();
		const code = await run(["whoami"], {
			fetch: async () => {
				throw new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED") });
			},
			env: ENV,
			stdout,
			stderr,
			configDir,
			// Its retries' waits.
			sleep: async () => undefined,
		});
		expect(code).toBe(1);
		expect(stderr.text()).toBe("kantel: couldn't reach Kantel at https://kantel.test: connect ECONNREFUSED\n");
	});
});

describe("config", () => {
	it("normalises the URL to <origin>/v1", () => {
		expect(normaliseUrl("https://kantel.example")).toBe("https://kantel.example/v1");
		expect(normaliseUrl("https://kantel.example/v1/")).toBe("https://kantel.example/v1");
		expect(normaliseUrl("kantel.example")).toBe("https://kantel.example/v1");
		expect(normaliseUrl("localhost:58090")).toBe("http://localhost:58090/v1");
		expect(() => normaliseUrl("ftp://kantel.example")).toThrow();
	});

	it("takes each setting from the flags, then the environment, then the file", () => {
		const file = { url: "https://file.test", apiKey: "ksk_file", account: "acc_file" };
		const env = { KANTEL_URL: "https://env.test", KANTEL_API_KEY: "ksk_env" };
		expect(resolveConfig({}, {}, {})).toEqual({ url: `${DEFAULT_URL}/v1`, apiKey: undefined, account: undefined });
		// With nothing given, the hosted gateway; a caller such as kantel-admin can name another.
		expect(DEFAULT_URL).toBe("https://app.kantel.dev");
		expect(resolveConfig({}, {}, {}, "http://127.0.0.1:58090").url).toBe("http://127.0.0.1:58090/v1");
		expect(resolveConfig({}, {}, file, "http://127.0.0.1:58090").url).toBe("https://file.test/v1");
		expect(resolveConfig({}, {}, file)).toEqual({
			url: "https://file.test/v1",
			apiKey: "ksk_file",
			account: "acc_file",
		});
		expect(resolveConfig({}, env, file)).toEqual({
			url: "https://env.test/v1",
			apiKey: "ksk_env",
			account: "acc_file",
		});
		expect(resolveConfig({ url: "https://flag.test", apiKey: "ksk_flag" }, env, file)).toEqual({
			url: "https://flag.test/v1",
			apiKey: "ksk_flag",
			account: "acc_file",
		});
	});

	it("calls the Kantel and key the flags, the environment or the file name, in that order", async () => {
		await writeFile(join(configDir, "config.json"), JSON.stringify({ url: "https://file.test", apiKey: "ksk_file" }));
		const routes = { "GET /v1/whoami": () => CALLER };
		const fromFile = await kantel(["whoami"], { routes, env: {} });
		expect(fromFile.calls[0]?.url).toBe("https://file.test/v1/whoami");
		expect(fromFile.calls[0]?.authorization).toBe("Bearer ksk_file");
		const env = { KANTEL_URL: "https://env.test/v1", KANTEL_API_KEY: "ksk_env" };
		const fromEnv = await kantel(["whoami"], { routes, env });
		expect(fromEnv.calls[0]?.url).toBe("https://env.test/v1/whoami");
		expect(fromEnv.calls[0]?.authorization).toBe("Bearer ksk_env");
		const fromFlags = await kantel(["--key", "ksk_flag", "whoami", "--url=https://flag.test"], { routes, env });
		expect(fromFlags.calls[0]?.url).toBe("https://flag.test/v1/whoami");
		expect(fromFlags.calls[0]?.authorization).toBe("Bearer ksk_flag");
	});

	it("logs in with a key from stdin, checks it, and saves it readable by its owner only", async () => {
		const result = await kantel(["login", "--key-stdin", "--url", "https://kantel.test"], {
			env: {},
			stdin: input("ksk_piped\n"),
			routes: { "GET /v1/whoami": () => CALLER },
		});
		expect(result.code).toBe(0);
		expect(result.calls[0]?.authorization).toBe("Bearer ksk_piped");
		expect(result.stdout).toContain("Signed in to https://kantel.test");
		expect(result.stdout).not.toContain("ksk_piped");
		const path = join(configDir, "config.json");
		expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ url: "https://kantel.test/v1", apiKey: "ksk_piped" });
		expect((await stat(path)).mode & 0o777).toBe(0o600);
		const after = await kantel(["logout"], { env: {} });
		expect(after.code).toBe(0);
		expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ url: "https://kantel.test/v1" });
	});

	it("won't log in with --key-stdin and nothing on stdin", async () => {
		const result = await kantel(["login", "--key-stdin"], { env: {}, stdin: input("") });
		expect(result.code).toBe(2);
		expect(result.stderr).toContain("no key on stdin");
		expect(result.calls).toEqual([]);
	});
});

describe("agents", () => {
	const SECRET = "ksk_supersecret_5n2p8r";
	/** Kantel's URL and key, with a PATH that has an installed `kantel` on it. */
	let env: { readonly [name: string]: string } = {};
	/** The same with nothing on the PATH. */
	let bare: { readonly [name: string]: string } = {};

	beforeEach(async () => {
		const bin = join(configDir, "bin");
		await mkdir(bin);
		await writeFile(join(bin, "kantel"), "#!/bin/sh\n");
		await chmod(join(bin, "kantel"), 0o755);
		const empty = join(configDir, "empty");
		await mkdir(empty);
		bare = { KANTEL_URL: "https://kantel.example/v1", KANTEL_API_KEY: SECRET, PATH: empty };
		env = { ...bare, PATH: [empty, bin].join(":") };
	});

	it("never prints the real key, only the placeholder, with the resolved URL", async () => {
		for (const argv of [["agents"], ["agents", "claude"], ["agents", "all", "--json"], ["agents", "--key", SECRET]]) {
			const result = await kantel(argv, { env });
			expect(result.code).toBe(0);
			expect(result.stdout).not.toContain(SECRET);
			expect(result.stdout).toContain("$KANTEL_API_KEY");
			expect(result.stdout).toContain("https://kantel.example");
		}
		const claude = await kantel(["agents", "claude"], { env });
		expect(claude.stdout).toContain(claudeSetup("https://kantel.example"));
		expect(claude.stdout).toContain("kantel key create agent --preset agent");
		expect(claude.stdout).not.toContain("codex mcp add");
	});

	it("gives each harness its one line, running the installed kantel rather than npx", () => {
		const url = "https://kantel.example";
		expect(claudeSetup(url)).toBe(
			"claude mcp add kantel -e KANTEL_URL=https://kantel.example -e KANTEL_API_KEY=$KANTEL_API_KEY -- kantel mcp",
		);
		expect(codexSetup(url)).toBe(
			"codex mcp add kantel --env KANTEL_URL=https://kantel.example --env KANTEL_API_KEY=$KANTEL_API_KEY -- kantel mcp",
		);
		expect(codexToml(url)).toContain('command = "kantel"\nargs = ["mcp"]\n');
		expect(codexToml(url)).toContain("\ntool_timeout_sec = 660");
		expect(JSON.parse(mcpServersJson(url))).toMatchObject({
			mcpServers: { kantel: { command: "kantel", args: ["mcp"] } },
		});
	});

	it("prints no npx anywhere, and kantel mcp when kantel is on the PATH", async () => {
		const text = await kantel(["agents"], { env });
		expect(text.stdout).not.toContain("npx");
		expect(text.stdout).toContain("-- kantel mcp");
		expect(text.stdout).not.toContain("isn't on your PATH");
		// Each MCP client's tool timeout, long enough for Kantel's longest wait.
		expect(text.stdout).toContain('"timeout": 660000');
		expect(text.stdout).toContain("tool_timeout_sec = 660 under [mcp_servers.kantel]");
		expect(text.stdout).toContain("at least 660 s");
		const json = JSON.parse((await kantel(["agents", "--json"], { env })).stdout) as {
			readonly mcp: unknown;
			readonly mcpServers: unknown;
			readonly codexToml: string;
		};
		expect(json.mcp).toEqual({ command: "kantel", args: ["mcp"] });
		expect(json.mcpServers).toMatchObject({ mcpServers: { kantel: { command: "kantel", args: ["mcp"] } } });
		expect(JSON.stringify(json)).not.toContain("npx");
	});

	it("starts this kantel by its full path when kantel isn't on the PATH, and says so", async () => {
		const text = await kantel(["agents"], { env: bare });
		expect(text.code).toBe(0);
		expect(text.stdout).toContain("-- /usr/local/bin/node /home/me/.local/bin/kantel mcp");
		expect(text.stdout).toContain("kantel isn't on your PATH");
		const json = JSON.parse((await kantel(["agents", "--json"], { env: bare })).stdout) as {
			readonly mcp: unknown;
			readonly mcpServers: unknown;
			readonly codexToml: string;
		};
		const launch = { command: "/usr/local/bin/node", args: ["/home/me/.local/bin/kantel", "mcp"] };
		expect(json.mcp).toEqual(launch);
		expect(json.mcpServers).toMatchObject({ mcpServers: { kantel: launch } });
		expect(json.codexToml).toContain('command = "/usr/local/bin/node"\nargs = ["/home/me/.local/bin/kantel", "mcp"]');
		// A path with a space is quoted for the shell in the one-liners.
		const spaced = await kantel(["agents", "claude"], {
			env: bare,
			self: ["/opt/my node/node", "/Users/me/Kantel CLI/kantel"],
		});
		expect(spaced.stdout).toContain("-- '/opt/my node/node' '/Users/me/Kantel CLI/kantel' mcp");
		// Not knowing where this CLI is, it stays with the name.
		const unknown = await kantel(["agents", "claude"], { env: bare, self: [] });
		expect(unknown.stdout).toContain("-- kantel mcp");
	});

	it("writes the AGENTS.md block, replacing an old one", async () => {
		const path = join(configDir, "AGENTS.md");
		await writeFile(path, `# Agents\n\nBe kind.\n\n${AGENTS_START}\nold\n${AGENTS_END}\n\nAfter.\n`);
		const result = await kantel(["agents", "--write"], { env });
		expect(result.code).toBe(0);
		const written = await readFile(path, "utf8");
		expect(written.startsWith("# Agents\n\nBe kind.\n\n<!-- kantel:start -->")).toBe(true);
		expect(written.endsWith(`${AGENTS_END}\n\nAfter.\n`)).toBe(true);
		expect(written).not.toContain("\nold\n");
		expect(written.split(AGENTS_START)).toHaveLength(2);
		expect(written).toContain('`kantel exec "$id" -- npm test`');
		expect(written).not.toContain("npx");
		expect(written).not.toContain(SECRET);
	});

	it("adds the block to a file without one, or makes the file", () => {
		expect(upsertAgentsBlock(undefined, "B")).toBe("B\n");
		expect(upsertAgentsBlock("# Agents", "B")).toBe("# Agents\n\nB\n");
		expect(upsertAgentsBlock(`x\n${AGENTS_START}\na\n${AGENTS_END}\ny\n`, `${AGENTS_START}\nb\n${AGENTS_END}`)).toBe(
			`x\n${AGENTS_START}\nb\n${AGENTS_END}\ny\n`,
		);
	});

	it("init writes AGENTS.md, CLAUDE.md and the kantel skill for Claude Code, Codex and pi, with no key", async () => {
		const project = join(configDir, "project");
		await mkdir(project);
		await writeFile(join(project, "CLAUDE.md"), "# Claude\n");
		const result = await kantel(["init"], { env, cwd: project });
		expect(result.code).toBe(0);
		expect(result.stdout).not.toContain("isn't on your PATH");
		const claude = await readFile(join(project, "CLAUDE.md"), "utf8");
		expect(claude.startsWith("# Claude\n\n<!-- kantel:start -->")).toBe(true);
		const agents = await readFile(join(project, "AGENTS.md"), "utf8");
		expect(agents).toContain("`id=$(kantel new --type microvm --json | jq -r .id)`");
		expect(agents).toContain("curl -fsSL https://kantel.dev/cli.sh | sh");
		expect(agents + claude).not.toContain("npx");
		for (const skill of [".claude/skills/kantel/SKILL.md", ".agents/skills/kantel/SKILL.md"]) {
			const text = await readFile(join(project, skill), "utf8");
			expect(text).toMatch(/^---\nname: kantel\ndescription: /);
			expect(text).not.toContain(SECRET);
			expect(text).not.toContain("npx");
		}
		expect(agents + claude).not.toContain(SECRET);
		// Again: the block is replaced, not added twice.
		await kantel(["init"], { env, cwd: project });
		expect((await readFile(join(project, "AGENTS.md"), "utf8")).split(AGENTS_START)).toHaveLength(2);
	});

	it("init says when kantel isn't on the PATH, since what it writes runs kantel by name", async () => {
		const result = await kantel(["init"], { env: bare });
		expect(result.code).toBe(0);
		expect(result.stdout).toContain("kantel isn't on your PATH");
	});

	it("init --global installs only the skill, under the home", async () => {
		const result = await kantel(["init", "--global", "--for", "claude"], { env });
		expect(result.code).toBe(0);
		await expect(stat(join(configDir, "home", ".claude/skills/kantel/SKILL.md"))).resolves.toBeTruthy();
		await expect(stat(join(configDir, "home", ".agents/skills/kantel/SKILL.md"))).rejects.toThrow();
		await expect(stat(join(configDir, "home", "CLAUDE.md"))).rejects.toThrow();
	});
});

describe("login in the browser", () => {
	const STARTED = {
		deviceCode: "kdc_secret",
		userCode: "BCDF-GHJK",
		verificationUrl: "https://kantel.test/device",
		verificationUrlComplete: "https://kantel.test/device?code=BCDF-GHJK",
		intervalSeconds: 2,
		expiresAt: Date.now() + 15 * 60_000,
	};
	const ISSUED = { key: { id: "key_9", name: "kantel on box" }, secret: "ksk_fromdevice" };

	it("shows the code, opens the page, waits for the approval and saves the new key", async () => {
		const polls = [{ state: "pending" }, { state: "approved", issued: ISSUED }];
		const result = await kantel(["login", "--url", "https://kantel.test", "--name", "kantel on box"], {
			env: {},
			tty: true,
			routes: {
				"POST /v1/auth/device": () => STARTED,
				"POST /v1/auth/device/token": () => polls.shift(),
				"GET /v1/whoami": () => CALLER,
			},
		});
		expect(result.code).toBe(0);
		expect(result.stdout).toContain("BCDF-GHJK");
		expect(result.stdout).not.toContain("kdc_secret");
		expect(result.stdout).not.toContain("ksk_fromdevice");
		expect(result.opened).toEqual([STARTED.verificationUrlComplete]);
		expect(result.slept).toEqual([2000]);
		expect(result.calls.map((call) => `${call.method} ${call.path}`)).toEqual([
			"POST /v1/auth/device",
			"POST /v1/auth/device/token",
			"POST /v1/auth/device/token",
			"GET /v1/whoami",
		]);
		expect(result.calls[0]?.authorization).toBeNull();
		expect(result.calls[0]?.body).toEqual({ clientName: "kantel on box", personal: true });
		expect(result.calls[1]?.body).toEqual({ deviceCode: "kdc_secret" });
		expect(result.calls[3]?.authorization).toBe("Bearer ksk_fromdevice");
		const saved = JSON.parse(await readFile(join(configDir, "config.json"), "utf8")) as { apiKey?: string };
		expect(saved.apiKey).toBe("ksk_fromdevice");
		await expect(stat(join(configDir, "login-pending.json"))).rejects.toThrow();
	});

	it("with no terminal prints the code and stops; login --wait carries on with the same code", async () => {
		const routes = {
			"POST /v1/auth/device": () => STARTED,
			"POST /v1/auth/device/token": () => ({ state: "denied" }),
		};
		const first = await kantel(["login", "--url", "https://kantel.test"], { env: {}, routes });
		expect(first.code).toBe(0);
		expect(first.stderr).toContain(STARTED.verificationUrlComplete);
		// With the --url it was given: --wait alone would ask the saved or default URL, which doesn't know the code.
		expect(first.stderr).toContain("Then run: kantel login --wait --url https://kantel.test");
		expect(first.opened).toEqual([]);
		const pending = join(configDir, "login-pending.json");
		expect((await stat(pending)).mode & 0o777).toBe(0o600);
		const waited = await kantel(["login", "--wait", "--url", "https://kantel.test"], { env: {}, routes });
		expect(waited.calls.map((call) => `${call.method} ${call.path}`)).toEqual(["POST /v1/auth/device/token"]);
		expect(waited.code).toBe(1);
		expect(waited.stderr).toContain("the sign-in was denied in the browser");
		await expect(stat(pending)).rejects.toThrow();
	});

	const TOKEN = {
		token: { id: "pat_1", name: "kantel on box", prefix: "kpt_from", createdAt: 1, expiresAt: Date.now() + 86_400_000 },
		secret: "kpt_fromdevice",
	};
	const TOKEN_CALLER: Caller = {
		user: { id: "usr_1", name: "Tom", email: "tom@example.com" },
		personalToken: { id: "pat_1", name: "kantel on box", expiresAt: TOKEN.token.expiresAt },
		accountId: "acc_p_1",
		accounts: [
			{ id: "acc_p_1", kind: "personal", name: "Tom", role: "owner", defaultVisibility: "private", createdAt: 1 },
			{
				id: "acc_org",
				kind: "organisation",
				name: "Acme",
				role: "member",
				defaultVisibility: "organisation",
				createdAt: 2,
			},
		],
		superAdmin: false,
		mode: "hosted",
	};

	it("asks for a personal token, which acts in every account, and saves it", async () => {
		const result = await kantel(["login", "--url", "https://kantel.test"], {
			env: {},
			tty: true,
			routes: {
				"POST /v1/auth/device": () => STARTED,
				"POST /v1/auth/device/token": () => ({ state: "approved", token: TOKEN }),
				"GET /v1/whoami": () => TOKEN_CALLER,
			},
		});
		expect(result.code).toBe(0);
		expect(result.calls[0]?.body).toMatchObject({ personal: true });
		expect(result.stdout).toContain("with the personal token kantel on box for all your accounts");
		expect(result.stdout).toContain("kantel org use picks another");
		expect(result.stdout).not.toContain("kpt_fromdevice");
		const saved = JSON.parse(await readFile(join(configDir, "config.json"), "utf8")) as { apiKey?: string };
		expect(saved.apiKey).toBe("kpt_fromdevice");
	});

	it("asks a Kantel from before personal tokens for an API key, as it always did", async () => {
		const result = await kantel(["login", "--url", "https://kantel.test", "--wait"], {
			env: {},
			routes: {
				"POST /v1/auth/device": (call) =>
					(call.body as { personal?: boolean }).personal === true
						? kantelError(400, "invalid", "body/personal is not allowed")
						: STARTED,
				"POST /v1/auth/device/token": () => ({ state: "approved", issued: ISSUED }),
				"GET /v1/whoami": () => CALLER,
			},
		});
		expect(result.code).toBe(0);
		expect(result.calls.filter((call) => call.path === "/v1/auth/device").map((call) => call.body)).toEqual([
			{ clientName: expect.any(String), personal: true },
			{ clientName: expect.any(String) },
		]);
		const saved = JSON.parse(await readFile(join(configDir, "config.json"), "utf8")) as { apiKey?: string };
		expect(saved.apiKey).toBe("ksk_fromdevice");
	});

	it("asks for an API key in one account with --account-key", async () => {
		const result = await kantel(["login", "--url", "https://kantel.test", "--wait", "--account-key"], {
			env: {},
			routes: {
				"POST /v1/auth/device": () => STARTED,
				"POST /v1/auth/device/token": () => ({ state: "approved", issued: ISSUED }),
				"GET /v1/whoami": () => CALLER,
			},
		});
		expect(result.code).toBe(0);
		expect(result.calls[0]?.body).toEqual({ clientName: expect.any(String) });
	});

	it("carries on a kept sign-in only for the same kind: --account-key never collects a personal token", async () => {
		const started: Call[] = [];
		const routes = {
			"POST /v1/auth/device": (call: Call) => {
				started.push(call);
				return STARTED;
			},
			"POST /v1/auth/device/token": () => ({ state: "approved", issued: ISSUED }),
			"GET /v1/whoami": () => CALLER,
		};
		// A plain login with no terminal keeps a personal sign-in waiting.
		await kantel(["login", "--url", "https://kantel.test"], {
			env: {},
			routes: { "POST /v1/auth/device": () => STARTED },
		});
		const keyed = await kantel(["login", "--url", "https://kantel.test", "--account-key"], { env: {}, routes });
		// It starts its own, and says to wait with --account-key.
		expect(started.map((call) => call.body)).toEqual([{ clientName: expect.any(String) }]);
		expect(keyed.stderr).toContain("Then run: kantel login --wait --account-key --url https://kantel.test");
		// And --wait --account-key carries that one on.
		const waited = await kantel(["login", "--url", "https://kantel.test", "--account-key", "--wait"], {
			env: {},
			routes,
		});
		expect(waited.code).toBe(0);
		expect(started).toHaveLength(1);
	});

	it("revokes the personal token it saved when you log out, or sign in again", async () => {
		await writeFile(
			join(configDir, "config.json"),
			JSON.stringify({ url: "https://kantel.test/v1", apiKey: "kpt_old" }),
		);
		const routes = {
			"GET /v1/whoami": () => TOKEN_CALLER,
			"DELETE /v1/personal-tokens/pat_1": () => ({ ...TOKEN.token, revokedAt: 2 }),
		};
		const out = await kantel(["logout"], { env: {}, routes });
		expect(out.code).toBe(0);
		expect(out.stdout).toContain("Revoked the saved personal token");
		expect(out.calls.map((call) => `${call.method} ${call.path} ${call.authorization}`)).toEqual([
			"GET /v1/whoami Bearer kpt_old",
			"DELETE /v1/personal-tokens/pat_1 Bearer kpt_old",
		]);
		const saved = JSON.parse(await readFile(join(configDir, "config.json"), "utf8")) as { apiKey?: string };
		expect(saved.apiKey).toBeUndefined();

		await writeFile(
			join(configDir, "config.json"),
			JSON.stringify({ url: "https://kantel.test/v1", apiKey: "kpt_old" }),
		);
		const again = await kantel(["login", "--key-stdin"], {
			env: {},
			stdin: input("kpt_new"),
			routes,
		});
		expect(again.code).toBe(0);
		expect(again.calls.some((call) => call.method === "DELETE" && call.authorization === "Bearer kpt_old")).toBe(true);

		// Signing in to another Kantel revokes the old token on the one it came from, and sends it nowhere else.
		await writeFile(
			join(configDir, "config.json"),
			JSON.stringify({ url: "https://kantel.test/v1", apiKey: "kpt_old" }),
		);
		const elsewhere = await kantel(["login", "--key-stdin", "--url", "https://other.test"], {
			env: {},
			stdin: input("kpt_new"),
			routes,
		});
		expect(elsewhere.code).toBe(0);
		const sentOld = elsewhere.calls.filter((call) => call.authorization === "Bearer kpt_old");
		expect(sentOld.map((call) => `${call.method} ${new URL(call.url).host}`)).toEqual([
			"GET kantel.test",
			"DELETE kantel.test",
		]);
	});

	it("with --json prints the code as JSON for an agent", async () => {
		const result = await kantel(["login", "--json", "--url", "https://kantel.test"], {
			env: {},
			routes: { "POST /v1/auth/device": () => STARTED },
		});
		expect(JSON.parse(result.stdout)).toEqual({
			event: "login_pending",
			url: STARTED.verificationUrlComplete,
			code: "BCDF-GHJK",
			expiresAt: STARTED.expiresAt,
		});
	});
});

describe("accounts and organisations", () => {
	const PERSONAL = {
		id: "acc_p_1",
		kind: "personal",
		name: "Tom",
		role: "owner",
		defaultVisibility: "private",
		createdAt: 1,
	} as const;
	const ACME = {
		id: "acc_org",
		kind: "organisation",
		name: "Acme",
		role: "admin",
		defaultVisibility: "organisation",
		personalTokens: "allowed",
		createdAt: 2,
	} as const;
	const ME: Caller = {
		user: { id: "usr_1", name: "Tom", email: "tom@example.com" },
		personalToken: { id: "pat_1", name: "laptop", expiresAt: Date.now() + 86_400_000 },
		accountId: PERSONAL.id,
		accounts: [PERSONAL, ACME],
		superAdmin: false,
		mode: "hosted",
	};
	const base = {
		"GET /v1/whoami": () => ME,
		"GET /v1/accounts": () => ({ items: [PERSONAL, ACME] }),
		"GET /v1/accounts/acc_org": () => ACME,
		"GET /v1/accounts/acc_p_1": () => PERSONAL,
	};

	it("org use saves the account commands act in, by name, and --account takes a name for one command", async () => {
		await writeFile(join(configDir, "config.json"), JSON.stringify({ url: "https://kantel.test/v1", apiKey: "kpt_x" }));
		const used = await kantel(["org", "use", "acme"], { env: {}, routes: base });
		expect(used.code).toBe(0);
		expect(used.stdout).toContain("Commands act in Acme (acc_org) from now on.");
		const saved = JSON.parse(await readFile(join(configDir, "config.json"), "utf8")) as { account?: string };
		expect(saved).toMatchObject({ apiKey: "kpt_x", account: "acc_org" });

		const routes = { ...base, "GET /v1/sandboxes": () => ({ items: [] }) };
		const listed = await kantel(["org", "list"], { env: {}, routes });
		expect(listed.stdout).toMatch(/\*\s+acc_org/);
		const there = await kantel(["list"], { env: {}, routes });
		expect(there.calls.at(-1)?.query.get("account")).toBe("acc_org");
		const personal = await kantel(["list", "--account", "personal"], { env: {}, routes });
		expect(personal.calls.at(-1)?.query.get("account")).toBe("acc_p_1");
		const unknown = await kantel(["list", "--account", "Nope"], { env: {}, routes });
		expect(unknown.code).toBe(1);
		expect(unknown.stderr).toContain('you have no account called "Nope"');

		const cleared = await kantel(["org", "use", "--clear"], { env: {}, routes: base });
		expect(cleared.code).toBe(0);
		const after = JSON.parse(await readFile(join(configDir, "config.json"), "utf8")) as { account?: string };
		expect(after.account).toBeUndefined();
	});

	it("looks up the account's name only for a command that acts in it, so one you can't reach stops nothing else", async () => {
		const env = { ...ENV, KANTEL_ACCOUNT: "Gone" };
		const routes = {
			...base,
			"GET /v1/sandboxes": () => ({ items: [] }),
			"GET /v1/personal-tokens": () => ({ items: [] }),
		};
		expect((await kantel(["list", "--every-account"], { env, routes })).code).toBe(0);
		expect((await kantel(["token", "list"], { env, routes })).code).toBe(0);
		expect((await kantel(["whoami"], { env, routes })).code).toBe(0);
		const listed = await kantel(["org", "list"], { env, routes });
		expect(listed.code).toBe(0);
		expect(listed.stdout).toContain("kantel acts in Gone, which you can't reach");
		expect((await kantel(["org", "use", "personal"], { env, routes })).code).toBe(0);
		// A command that acts in it says why it can't.
		const there = await kantel(["list"], { env, routes });
		expect(there.code).toBe(1);
		expect(there.stderr).toContain('you have no account called "Gone"');
	});

	it("list --every-account lists each account's sandboxes with the account they're in", async () => {
		const result = await kantel(["list", "--every-account", "--mine"], {
			routes: {
				...base,
				"GET /v1/sandboxes": (call) =>
					call.query.get("account") === "acc_org"
						? { items: [{ ...SANDBOX, id: "sbx_org", accountId: "acc_org" }] }
						: { items: [{ ...SANDBOX, accountId: "acc_p_1" }] },
			},
		});
		expect(result.code).toBe(0);
		const listCalls = result.calls.filter((call) => call.path === "/v1/sandboxes");
		expect(listCalls.map((call) => [call.query.get("account"), call.query.get("mine")])).toEqual([
			["acc_p_1", "true"],
			["acc_org", "true"],
		]);
		expect(result.stdout).toMatch(/^ACCOUNT\s+ID/);
		expect(result.stdout).toMatch(/personal\s+sbx_test1/);
		expect(result.stdout).toMatch(/Acme\s+sbx_org/);
	});

	it("manages the organisation's settings, members and invites", async () => {
		const env = { ...ENV, KANTEL_ACCOUNT: "Acme" };
		const routes = {
			...base,
			"PATCH /v1/accounts/acc_org": (call: Call) => ({ ...ACME, ...(call.body as object) }),
			"GET /v1/accounts/acc_org/members": () => ({
				items: [
					{ userId: "usr_1", name: "Tom", email: "tom@example.com", role: "admin", joinedAt: 1 },
					{ userId: "usr_2", name: "Ann", email: "ann@example.com", role: "member", joinedAt: 2 },
				],
			}),
			"PATCH /v1/accounts/acc_org/members/usr_2": () => ({
				userId: "usr_2",
				name: "Ann",
				role: "admin",
				joinedAt: 2,
			}),
			"DELETE /v1/accounts/acc_org/members/usr_2": () => undefined,
			"POST /v1/accounts/acc_org/invites": () => ({
				id: "inv_1",
				accountId: "acc_org",
				role: "member",
				email: "bob@example.com",
				code: "kji_code",
				emailed: true,
				expiresAt: Date.now() + 3_600_000,
				createdAt: 1,
			}),
		};
		const set = await kantel(["org", "set", "--personal-tokens", "blocked"], { env, routes });
		expect(set.code).toBe(0);
		expect(set.calls.at(-1)?.body).toEqual({ personalTokens: "blocked" });
		expect(set.stdout).toMatch(/personal tokens\s+blocked/);
		expect((await kantel(["org", "set"], { env, routes })).code).toBe(2);

		const members = await kantel(["member", "list"], { env, routes });
		expect(members.stdout).toMatch(/usr_2\s+Ann\s+ann@example.com\s+member/);
		const promoted = await kantel(["member", "role", "ann@example.com", "admin"], { env, routes });
		expect(promoted.code).toBe(0);
		expect(promoted.calls.at(-1)?.body).toEqual({ role: "admin" });
		expect(promoted.stdout).toBe("Ann is an admin of Acme.\n");
		const removed = await kantel(["member", "rm", "usr_2"], { env, routes });
		expect(removed.calls.at(-1)?.method).toBe("DELETE");

		const invited = await kantel(["invite", "create", "--email", "bob@example.com"], { env, routes });
		expect(invited.calls.at(-1)?.body).toEqual({ email: "bob@example.com" });
		expect(invited.stdout).toContain("kantel org join kji_code");
		expect(invited.stdout).toContain("Kantel emailed them a link to join.");

		// Leaving and deleting need --yes, and say how to run it.
		const leave = await kantel(["org", "leave"], { env, routes });
		expect(leave.code).toBe(2);
		expect(leave.stderr).toContain("kantel org leave --account acc_org --yes");
	});

	it("refuses an organisation's commands in a personal account, saying how to pick one", async () => {
		const result = await kantel(["member", "list"], { routes: base });
		expect(result.code).toBe(2);
		expect(result.stderr).toContain("kantel org use <name>");
	});

	it("makes, lists and revokes personal tokens", async () => {
		const routes = {
			...base,
			"POST /v1/personal-tokens": (call: Call) => ({
				token: {
					id: "pat_2",
					name: "ci",
					prefix: "kpt_abcd",
					createdAt: 1,
					expiresAt: Date.now() + 86_400_000,
					...(call.body as object),
				},
				secret: "kpt_secret",
			}),
			"GET /v1/personal-tokens": () => ({
				items: [
					{
						id: "pat_2",
						name: "ci",
						prefix: "kpt_abcd",
						accounts: ["acc_org"],
						createdAt: 1,
						expiresAt: Date.now() + 86_400_000,
					},
				],
			}),
			"DELETE /v1/personal-tokens/pat_2": () => ({
				id: "pat_2",
				name: "ci",
				prefix: "kpt_abcd",
				createdAt: 1,
				expiresAt: 2,
				revokedAt: 3,
			}),
		};
		const made = await kantel(["token", "create", "ci", "--only", "Acme", "--preset", "read-only"], { routes });
		expect(made.code).toBe(0);
		expect(made.calls.at(-1)?.body).toEqual({ name: "ci", preset: "read-only", accounts: ["acc_org"] });
		expect(made.stdout).toContain("kpt_secret");
		const listed = await kantel(["token", "list"], { routes });
		expect(listed.stdout).toMatch(/pat_2\s+ci\s+active\s+as your role allows\s+acc_org/);
		const revoked = await kantel(["token", "revoke", "pat_2"], { routes });
		expect(revoked.stdout).toBe("Revoked pat_2 (ci).\n");
	});
});

describe("copying files", () => {
	type Written = { path: string; content: string; encoding?: string; mode?: string };

	it("push sends a directory's files (not .git), as text or base64, keeping the executable bit", async () => {
		const dir = join(configDir, "app");
		await mkdir(join(dir, "src"), { recursive: true });
		await mkdir(join(dir, ".git"));
		await writeFile(join(dir, ".git", "HEAD"), "ref");
		await writeFile(join(dir, "src", "a.ts"), "export {};\n");
		await writeFile(join(dir, "logo.bin"), Buffer.from([0xff, 0x00, 0xfe]));
		await writeFile(join(dir, "run.sh"), "#!/bin/sh\n");
		await chmod(join(dir, "run.sh"), 0o755);
		const written: Written[] = [];
		const result = await kantel(["push", "sbx_test1", "app"], {
			configDir: join(configDir, "kantel"),
			routes: {
				"GET /v1/sandboxes/sbx_test1": () => SANDBOX,
				"PUT /v1/sandboxes/sbx_test1/files": (call) => {
					written.push(call.body as Written);
					return { path: (call.body as Written).path, size: 1 };
				},
			},
		});
		expect(result.code).toBe(0);
		expect(result.stdout).toContain("Pushed 3 files");
		// An isolate keeps its files in /workspace, so that's where a relative destination lands.
		expect(result.stdout).toContain("to /workspace/app.");
		const byPath = Object.fromEntries(written.map((file) => [file.path, file]));
		expect(Object.keys(byPath).sort()).toEqual(["app/logo.bin", "app/run.sh", "app/src/a.ts"]);
		expect(byPath["app/src/a.ts"]).toEqual({ path: "app/src/a.ts", content: "export {};\n", encoding: "utf8" });
		expect(byPath["app/logo.bin"]).toMatchObject({ encoding: "base64", content: "/wD+" });
		expect(byPath["app/run.sh"]?.mode).toBe("0755");
	});

	it("push sends a microVM one gzipped tar in parts, which one command extracts and removes", async () => {
		const dir = join(configDir, "app");
		const long = `${"deep/".repeat(30)}file.txt`;
		await mkdir(join(dir, "src"), { recursive: true });
		await mkdir(join(dir, long, ".."), { recursive: true });
		await writeFile(join(dir, "src", "a.ts"), "export {};\n");
		await writeFile(join(dir, long), "long name\n");
		await writeFile(join(dir, "run.sh"), "#!/bin/sh\n");
		await chmod(join(dir, "run.sh"), 0o755);
		// Incompressible, so the archive is cut into more than one part.
		const big = Buffer.from(Array.from({ length: 2 * 1024 * 1024 }, () => Math.floor(Math.random() * 256)));
		await writeFile(join(dir, "big.bin"), big);
		const parts: Written[] = [];
		const commands: string[] = [];
		const result = await kantel(["push", "sbx_test1", "app"], {
			configDir: join(configDir, "kantel"),
			routes: {
				"GET /v1/sandboxes/sbx_test1": () => ({ ...SANDBOX, type: "microvm" }),
				"PUT /v1/sandboxes/sbx_test1/files": (call) => {
					parts.push(call.body as Written);
					return { path: (call.body as Written).path, size: 1 };
				},
				"POST /v1/sandboxes/sbx_test1/commands": (call) => {
					commands.push((call.body as { command: string }).command);
					return command({ exitCode: 0 });
				},
			},
		});
		expect(result.code).toBe(0);
		expect(result.stdout).toContain("Pushed 4 files");
		expect(result.stdout).toContain("to /home/user/app.");
		expect(parts.length).toBeGreaterThan(1);
		const names = parts.map((part) => part.path);
		expect(names.every((name) => /^\/tmp\/\.kantel-push-[0-9a-f]{12}-\d{6}$/.test(name))).toBe(true);
		expect([...names].sort()).toEqual(names.map((_, i) => names[0]?.replace(/\d{6}$/, String(i).padStart(6, "0"))));
		const prefix = names[0]?.replace(/-\d{6}$/, "");
		// It checks the destination, extracts into it where the files API would put it, and removes the parts.
		const stage = `/home/user/app/.kantel-push-${prefix?.slice(-12)}`;
		const id = prefix?.slice(-12);
		const place =
			'top=$0; id=$1; shift; for d; do mkdir -p "$top/$d" && t="$top/$d/.kantel-in-$id" && mkdir "$t" && { ' +
			'find "$d" -maxdepth 1 ! -type d -print0 | xargs -0 -r mv -f -t "$t" && ' +
			'find "$t" -mindepth 1 -maxdepth 1 -print0 | xargs -0 -r mv -f -t "$top/$d"; s=$?; rm -rf "$t"; [ $s -eq 0 ]; } || exit 1; done';
		expect(commands).toEqual([
			"mkdir -p /home/user/app && test -w /home/user/app && test -w /tmp && command -v tar >/dev/null && mv --help 2>&1 | grep -q -- --target-directory",
			`umask 022 && mkdir ${stage} && cat ${prefix}-* | tar -xzf - -C ${stage} --no-same-owner --same-permissions && ` +
				`(cd ${stage} && find . -type d -exec sh -c '${place}' /home/user/app ${id} {} +); s=$?; rm -rf ${stage}; exit $s`,
			`rm -f ${prefix}-*; true`,
		]);
		// The parts, joined in order, are a tar that tar itself extracts to the same tree.
		const archive = Buffer.concat(
			[...parts].sort((a, b) => a.path.localeCompare(b.path)).map((part) => Buffer.from(part.content, "base64")),
		);
		const out = join(configDir, "out");
		await mkdir(out);
		execFileSync("tar", ["-xzf", "-", "-C", out], { input: archive });
		expect(await readFile(join(out, "src", "a.ts"), "utf8")).toBe("export {};\n");
		expect(await readFile(join(out, long), "utf8")).toBe("long name\n");
		expect((await readFile(join(out, "big.bin"))).equals(big)).toBe(true);
		expect((await stat(join(out, "run.sh"))).mode & 0o777).toBe(0o755);
		expect((await stat(join(out, "src", "a.ts"))).mode & 0o111).toBe(0);
	});

	/** Pushes app/ (one small file) into a microVM whose routes `overrides` change, answering what it did. */
	async function pushedToMicrovm(overrides: Record<string, (call: { body: unknown }) => unknown>) {
		const dir = join(configDir, "app");
		await mkdir(dir, { recursive: true });
		await writeFile(join(dir, "a.ts"), "export {};\n");
		const written: string[] = [];
		const commands: string[] = [];
		const result = await kantel(["push", "sbx_test1", "app"], {
			configDir: join(configDir, "kantel"),
			routes: {
				"GET /v1/sandboxes/sbx_test1": () => ({ ...SANDBOX, type: "microvm" }),
				"PUT /v1/sandboxes/sbx_test1/files": (call) => {
					written.push((call.body as Written).path);
					return { path: (call.body as Written).path, size: 1 };
				},
				"POST /v1/sandboxes/sbx_test1/commands": (call) => {
					commands.push((call.body as { command: string }).command);
					return command({ exitCode: 0 });
				},
				...overrides,
			},
		});
		return { ...result, written, commands };
	}

	it("push goes file by file when the key can't read the sandbox, or the destination isn't the user's", async () => {
		const unreadable = await pushedToMicrovm({
			"GET /v1/sandboxes/sbx_test1": () => kantelError(403, "forbidden", "This key can't read sandboxes"),
		});
		expect(unreadable.code).toBe(0);
		expect(unreadable.written).toEqual(["app/a.ts"]);
		expect(unreadable.commands).toEqual([]);
		const rootOwned = await pushedToMicrovm({
			"POST /v1/sandboxes/sbx_test1/commands": () => command({ exitCode: 1, stderr: "mkdir: Permission denied" }),
		});
		expect(rootOwned.code).toBe(0);
		expect(rootOwned.written).toEqual(["app/a.ts"]);
	});

	it("push falls back to file by file when the archive won't extract, and removes the parts either way", async () => {
		const commands: string[] = [];
		const result = await pushedToMicrovm({
			"POST /v1/sandboxes/sbx_test1/commands": (call) => {
				const line = (call.body as { command: string }).command;
				commands.push(line);
				return line.includes("tar -xzf")
					? command({ exitCode: 2, stderr: "tar: apps: Cannot mkdir: Permission denied" })
					: command({ exitCode: 0 });
			},
		});
		expect(result.code).toBe(0);
		expect(result.stderr).toContain("couldn't be extracted");
		expect(result.stderr).toContain("sending file by file");
		expect(result.written.filter((path) => path === "app/a.ts")).toHaveLength(1);
		expect(commands.at(-1)).toMatch(
			/^rm -f \/tmp\/\.kantel-push-([0-9a-f]{12})-\*; rm -rf \/home\/user\/app\/\.kantel-push-\1; find -L \/home\/user\/app -name \.kantel-in-\1 /,
		);
	});

	it("push extracts where the files API would write, a `..` in the destination cleaned as text first", async () => {
		for (const [to, where] of [
			["/srv/link/../app", "/srv/app"],
			["work/../app/", "/home/user/app"],
		] as const) {
			const dir = join(configDir, "app");
			await mkdir(dir, { recursive: true });
			await writeFile(join(dir, "a.ts"), "export {};\n");
			const commands: string[] = [];
			const result = await kantel(["push", "sbx_test1", "app", "--to", to], {
				configDir: join(configDir, "kantel"),
				routes: {
					"GET /v1/sandboxes/sbx_test1": () => ({ ...SANDBOX, type: "microvm" }),
					"PUT /v1/sandboxes/sbx_test1/files": (call) => ({ path: (call.body as Written).path, size: 1 }),
					"POST /v1/sandboxes/sbx_test1/commands": (call) => {
						commands.push((call.body as { command: string }).command);
						return command({ exitCode: 0 });
					},
				},
			});
			expect(result.code).toBe(0);
			expect(commands[0]).toContain(`mkdir -p ${where} && test -w ${where}`);
			expect(commands[1]).toContain(`-C ${where}/.kantel-push-`);
			expect(commands[1]).toMatch(new RegExp(`' ${where} [0-9a-f]{12} \\{\\} \\+`));
			expect(commands.join("\n")).not.toContain("..");
		}
	});

	it("push removes the parts it sent when sending one fails", async () => {
		let writes = 0;
		const result = await pushedToMicrovm({
			"PUT /v1/sandboxes/sbx_test1/files": () => {
				writes++;
				return kantelError(507, "exhausted", "No space left on the sandbox's disk");
			},
		});
		expect(result.code).not.toBe(0);
		expect(writes).toBeGreaterThan(0);
		expect(result.commands.at(-1)).toMatch(
			/^rm -f \/tmp\/\.kantel-push-([0-9a-f]{12})-\*; rm -rf \/home\/user\/app\/\.kantel-push-\1; find -L \/home\/user\/app -name \.kantel-in-\1 /,
		);
	});

	/** Pushes with `args`, answering the paths it wrote. */
	async function pushed(args: readonly string[], options: KantelOptions = {}) {
		const written: string[] = [];
		const result = await kantel(["push", "sbx_test1", ...args], {
			configDir: join(configDir, "kantel"),
			...options,
			routes: {
				"GET /v1/sandboxes/sbx_test1": () => SANDBOX,
				"PUT /v1/sandboxes/sbx_test1/files": (call) => {
					written.push((call.body as Written).path);
					return { path: (call.body as Written).path, size: 1 };
				},
			},
		});
		return { ...result, written: written.sort() };
	}

	/** Writes each file under `dir`, making its directories. */
	async function files(dir: string, paths: readonly string[]): Promise<void> {
		for (const path of paths) {
			await mkdir(join(dir, path, ".."), { recursive: true });
			await writeFile(join(dir, path), `${path}\n`);
		}
	}

	it("push leaves credentials, agents' sign-ins and .env files behind, naming each", async () => {
		const dir = join(configDir, "app");
		await files(dir, [
			"src/a.ts",
			".env",
			".env.local",
			".env.example",
			".npmrc",
			"deep/.ssh/id_ed25519",
			"deep/.aws/credentials",
			".docker/config.json",
			".docker/daemon.json",
			".claude/settings.json",
			"pkg/.netrc",
			"loud/.SSH/id_rsa",
		]);
		const result = await pushed(["app"]);
		expect(result.code).toBe(0);
		expect(result.written).toEqual(["app/.docker/daemon.json", "app/.env.example", "app/src/a.ts"]);
		for (const line of [
			"kantel: left out .claude (an agent's sign-in and settings)",
			"kantel: left out .docker/config.json (credentials)",
			"kantel: left out .env (an environment file)",
			"kantel: left out .env.local (an environment file)",
			"kantel: left out .npmrc (it can hold a registry token)",
			"kantel: left out deep/.aws (credentials)",
			"kantel: left out deep/.ssh (credentials)",
			"kantel: left out pkg/.netrc (credentials)",
			"kantel: left out loud/.SSH (credentials)",
			"kantel: --no-default-excludes sends",
		]) {
			expect(result.stderr).toContain(line);
		}

		const all = await pushed(["app", "--no-default-excludes"]);
		expect(all.code).toBe(0);
		expect(all.written).toContain("app/deep/.ssh/id_ed25519");
		expect(all.written).toContain("app/.env");
		expect(all.stderr).not.toContain("left out");
	});

	it("push in git sends tracked agent settings and .env, never credentials or links out of the tree", async () => {
		const dir = join(configDir, "repo");
		await files(dir, [
			".claude/settings.json",
			".claude/settings.local.json",
			".env",
			".env.local",
			".ssh/config",
			"a.ts",
		]);
		await files(join(configDir, "elsewhere"), ["x"]);
		await symlink(join(configDir, "elsewhere", "x"), join(dir, "x-link"));
		await symlink(join(dir, ".ssh", "config"), join(dir, "ssh-link"));
		await symlink(join(dir, ".env.local"), join(dir, "env-link"));
		await symlink(join(dir, "a.ts"), join(dir, "a-link.ts"));
		const inRepo = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
		inRepo("init", "-q");
		inRepo(
			"add",
			"a.ts",
			".claude/settings.json",
			".env",
			".ssh/config",
			"x-link",
			"ssh-link",
			"env-link",
			"a-link.ts",
		);
		const result = await pushed(["repo"]);
		expect(result.code).toBe(0);
		expect(result.written).toEqual(["repo/.claude/settings.json", "repo/.env", "repo/a-link.ts", "repo/a.ts"]);
		expect(result.stderr).toContain("kantel: left out .claude/settings.local.json (an agent's sign-in and settings)");
		expect(result.stderr).toContain("kantel: left out .ssh (credentials)");
		expect(result.stderr).toContain("kantel: left out x-link (a link to outside the directory)");
		expect(result.stderr).toContain("kantel: left out ssh-link (a link to .ssh, credentials)");
		// Git tracks the link, not the untracked file it points to.
		expect(result.stderr).toContain("kantel: left out env-link (a link to .env.local, an environment file)");

		// A directory in the repository named like one push leaves out is pushed by its tracked files.
		const claude = await pushed(["repo/.claude"]);
		expect(claude.code).toBe(0);
		expect(claude.written).toEqual([".claude/settings.json"]);
		expect(claude.stderr).toContain("kantel: left out settings.local.json (an agent's sign-in and settings)");

		// A link out of the tree stays here even for someone who means the rest.
		const all = await pushed(["repo", "--no-default-excludes"]);
		expect(all.written).toContain("repo/.ssh/config");
		expect(all.written).not.toContain("repo/x-link");
	});

	it("push refuses the home directory, or one holding it or Kantel's config, without --allow-home", async () => {
		await files(join(configDir, "home"), ["notes.txt", ".ssh/id_ed25519"]);
		const home = await pushed(["home"]);
		expect(home.code).toBe(1);
		expect(home.stderr).toContain("is your home directory: push a project directory, or add --allow-home");
		expect(home.written).toEqual([]);
		const above = await pushed(["."]);
		expect(above.code).toBe(1);
		expect(above.stderr).toContain("holds your home directory");

		const allowed = await pushed(["home", "--allow-home"]);
		expect(allowed.code).toBe(0);
		expect(allowed.written).toEqual(["home/notes.txt"]);

		const tree = join(configDir, "tree");
		const config = join(tree, ".config", "kantel");
		await files(tree, ["a.txt", ".config/other.json"]);
		await files(config, ["ssh/known_hosts"]);
		await writeFile(join(config, "config.json"), "{}\n");
		const holding = await pushed(["tree"], { configDir: config });
		expect(holding.code).toBe(1);
		expect(holding.stderr).toContain("holds Kantel's config directory");
		const rest = await pushed(["tree", "--allow-home", "--no-default-excludes"], { configDir: config });
		expect(rest.code).toBe(0);
		expect(rest.written).toEqual(["tree/.config/other.json", "tree/a.txt"]);
		expect(rest.stderr).toContain("kantel: left out .config/kantel (Kantel's config, with your API key)");
		const inside = await pushed(["tree/.config/kantel", "--allow-home", "--no-default-excludes"], {
			configDir: config,
		});
		expect(inside.code).toBe(1);
		expect(inside.stderr).toContain("is in Kantel's config directory");
		expect(inside.written).toEqual([]);
	});

	it("push refuses a directory inside one it leaves out, and keeps a root's own name in mind", async () => {
		await files(join(configDir, "elsewhere"), [
			".ssh/id_ed25519",
			".ssh/keys/old",
			".docker/config.json",
			".docker/a.json",
		]);
		for (const dir of ["elsewhere/.ssh", "elsewhere/.ssh/keys"]) {
			const refused = await pushed([dir]);
			expect(refused.code).toBe(1);
			expect(refused.stderr).toContain("one push leaves out (credentials): add --no-default-excludes");
			expect(refused.written).toEqual([]);
		}
		expect((await pushed(["elsewhere/.ssh", "--no-default-excludes"])).written).toEqual([
			".ssh/id_ed25519",
			".ssh/keys/old",
		]);
		const docker = await pushed(["elsewhere/.docker"]);
		expect(docker.written).toEqual([".docker/a.json"]);
		expect(docker.stderr).toContain("kantel: left out config.json (credentials)");
	});

	it("push classifies files under what leads to the root: a deeper root, a linked root, a worktree", async () => {
		const inside =
			(dir: string) =>
			(...args: string[]) =>
				execFileSync("git", args, { cwd: dir, stdio: "ignore" });

		// A root deeper in an agent directory, in a repository: its untracked files still stay behind.
		const repo = join(configDir, "repo");
		await files(repo, [".cursor/rules.md", ".cursor/User/settings.json", ".cursor/User/auth.json", "a.ts"]);
		const inRepo = inside(repo);
		inRepo("init", "-q");
		inRepo("add", ".cursor/rules.md", ".cursor/User/settings.json", "a.ts");
		const deeper = await pushed(["repo/.cursor/User"]);
		expect(deeper.code).toBe(0);
		expect(deeper.written).toEqual(["User/settings.json"]);
		expect(deeper.stderr).toContain("kantel: left out auth.json (an agent's sign-in and settings)");

		// A root named .docker through a link, outside and inside a repository.
		await files(join(configDir, "elsewhere", "docker-files"), ["config.json", "daemon.json"]);
		await symlink(join(configDir, "elsewhere", "docker-files"), join(configDir, "elsewhere", ".docker"));
		const linked = await pushed(["elsewhere/.docker"]);
		expect(linked.code).toBe(0);
		expect(linked.written).toEqual([".docker/daemon.json"]);
		expect(linked.stderr).toContain("kantel: left out config.json (credentials)");
		const meant = await pushed(["elsewhere/.docker", "--no-default-excludes"]);
		expect(meant.written).toEqual([".docker/config.json", ".docker/daemon.json"]);
		await files(join(repo, "docker-files"), ["config.json", "daemon.json"]);
		await symlink(join(repo, "docker-files"), join(repo, ".docker"));
		inRepo("add", "docker-files");
		const linkedInRepo = await pushed(["repo/.docker"]);
		expect(linkedInRepo.written).toEqual([".docker/daemon.json"]);
		expect(linkedInRepo.stderr).toContain("kantel: left out config.json (credentials)");

		// A separate worktree in .claude/worktrees is a project of its own: its new files go, its .env doesn't.
		const outer = join(configDir, "outer");
		const worktree = join(outer, ".claude", "worktrees", "wt");
		await files(outer, ["README.md"]);
		await files(worktree, ["a.ts", "new.ts", ".env"]);
		inside(outer)("init", "-q");
		const inWorktree = inside(worktree);
		inWorktree("init", "-q");
		inWorktree("add", "a.ts");
		const separate = await pushed([worktree]);
		expect(separate.code).toBe(0);
		expect(separate.written).toEqual(["wt/a.ts", "wt/new.ts"]);
		expect(separate.stderr).toContain("kantel: left out .env (an environment file)");

		// The same worktree through a link in another project's .claude: still a project of its own.
		await mkdir(join(repo, ".claude", "worktrees"), { recursive: true });
		await symlink(worktree, join(repo, ".claude", "worktrees", "wt"));
		const throughLink = await pushed(["repo/.claude/worktrees/wt"]);
		expect(throughLink.code).toBe(0);
		expect(throughLink.written).toEqual(["wt/a.ts", "wt/new.ts"]);

		// An agent directory that is a link, above the root: what's under it still counts as its.
		const linkedAgent = join(configDir, "linked-agent");
		await files(linkedAgent, ["editor-state/User/settings.json", "editor-state/User/auth.json", "a.ts"]);
		await symlink(join(linkedAgent, "editor-state"), join(linkedAgent, ".cursor"));
		const inLinkedAgent = inside(linkedAgent);
		inLinkedAgent("init", "-q");
		inLinkedAgent("add", "editor-state/User/settings.json", "a.ts");
		const throughAgentLink = await pushed(["linked-agent/.cursor/User"]);
		expect(throughAgentLink.code).toBe(0);
		expect(throughAgentLink.written).toEqual(["User/settings.json"]);
		expect(throughAgentLink.stderr).toContain("kantel: left out auth.json (an agent's sign-in and settings)");

		// A repository whose top is .docker itself.
		const dockerRepo = join(configDir, "docker-home", ".docker");
		await files(dockerRepo, ["config.json", "daemon.json"]);
		inside(dockerRepo)("init", "-q");
		const dockerTop = await pushed(["docker-home/.docker"]);
		expect(dockerTop.code).toBe(0);
		expect(dockerTop.written).toEqual([".docker/daemon.json"]);
		expect(dockerTop.stderr).toContain("kantel: left out config.json (credentials)");
	});

	it("scp sends a large file in raw parts, completed with its size and SHA-256", async () => {
		const big = Buffer.alloc(16 * 1024 * 1024 + 1024 * 1024 + 10);
		for (let i = 0; i < big.length; i++) big[i] = (i * 31) & 0xff;
		await writeFile(join(configDir, "big.bin"), big);
		const got = Buffer.alloc(big.length);
		const result = await kantel(["scp", "big.bin", "sbx_test1:/srv/big.bin"], {
			routes: {
				"GET /v1/sandboxes/sbx_test1/files/list": () => ({ path: "/srv", items: [] }),
				"PUT /v1/sandboxes/sbx_test1/files/parts": (call) => {
					const offset = Number(call.query.get("offset"));
					got.set(call.raw ?? new Uint8Array(0), offset);
					return { path: "/srv/big.bin", upload: call.query.get("upload"), offset, size: call.raw?.length ?? 0 };
				},
				"POST /v1/sandboxes/sbx_test1/files/parts/complete": () => ({
					name: "big.bin",
					path: "/srv/big.bin",
					kind: "file",
					size: big.length,
				}),
			},
		});
		expect(result.code).toBe(0);
		expect(got.equals(big)).toBe(true);
		const uploads = new Set(
			result.calls.filter((call) => call.method === "PUT").map((call) => call.query.get("upload")),
		);
		expect(uploads.size).toBe(1);
		expect(result.calls.find((call) => call.path.endsWith("/complete"))?.body).toMatchObject({
			path: "/srv/big.bin",
			size: big.length,
			sha256: createHash("sha256").update(big).digest("hex"),
		});
		expect(result.calls.some((call) => call.path.endsWith("/commands"))).toBe(false);

		// A part that fails: no more start, and the upload is aborted once those under way have ended.
		const order: string[] = [];
		const failed = await kantel(["scp", "big.bin", "sbx_test1:/srv/big.bin"], {
			routes: {
				"GET /v1/sandboxes/sbx_test1/files/list": () => ({ path: "/srv", items: [] }),
				"PUT /v1/sandboxes/sbx_test1/files/parts": async (call) => {
					order.push("part");
					if (call.query.get("offset") === String(1024 * 1024)) {
						return kantelError(507, "exhausted", "the sandbox's disk is full");
					}
					await new Promise((resolve) => setImmediate(resolve));
					return { path: "/srv/big.bin", upload: "u", offset: 0, size: call.raw?.length ?? 0 };
				},
				"DELETE /v1/sandboxes/sbx_test1/files/parts": () => {
					order.push("abort");
					return undefined;
				},
			},
		});
		expect(failed.code).not.toBe(0);
		expect(order.at(-1)).toBe("abort");
		expect(order.filter((step) => step === "abort")).toHaveLength(1);
	});

	it("scp falls back to base64 parts when a gateway from before parts refuses the first as too large", async () => {
		const big = Buffer.alloc(5 * 1024 * 1024, 3);
		await writeFile(join(configDir, "big.bin"), big);
		let first = 0;
		const result = await kantel(["scp", "big.bin", "sbx_test1:/srv/big.bin"], {
			routes: {
				"GET /v1/sandboxes/sbx_test1/files/list": () => ({ path: "/srv", items: [] }),
				"PUT /v1/sandboxes/sbx_test1/files/parts": (call) => {
					first = call.raw?.length ?? 0;
					return kantelError(413, "invalid", "Request body too large");
				},
				"PUT /v1/sandboxes/sbx_test1/files": () => ({ path: "x", size: 1 }),
				"POST /v1/sandboxes/sbx_test1/commands": () => command({}),
			},
		});
		expect(result.code).toBe(0);
		expect(first).toBeLessThanOrEqual(1024 * 1024);
		expect(result.calls.some((call) => call.path.endsWith("/commands"))).toBe(true);
	});

	it("scp sends a file over 1 MiB in parts and joins them with one command", async () => {
		const big = Buffer.alloc(1024 * 1024 + 10, 7);
		await writeFile(join(configDir, "big.bin"), big);
		const written: Written[] = [];
		const result = await kantel(["scp", "big.bin", "sbx_test1:/srv/big.bin"], {
			routes: {
				"GET /v1/sandboxes/sbx_test1/files/list": () => ({ path: "/srv", items: [] }),
				"PUT /v1/sandboxes/sbx_test1/files": (call) => {
					written.push(call.body as Written);
					return { path: "x", size: 1 };
				},
				"POST /v1/sandboxes/sbx_test1/commands": () => command({}),
			},
		});
		expect(result.code).toBe(0);
		expect(written.map((file) => file.path)).toEqual(["/srv/big.bin.kantel-part-0", "/srv/big.bin.kantel-part-1"]);
		const joined = Buffer.concat(written.map((file) => Buffer.from(file.content, "base64")));
		expect(joined.equals(big)).toBe(true);
		const joining = result.calls.find((call) => call.path.endsWith("/commands"));
		expect((joining?.body as { command?: string } | undefined)?.command).toBe(
			"cat /srv/big.bin.kantel-part-0 /srv/big.bin.kantel-part-1 > /srv/big.bin && " +
				"rm -f /srv/big.bin.kantel-part-0 /srv/big.bin.kantel-part-1",
		);
	});

	it("scp downloads a file into a local directory, and a directory with -r", async () => {
		const routes = {
			"GET /v1/sandboxes/sbx_test1/files/list": (call: Call) =>
				call.query.get("path") === "out"
					? { path: "/home/user/out", items: [{ name: "a.txt", path: "/home/user/out/a.txt", kind: "file", size: 2 }] }
					: {
							path: "/home/user",
							items: [
								{ name: "out", path: "/home/user/out", kind: "directory", size: 0 },
								{ name: "note.txt", path: "/home/user/note.txt", kind: "file", size: 2 },
							],
						},
			"GET /v1/sandboxes/sbx_test1/files": (call: Call) => ({
				path: call.query.get("path"),
				content: Buffer.from(`${call.query.get("path")}!`).toString("base64"),
				encoding: "base64",
				size: 2,
			}),
		};
		const one = await kantel(["scp", "sbx_test1:note.txt", "."], { routes });
		expect(one.code).toBe(0);
		expect(await readFile(join(configDir, "note.txt"), "utf8")).toBe("note.txt!");
		const refused = await kantel(["scp", "sbx_test1:out", "."], { routes });
		expect(refused.code).toBe(2);
		expect(refused.stderr).toContain("add -r");
		const tree = await kantel(["scp", "-r", "sbx_test1:out", "."], { routes });
		expect(tree.code).toBe(0);
		expect(await readFile(join(configDir, "out", "a.txt"), "utf8")).toBe("out/a.txt!");
	});

	it("scp -r refuses a listing that names a file outside the directory, writing nothing", async () => {
		const result = await kantel(["scp", "-r", "sbx_test1:out", "got"], {
			routes: {
				"GET /v1/sandboxes/sbx_test1/files/list": (call: Call) =>
					call.query.get("path") === "out"
						? {
								path: "/home/user/out",
								items: [
									{ name: "a.txt", path: "/home/user/out/a.txt", kind: "file", size: 2 },
									{ name: "../../evil.txt", path: "/home/evil.txt", kind: "file", size: 2 },
								],
							}
						: { path: "/home/user", items: [{ name: "out", path: "/home/user/out", kind: "directory", size: 0 }] },
				"GET /v1/sandboxes/sbx_test1/files": () => ({ path: "x", content: "eA==", encoding: "base64", size: 1 }),
			},
		});
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("which isn't safe here");
		await expect(stat(join(configDir, "evil.txt"))).rejects.toThrow();
		await expect(stat(join(configDir, "got"))).rejects.toThrow();
	});

	it("scp reads a file over 1 MiB in ranged reads, with no command in the sandbox", async () => {
		const big = Buffer.alloc(2 * 1024 * 1024 + 300);
		for (let i = 0; i < big.length; i++) big[i] = i % 251;
		const result = await kantel(["scp", "sbx_test1:/srv/big.bin", "got.bin"], {
			routes: {
				"GET /v1/sandboxes/sbx_test1/files/list": () => ({
					path: "/srv",
					items: [{ name: "big.bin", path: "/srv/big.bin", kind: "file", size: big.length }],
				}),
				"GET /v1/sandboxes/sbx_test1/files": (call) => {
					const offset = Number(call.query.get("offset"));
					const part = big.subarray(offset, offset + Number(call.query.get("length")));
					return {
						path: "/srv/big.bin",
						encoding: "base64",
						content: part.toString("base64"),
						size: big.length,
						offset,
					};
				},
			},
		});
		expect(result.code).toBe(0);
		expect((await readFile(join(configDir, "got.bin"))).equals(big)).toBe(true);
		const reads = result.calls.filter((call) => call.path.endsWith("/files"));
		expect(reads.map((call) => [call.query.get("offset"), call.query.get("length")])).toEqual([
			["0", "1048576"],
			["1048576", "1048576"],
			["2097152", "1048576"],
		]);
		expect(result.calls.filter((call) => call.path.endsWith("/commands"))).toEqual([]);
	});

	it("files get stops when a file changes size while it is read in parts", async () => {
		let size = 1024 * 1024 + 10;
		const result = await kantel(["files", "get", "sbx_test1", "/srv/log", "log"], {
			routes: {
				"GET /v1/sandboxes/sbx_test1/files": (call) => {
					const offset = Number(call.query.get("offset"));
					const part = Buffer.alloc(Math.min(1024 * 1024, size - offset), 1);
					const answer = { path: "/srv/log", encoding: "base64", content: part.toString("base64"), size, offset };
					size += 5;
					return answer;
				},
			},
		});
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("changed size");
	});

	it("scp reads a file over 1 MiB in parts with commands from a control plane before ranged reads", async () => {
		const big = Buffer.alloc(1024 * 1024 + 300);
		for (let i = 0; i < big.length; i++) big[i] = i % 251;
		const result = await kantel(["scp", "sbx_test1:/srv/big.bin", "got.bin"], {
			routes: {
				"GET /v1/sandboxes/sbx_test1/files/list": () => ({
					path: "/srv",
					items: [{ name: "big.bin", path: "/srv/big.bin", kind: "file", size: big.length }],
				}),
				"GET /v1/sandboxes/sbx_test1/files": () => kantelError(400, "invalid", "/srv/big.bin is larger than 1 MiB"),
				"POST /v1/sandboxes/sbx_test1/commands": (call) => {
					const line = (call.body as { command: string }).command;
					if (line.startsWith("stat ")) return command({ stdout: `${big.length}\n` });
					const match = /tail -c \+(\d+) .* head -c (\d+)/.exec(line);
					const from = Number(match?.[1]) - 1;
					const part = big.subarray(from, from + Number(match?.[2]));
					return command({ stdout: part.toString("base64") });
				},
			},
		});
		expect(result.code).toBe(0);
		expect((await readFile(join(configDir, "got.bin"))).equals(big)).toBe(true);
		expect(result.calls.filter((call) => call.path.endsWith("/commands"))).toHaveLength(4);
	});

	it("scp needs the sandbox on one side only", async () => {
		const neither = await kantel(["scp", "a", "b"]);
		expect(neither.code).toBe(2);
		const both = await kantel(["scp", "sbx_1:a", "sbx_2:b"]);
		expect(both.code).toBe(2);
		expect(both.calls).toEqual([]);
	});

	/**
	 * Syncs `local` into a microVM whose checkout is `checkout` on this machine: its files are written here and its
	 * commands run here with sh. The sandbox was made from snap_1, labelled `labels`.
	 */
	async function synced(
		args: readonly string[],
		cwd: string,
		labels: Record<string, string> = {},
		kantelConfig = join(configDir, "kantel"),
	) {
		return kantel(["sync", "sbx_test1", ...args], {
			configDir: kantelConfig,
			cwd,
			routes: {
				"GET /v1/sandboxes/sbx_test1": () => ({ ...SANDBOX, type: "microvm", source: { snapshotId: "snap_1" } }),
				"GET /v1/snapshots/snap_1": () => ({ id: "snap_1", kind: "saved", name: "app-warm", labels }),
				"PUT /v1/sandboxes/sbx_test1/files": async (call) => {
					const body = call.body as Written;
					await writeFile(body.path, Buffer.from(body.content, body.encoding === "base64" ? "base64" : "utf8"));
					return { path: body.path, size: 1 };
				},
				"POST /v1/sandboxes/sbx_test1/commands": (call) => {
					const line = (call.body as { command: string }).command;
					try {
						return command({ stdout: execFileSync("sh", ["-c", line], { encoding: "utf8", stdio: "pipe" }) });
					} catch (error) {
						const failed = error as { status: number; stdout: string; stderr: string };
						return command({ exitCode: failed.status, stdout: failed.stdout, stderr: failed.stderr });
					}
				},
			},
		});
	}

	it("sync --git sends a patch against the snapshot's git.base, which the sandbox applies to the same tree", async () => {
		const git =
			(dir: string) =>
			(...args: string[]): string =>
				execFileSync(
					"git",
					["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args],
					{
						cwd: dir,
						encoding: "utf8",
					},
				).trim();
		const local = join(configDir, "repo");
		await mkdir(local);
		await writeFile(join(local, "a.ts"), "1\n");
		await writeFile(join(local, ".gitignore"), "node_modules/\n");
		git(local)("init", "-q");
		git(local)("add", "-A");
		git(local)("commit", "-q", "-m", "base");
		const base = git(local)("rev-parse", "HEAD");
		const checkout = join(configDir, "checkout");
		git(configDir)("clone", "-q", local, checkout);
		// The sandbox's HEAD has moved on; the label still names the base.
		await writeFile(join(checkout, "theirs.ts"), "x\n");
		git(checkout)("add", "theirs.ts");
		git(checkout)("commit", "-q", "-m", "theirs");
		await mkdir(join(checkout, "node_modules"));
		await writeFile(join(checkout, "node_modules", "dep.js"), "kept\n");
		await writeFile(join(local, "a.ts"), "2\n");
		await mkdir(join(local, "src"));
		await writeFile(join(local, "src", "b.ts"), "new\n");
		await writeFile(join(local, ".env"), "SECRET=1\n");

		const result = await synced(["--git", "src", "--to", checkout], local, { "git.base": base });
		expect(result.code).toBe(0);
		expect(result.stdout).toMatch(
			new RegExp(
				`^Synced ${checkout} in sbx_test1 \\(2 files changed: a \\d+ B patch, \\d+ B sent\\) on ${base.slice(0, 10)} ` +
					"\\(its snapshot's git\\.base\\) in \\d+\\.\\d s\\. Both trees are [0-9a-f]{10}\\.\\n$",
			),
		);
		expect(result.stderr).toContain("kantel: left out .env (an environment file)");
		expect(result.stderr).toContain("kantel: --no-default-excludes sends credentials, sign-ins and .env files too");
		expect(git(checkout)("rev-parse", "HEAD")).toBe(base);
		expect(await readFile(join(checkout, "a.ts"), "utf8")).toBe("2\n");
		expect(await readFile(join(checkout, "src", "b.ts"), "utf8")).toBe("new\n");
		expect(await readFile(join(checkout, "node_modules", "dep.js"), "utf8")).toBe("kept\n");
		await expect(stat(join(checkout, "theirs.ts"))).rejects.toThrow();
		await expect(stat(join(checkout, ".env"))).rejects.toThrow();

		const json = await synced(["--git", "--to", checkout, "--json"], local, { "git.base": base });
		expect(json.code).toBe(0);
		const answer = JSON.parse(json.stdout);
		expect(answer).toMatchObject({ sandboxId: "sbx_test1", path: checkout, base, baseSource: "label", files: 2 });
		expect(answer.tree).toBe(git(checkout)("write-tree"));
		expect(Object.keys(answer.timings)).toEqual(["probeMs", "patchMs", "uploadMs", "applyMs", "totalMs"]);
	});

	/** Runs git in `dir` as a test user. */
	const gitIn =
		(dir: string) =>
		(...args: string[]): string =>
			execFileSync(
				"git",
				["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args],
				{
					cwd: dir,
					encoding: "utf8",
				},
			).trim();

	/** A repository at `local` with one commit, and a clone of it at `checkout`, the sandbox's. */
	async function cloned(local: string, checkout: string): Promise<string> {
		await mkdir(local, { recursive: true });
		await writeFile(join(local, "a.ts"), "1\n");
		gitIn(local)("init", "-q");
		gitIn(local)("add", "-A");
		gitIn(local)("commit", "-q", "-m", "base");
		gitIn(configDir)("clone", "-q", local, checkout);
		return gitIn(local)("rev-parse", "HEAD");
	}

	it("sync refuses a repository as push refuses a directory, and never sends Kantel's config", async () => {
		// The home is a repository, with Kantel's config in it.
		const home = join(configDir, "home");
		const checkout = join(configDir, "checkout");
		const base = await cloned(home, checkout);
		const config = join(home, ".config", "kantel");
		await mkdir(config, { recursive: true });
		await writeFile(join(config, "config.json"), '{"apiKey":"ksk_secret"}\n');
		await writeFile(join(home, "a.ts"), "2\n");
		const refused = await synced(["--git", "--to", checkout, "--base", base], home, {}, config);
		expect(refused.code).toBe(1);
		expect(refused.stderr).toContain("is your home directory: sync a project repository, or add --allow-home");
		expect(refused.calls).toEqual([]);
		const args = ["--git", "--to", checkout, "--base", base, "--allow-home", "--no-default-excludes"];
		const result = await synced(args, join(home, ".config"), {}, config);
		expect(result.code).toBe(0);
		expect(result.stderr).toContain("kantel: left out .config/kantel (Kantel's config, with your API key)");
		expect(await readFile(join(checkout, "a.ts"), "utf8")).toBe("2\n");
		await expect(stat(join(checkout, ".config", "kantel", "config.json"))).rejects.toThrow();
		const sent = result.calls.filter((call) => call.method === "PUT").map((call) => (call.body as Written).content);
		for (const part of sent) expect(Buffer.from(part, "base64").toString("latin1")).not.toContain("ksk_secret");

		// A repository in .ssh, named from a directory in it.
		const keys = join(configDir, ".ssh", "keys");
		await cloned(keys, join(configDir, "keys-checkout"));
		await mkdir(join(keys, "sub"));
		const ssh = await synced(["--git", "sub"], keys);
		expect(ssh.code).toBe(1);
		expect(ssh.stderr).toContain("is in ");
		expect(ssh.stderr).toContain("one sync leaves out (credentials): add --no-default-excludes if you mean it");
		expect(ssh.calls).toEqual([]);

		// A repository named .docker: its changed config.json stays behind.
		const docker = join(configDir, ".docker");
		const dockerCheckout = join(configDir, "docker-checkout");
		await cloned(docker, dockerCheckout);
		await writeFile(join(docker, "config.json"), '{"auths":{"r":{"auth":"c2VjcmV0"}}}\n');
		const auth = await synced(["--git", "--to", dockerCheckout], docker);
		expect(auth.code).toBe(0);
		expect(auth.stderr).toContain("kantel: left out config.json (credentials)");
		await expect(stat(join(dockerCheckout, "config.json"))).rejects.toThrow();
	});

	it("sync works from a worktree in .claude/worktrees, as push does", async () => {
		const project = join(configDir, "project");
		const checkout = join(configDir, "checkout");
		await cloned(project, checkout);
		const worktree = join(project, ".claude", "worktrees", "fix");
		gitIn(project)("worktree", "add", "-q", worktree);
		await writeFile(join(worktree, "a.ts"), "from the worktree\n");
		await writeFile(join(worktree, "b.ts"), "new\n");
		const result = await synced(["--git", "--to", checkout], worktree);
		expect(result.code).toBe(0);
		expect(result.stdout).toContain("(2 files changed:");
		expect(await readFile(join(checkout, "a.ts"), "utf8")).toBe("from the worktree\n");
		expect(await readFile(join(checkout, "b.ts"), "utf8")).toBe("new\n");
	});

	it("sync needs --git, a git working tree here, and no other arguments", async () => {
		const bare = await kantel(["sync", "sbx_test1"]);
		expect(bare.code).toBe(2);
		expect(bare.stderr).toContain("sync works as a git patch for now: add --git");
		const plain = join(configDir, "plain");
		await mkdir(plain);
		const outside = await kantel(["sync", "sbx_test1", plain, "--git"]);
		expect(outside.code).toBe(1);
		expect(outside.stderr).toContain(`${plain} isn't in a git working tree`);
		expect([...bare.calls, ...outside.calls]).toEqual([]);
		expect((await kantel(["help"])).stdout).toMatch(/^ {2}sync <id> \[dir\] {2,}Bring a git checkout in a microVM/m);
	});
});

describe("ports and live views", () => {
	it("host prints a port's URL", async () => {
		const result = await kantel(["host", "sbx_test1", "3000", "--public"], {
			routes: {
				"POST /v1/sandboxes/sbx_test1/ports": () => ({
					port: 3000,
					url: "https://p3000-brave-otter.kantel.test",
					public: true,
					createdAt: 1,
				}),
			},
		});
		expect(result.code).toBe(0);
		expect(result.stdout).toBe("https://p3000-brave-otter.kantel.test\n");
		expect(result.calls[0]?.body).toEqual({ port: 3000, public: true });
	});

	it("desktop opens the live view for a person, and only prints it for a script", async () => {
		const routes = {
			"POST /v1/sandboxes/sbx_test1/desktop": () => ({ url: "https://desk.kantel.test/#t", expiresAt: 1 }),
		};
		const person = await kantel(["desktop", "sbx_test1"], { routes, tty: true });
		expect(person.opened).toEqual(["https://desk.kantel.test/#t"]);
		const script = await kantel(["desktop", "sbx_test1"], { routes });
		expect(script.opened).toEqual([]);
		expect(script.stdout).toContain("https://desk.kantel.test/#t");
	});
});

describe("upgrading an isolate", () => {
	const MICROVM: Sandbox = {
		...SANDBOX,
		type: "microvm",
		size: "large",
		resources: { vcpus: 4, memoryMb: 8192, diskGb: 40 },
		upgradedFrom: { type: "isolate", at: Date.now() },
	};

	it("kantel upgrade sends the size, shape, disk, image and snapshot, and says where the files are", async () => {
		const routes = { "POST /v1/sandboxes/sbx_test1/upgrade": () => MICROVM };
		const sized = await kantel(["upgrade", "sbx_test1", "--size", "large", "--image", "ubuntu-26.04"], { routes });
		expect(sized.code).toBe(0);
		expect(sized.calls[0]?.body).toEqual({ size: "large", image: "ubuntu-26.04", wait: true });
		expect(sized.stdout).toContain("Upgraded sbx_test1 (brave-otter)");
		expect(sized.stdout).toContain("/home/user/workspace (/workspace links there)");
		// An upgrade is a create of a sort: retried under one key.
		expect(sized.keys[0]).not.toBeNull();

		const shaped = await kantel(
			["upgrade", "sbx_test1", "--vcpus", "8", "--memory", "16", "--disk", "60", "--no-wait"],
			{
				routes,
			},
		);
		expect(shaped.calls[0]?.body).toEqual({ resources: { vcpus: 8, memoryMb: 16384, diskGb: 60 }, wait: false });
		const json = await kantel(["upgrade", "sbx_test1", "--json"], { routes });
		expect(JSON.parse(json.stdout)).toMatchObject({ id: "sbx_test1", type: "microvm" });
		const into = await kantel(["upgrade", "sbx_test1", "--from", "monorepo-ci"], { routes });
		expect(into.calls[0]?.body).toEqual({ from: "monorepo-ci", wait: true });
		for (const refused of [
			["upgrade", "sbx_test1", "--from", "monorepo-ci", "--disk", "60"],
			["upgrade", "sbx_test1", "--vcpus", "2"],
			["upgrade", "sbx_test1", "--size", "large", "--vcpus", "2", "--memory", "4"],
			["upgrade", "sbx_test1", "--wait", "--no-wait"],
			["upgrade"],
		]) {
			const run = await kantel(refused, { routes });
			expect(run.code).toBe(2);
			expect(run.calls).toHaveLength(0);
		}
	});

	it("kantel new --auto-upgrade makes an isolate that upgrades itself, into a snapshot with --auto-upgrade-from", async () => {
		const routes = { "POST /v1/sandboxes": () => ({ ...SANDBOX, autoUpgrade: true }) };
		const made = await kantel(["new", "--auto-upgrade"], { routes });
		expect(made.code).toBe(0);
		expect(made.calls[0]?.body).toMatchObject({ autoUpgrade: true });
		const plain = await kantel(["new"], { routes });
		expect(plain.calls[0]?.body).not.toHaveProperty("autoUpgrade");
		const microvm = await kantel(["new", "--type", "microvm", "--auto-upgrade"], { routes });
		expect(microvm.code).toBe(2);
		expect(microvm.calls).toHaveLength(0);
		// Naming what it upgrades into turns it on.
		const into = await kantel(["new", "--auto-upgrade-from", "monorepo-ci"], { routes });
		expect(into.calls[0]?.body).toMatchObject({ autoUpgrade: true, autoUpgradeFrom: "monorepo-ci" });
		const microvmInto = await kantel(["new", "--type", "microvm", "--auto-upgrade-from", "monorepo-ci"], { routes });
		expect(microvmInto.code).toBe(2);
		expect(microvmInto.calls).toHaveLength(0);
	});

	it("kantel exec says a command needs a microVM, and how to get one", async () => {
		const needs = command({
			command: "tar -xf a.tar",
			exitCode: 127,
			stderr: "tar: not available in an isolate, which runs only its shell's own commands. Use a microVM.\n",
			needsMicrovm: { command: "tar", reason: "An isolate runs only its shell's own commands, and tar isn't one." },
		});
		const routes = {
			"POST /v1/sandboxes/sbx_test1/commands": () => needs,
			"GET /v1/sandboxes/sbx_test1/commands/cmd_1": () => needs,
		};
		const run = await kantel(["exec", "sbx_test1", "--", "tar", "-xf", "a.tar"], { routes });
		expect(run.code).toBe(127);
		expect(run.stderr).toContain("kantel: tar needs a microVM. kantel upgrade sbx_test1 turns this isolate into one");
	});

	it("kantel exec follows the command its isolate ran again after upgrading itself", async () => {
		const first = command({
			state: "running",
			command: "git status",
			exitCode: undefined,
		});
		const ended = command({
			command: "git status",
			exitCode: 127,
			stderr: "bash: git: command not found\n",
			needsMicrovm: { command: "git", reason: "An isolate has no git; a microVM does." },
			rerunAs: "cmd_2",
		});
		const rerun = command({ id: "cmd_2", command: "git status", stdout: "On branch main\n", rerunOf: "cmd_1" });
		let looks = 0;
		const routes = {
			"POST /v1/sandboxes/sbx_test1/commands": () => first,
			"GET /v1/sandboxes/sbx_test1/commands/cmd_1": () => (++looks < 2 ? first : ended),
			"GET /v1/sandboxes/sbx_test1/commands/cmd_2": () => rerun,
		};
		const run = await kantel(["exec", "sbx_test1", "--", "git", "status"], { routes });
		expect(run.code).toBe(0);
		expect(run.stdout).toBe("On branch main\n");
		expect(run.stderr).toContain("it needed a microVM (git); sbx_test1 is one now, and it runs again there as cmd_2");
		expect(run.stderr).not.toContain("kantel upgrade");
	});
});

describe("ssh to an isolate", () => {
	/** What a line the fake isolate runs answers. */
	interface Answer {
		readonly stdout?: string;
		readonly stderr?: string;
		readonly exitCode?: number;
		readonly needsMicrovm?: Command["needsMicrovm"];
		/** The sandbox upgraded itself and ran it again, answering this. */
		readonly rerun?: Answer;
		/** What the line left, as its trailer says, where it changed them itself (`cd app && git status`). */
		readonly cwd?: string;
		readonly exports?: Readonly<Record<string, string>>;
	}

	/**
	 * A fake isolate behind the commands API: it reads the pseudo-shell's script (the directory and variables it sets,
	 * the line, and the trailer's marker), runs `cd`, `export`, `pwd`, `echo` and `false` itself, asks `answer` for
	 * anything else, and answers with the trailer as a shell would print it.
	 */
	function fakeIsolate(answer: (line: string) => Answer | undefined = () => undefined, sandbox: Partial<Sandbox> = {}) {
		const lines: string[] = [];
		const scripts: string[] = [];
		const commands = new Map<string, Command>();
		const baseline = { HOME: "/workspace", PATH: "/usr/bin" };
		const record = (marker: string, cwd: string, vars: Record<string, string>, line: string, got: Answer): Command => {
			const id = `cmd_${commands.size + 1}`;
			const exitCode = got.exitCode ?? 0;
			const exported = Object.entries(vars)
				.sort(([a], [b]) => a.localeCompare(b))
				.map(([name, value]) => `declare -x ${name}="${value}"\n`)
				.join("");
			const stdout = `${got.stdout ?? ""}${marker}${exitCode}\n${cwd}\n${exported}`;
			const made = command({
				id,
				command: line,
				exitCode,
				stdout,
				stderr: got.stderr ?? "",
				...(got.needsMicrovm === undefined ? {} : { needsMicrovm: got.needsMicrovm }),
			});
			commands.set(id, made);
			if (got.rerun !== undefined) {
				const rerun = record(marker, cwd, vars, line, got.rerun);
				commands.set(rerun.id, { ...rerun, rerunOf: id });
				commands.set(id, { ...made, rerunAs: rerun.id });
			}
			return commands.get(id) as Command;
		};
		const routes: Record<string, Route> = {
			"POST /v1/sandboxes/sbx_test1/ssh": () =>
				kantelError(501, "not_supported", "SSH needs a microVM; this is an isolate"),
			"GET /v1/sandboxes/sbx_test1": () => ({ ...SANDBOX, ...sandbox }),
			"POST /v1/sandboxes/sbx_test1/commands": (call) => {
				const script = (call.body as { command: string }).command;
				scripts.push(script);
				const parts = script.split("\n");
				const trailer = parts.pop() ?? "";
				const marker = /printf '%s%s\\n' '([^']+)'/.exec(trailer)?.[1];
				if (marker === undefined) return record("", "", {}, script, answer(script) ?? {});
				let cwd = "/workspace";
				const vars: Record<string, string> = { ...baseline };
				while (parts.length > 1) {
					const part = parts.shift() ?? "";
					const cd = /^cd '(.*)'$/.exec(part);
					const set = /^export (\w+)='(.*)'$/.exec(part);
					if (cd?.[1] !== undefined) cwd = cd[1];
					else if (set?.[1] !== undefined) vars[set[1]] = set[2] ?? "";
				}
				const line = parts[0] ?? "";
				lines.push(line);
				let got = answer(line);
				const cdTo = /^cd (\S+)$/.exec(line)?.[1];
				const exported = /^export (\w+)=(\S*)$/.exec(line);
				if (got !== undefined) {
					// Answered by the test.
				} else if (cdTo !== undefined) {
					cwd = cdTo.startsWith("/") ? cdTo : `${cwd}/${cdTo}`;
					got = {};
				} else if (exported?.[1] !== undefined) {
					vars[exported[1]] = exported[2] ?? "";
					got = {};
				} else if (line === "pwd") got = { stdout: `${cwd}\n` };
				else if (line.startsWith("echo ")) {
					got = { stdout: `${line.slice(5).replace(/\$(\w+)/g, (_, name: string) => vars[name] ?? "")}\n` };
				} else if (line === "false") got = { exitCode: 1 };
				else got = {};
				if (got.cwd !== undefined) cwd = got.cwd;
				Object.assign(vars, got.exports);
				return record(marker, cwd, vars, line, got);
			},
		};
		for (let n = 1; n <= 20; n++) {
			routes[`GET /v1/sandboxes/sbx_test1/commands/cmd_${n}`] = () => commands.get(`cmd_${n}`);
		}
		return { routes, lines, scripts };
	}

	const ACCESS = {
		host: "ssh.kantel.test",
		port: 2222,
		user: "sbx_test1",
		command: "ssh -p 2222 sbx_test1@ssh.kantel.test",
		expiresAt: Date.now() + 600_000,
	};

	/** SSH that an isolate refuses until it has been upgraded. */
	function sshAfterUpgrade(routes: Record<string, Route>): Record<string, Route> {
		let upgraded = false;
		return {
			...routes,
			"POST /v1/sandboxes/sbx_test1/upgrade": () => {
				upgraded = true;
				return { ...SANDBOX, type: "microvm" };
			},
			"POST /v1/sandboxes/sbx_test1/ssh": (call: Call) =>
				upgraded ? ACCESS : (routes["POST /v1/sandboxes/sbx_test1/ssh"] as Route)(call),
		};
	}

	const NEEDS_GIT = { command: "git", reason: "An isolate has no git; a microVM does." };

	it("runs piped lines in order, keeping the directory and exported variables, and exits with the last status", async () => {
		const isolate = fakeIsolate();
		const run = await kantel(["ssh", "sbx_test1"], {
			routes: isolate.routes,
			stdin: input("cd app\nexport GREETING=hi\npwd\necho $GREETING\nfalse\n"),
		});
		expect(run.code).toBe(1);
		expect(run.stdout).toBe("/workspace/app\nhi\n");
		expect(run.stderr).toBe("");
		// The first runs nothing: where the shell starts, and its own variables.
		expect(isolate.lines).toEqual([":", "cd app", "export GREETING=hi", "pwd", "echo $GREETING", "false"]);
		expect(isolate.scripts[4]?.split("\n").slice(0, 3)).toEqual([
			"cd '/workspace/app'",
			"export GREETING='hi'",
			"echo $GREETING",
		]);
		expect(run.ssh).toEqual([]);
	});

	it("says what went wrong with a line, with how to resume a stopped sandbox, and goes on", async () => {
		const isolate = fakeIsolate();
		let posts = 0;
		const run = await kantel(["ssh", "sbx_test1"], {
			routes: {
				...isolate.routes,
				"POST /v1/sandboxes/sbx_test1/commands": (call) =>
					++posts === 3
						? json(
								{
									error: {
										code: "conflict",
										message: "The sandbox is stopped (auto-stop); resume it first",
										details: {
											code: "sandbox_stopped",
											sandboxId: "sbx_test1",
											state: "stopped",
											hint: "Resume it with kantel resume sbx_test1",
										},
									},
								},
								409,
							)
						: (isolate.routes["POST /v1/sandboxes/sbx_test1/commands"] as Route)(call),
			},
			stdin: input("echo one\necho two\necho three"),
		});
		expect(run.stdout).toBe("one\nthree\n");
		expect(run.stderr).toContain("kantel: conflict: The sandbox is stopped (auto-stop); resume it first\n");
		expect(run.stderr).toContain("Resume it with: kantel resume sbx_test1\n");
		expect(run.code).toBe(0);
	});

	it("says a stopped isolate is stopped, and how to resume it", async () => {
		const isolate = fakeIsolate(undefined, { state: "stopped" });
		const run = await kantel(["ssh", "sbx_test1"], { routes: isolate.routes, stdin: input("ls\n") });
		expect(run.code).toBe(1);
		expect(run.stderr).toBe(
			"kantel: brave-otter (sbx_test1) is stopped. Resume it with kantel resume sbx_test1, then run kantel ssh sbx_test1 again.\n",
		);
		expect(isolate.lines).toEqual([]);
	});

	it("at a terminal, shows a banner and a prompt with the directory and a failed status, and help", async () => {
		const isolate = fakeIsolate();
		const run = await kantel(["ssh", "sbx_test1"], {
			routes: isolate.routes,
			stdin: input("help\ncd app\nfalse\n", true),
		});
		expect(run.code).toBe(1);
		expect(run.stderr).toContain("this is a pseudo-shell over Kantel's commands API");
		expect(run.stderr).toContain("node and python work.");
		expect(run.stderr).toContain("Auto-upgrade is off");
		expect(run.stderr).toContain("upgrade   Upgrade this isolate to a microVM now");
		expect(run.stderr).toContain("user@brave-otter:/workspace$ ");
		expect(run.stderr).toContain("[1] user@brave-otter:/workspace/app$ ");
	});

	it("asks to upgrade when a command needs a microVM, then runs it again and switches to SSH there", async () => {
		let upgraded = false;
		const isolate = fakeIsolate((line) => {
			if (line !== "git status") return undefined;
			return upgraded
				? { stdout: "On branch main\n" }
				: { exitCode: 127, stderr: "bash: git: command not found\n", needsMicrovm: NEEDS_GIT };
		});
		const routes = sshAfterUpgrade(isolate.routes);
		const upgrade = routes["POST /v1/sandboxes/sbx_test1/upgrade"] as Route;
		routes["POST /v1/sandboxes/sbx_test1/upgrade"] = (call) => {
			upgraded = true;
			return upgrade(call);
		};
		const run = await kantel(["ssh", "sbx_test1"], { routes, stdin: input("cd app\ngit status\ny\n", true) });
		expect(run.code).toBe(0);
		expect(run.stderr).toContain(
			"An isolate has no git; a microVM does. Upgrade this sandbox to a microVM now? [y/N] ",
		);
		expect(run.stderr).not.toContain("kantel upgrade sbx_test1 turns");
		expect(run.stderr).toMatch(/Upgraded to a microVM in \d+s\./);
		expect(run.stdout).toBe("On branch main\n");
		expect(isolate.lines).toEqual([":", "cd app", "git status", "git status"]);
		expect(run.calls.filter((call) => call.path === "/v1/sandboxes/sbx_test1/upgrade")[0]?.body).toEqual({
			wait: true,
		});
		expect(run.stderr).toContain("Switching to SSH on the microVM, in /home/user/workspace/app.");
		expect(run.ssh).toEqual([
			{
				args: [
					"-t",
					"-p",
					"2222",
					"sbx_test1@ssh.kantel.test",
					"--",
					`cd '/home/user/workspace/app' 2>/dev/null; exec "\${SHELL:-/bin/bash}" -l`,
				],
			},
		]);
	});

	it("runs a refused line again from where it started, not where the refusal left it", async () => {
		// cd app && git status run again from /workspace/app would cd app a second time.
		const line = "cd app && export STAGE=one && git status";
		let upgraded = false;
		const isolate = fakeIsolate((got) => {
			if (got !== line) return undefined;
			const left = { cwd: "/workspace/app", exports: { STAGE: "one" } };
			return upgraded
				? { stdout: "On branch main\n", ...left }
				: { exitCode: 127, stderr: "bash: git: command not found\n", needsMicrovm: NEEDS_GIT, ...left };
		});
		const routes = sshAfterUpgrade(isolate.routes);
		const upgrade = routes["POST /v1/sandboxes/sbx_test1/upgrade"] as Route;
		routes["POST /v1/sandboxes/sbx_test1/upgrade"] = (call) => {
			upgraded = true;
			return upgrade(call);
		};
		const run = await kantel(["ssh", "sbx_test1"], { routes, stdin: input(`export KEEP=1\n${line}\ny\n`, true) });
		expect(run.code).toBe(0);
		expect(run.stdout).toBe("On branch main\n");
		expect(isolate.lines).toEqual([":", "export KEEP=1", line, line]);
		const setUp = (script: string | undefined) => script?.split("\n").slice(0, -2);
		expect(setUp(isolate.scripts[2])).toEqual(["cd '/workspace'", "export KEEP='1'"]);
		expect(setUp(isolate.scripts[3])).toEqual(["cd '/workspace'", "export KEEP='1'"]);
		// The retry's trailer: SSH opens where it left the session.
		expect(run.stderr).toContain("Switching to SSH on the microVM, in /home/user/workspace/app.");
		expect(run.ssh).toHaveLength(1);
	});

	it("keeps what a refused line left when the answer is no, as any line's", async () => {
		const line = "cd app && export STAGE=one && git status";
		const isolate = fakeIsolate((got) =>
			got === line
				? { exitCode: 127, needsMicrovm: NEEDS_GIT, cwd: "/workspace/app", exports: { STAGE: "one" } }
				: undefined,
		);
		const run = await kantel(["ssh", "sbx_test1"], {
			routes: isolate.routes,
			stdin: input(`${line}\nn\npwd\necho $STAGE\n`, true),
		});
		expect(run.stdout).toBe("/workspace/app\none\n");
	});

	it("leaves the isolate as it is when the answer is no", async () => {
		const isolate = fakeIsolate((line) =>
			line === "git status" ? { exitCode: 127, needsMicrovm: NEEDS_GIT } : undefined,
		);
		const run = await kantel(["ssh", "sbx_test1"], { routes: isolate.routes, stdin: input("git status\nn\n", true) });
		expect(run.code).toBe(127);
		expect(run.stderr).toContain("Not upgraded. Type upgrade, or run kantel upgrade sbx_test1, when you want it.");
		expect(run.calls.some((call) => call.path.endsWith("/upgrade"))).toBe(false);
		expect(run.ssh).toEqual([]);
	});

	it("says an autoUpgrade sandbox upgraded itself, shows the run again, and switches to SSH", async () => {
		const isolate = fakeIsolate(
			(line) =>
				line === "git clone https://example.test/app.git"
					? {
							exitCode: 127,
							stderr: "bash: git: command not found\n",
							needsMicrovm: NEEDS_GIT,
							rerun: { stdout: "Cloning into 'app'...\n" },
						}
					: undefined,
			{ autoUpgrade: true },
		);
		const routes = {
			...isolate.routes,
			"POST /v1/sandboxes/sbx_test1/ssh": (() => {
				let asked = 0;
				return () =>
					++asked === 1 ? kantelError(501, "not_supported", "SSH needs a microVM; this is an isolate") : ACCESS;
			})(),
		};
		const run = await kantel(["ssh", "sbx_test1"], {
			routes,
			stdin: input("git clone https://example.test/app.git\n", true),
		});
		expect(run.code).toBe(0);
		expect(run.stderr).toContain("Auto-upgrade is on");
		expect(run.stderr).toContain(
			"This needed a microVM (git): the sandbox has been upgraded, and the command ran again there.",
		);
		expect(run.stdout).toBe("Cloning into 'app'...\n");
		expect(run.calls.some((call) => call.path.endsWith("/upgrade"))).toBe(false);
		expect(run.ssh[0]?.args.at(-1)).toBe(`cd '/home/user/workspace' 2>/dev/null; exec "\${SHELL:-/bin/bash}" -l`);
	});

	it("upgrades when upgrade is typed, then switches to SSH in the same directory", async () => {
		const isolate = fakeIsolate();
		const run = await kantel(["ssh", "sbx_test1"], {
			routes: sshAfterUpgrade(isolate.routes),
			stdin: input("cd src\nupgrade\n", true),
		});
		expect(run.code).toBe(0);
		expect(run.calls.filter((call) => call.path.endsWith("/upgrade"))).toHaveLength(1);
		expect(run.stderr).toContain("Switching to SSH on the microVM, in /home/user/workspace/src.");
		expect(run.ssh[0]?.args[0]).toBe("-t");
	});

	it("runs one command after --, as exec does, saying how to upgrade when it needs a microVM", async () => {
		const isolate = fakeIsolate((line) =>
			line === "git status"
				? { exitCode: 127, stderr: "bash: git: command not found\n", needsMicrovm: NEEDS_GIT }
				: undefined,
		);
		const run = await kantel(["ssh", "sbx_test1", "--", "git", "status"], { routes: isolate.routes });
		expect(run.code).toBe(127);
		expect(isolate.scripts).toEqual(["git status"]);
		expect(run.stderr).toContain("kantel: git needs a microVM. kantel upgrade sbx_test1 turns this isolate into one");
		expect(run.ssh).toEqual([]);
	});

	it("leaves a microVM's ssh as it was", async () => {
		const run = await kantel(["ssh", "sbx_test1", "--", "uname"], {
			routes: { "POST /v1/sandboxes/sbx_test1/ssh": () => ACCESS },
		});
		expect(run.code).toBe(0);
		expect(run.ssh).toEqual([{ args: ["-p", "2222", "sbx_test1@ssh.kantel.test", "--", "uname"] }]);
	});
});
