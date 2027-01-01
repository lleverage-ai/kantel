// The files in every sample sandbox and snapshot: a microVM's small tree, and an isolate's workspace.

import { DAY, HOUR, MINUTE } from "../../primitives/format.ts";
import type { FilePart, FileRange, SandboxKind, SnapshotEntry } from "../compute-model.ts";
import { FilesRefusedError } from "../compute-model.ts";
import { FIXTURE_NOW } from "./time.ts";

/** The same small tree in every snapshot: a home folder with an app, its logs and some config. */
const TREE: Readonly<Record<string, readonly SnapshotEntry[]>> = {
	"": [
		{ name: "etc", path: "etc", kind: "folder" },
		{ name: "home", path: "home", kind: "folder" },
		{ name: "var", path: "var", kind: "folder" },
	],
	etc: [
		{ name: "hostname", path: "etc/hostname", kind: "file", sizeBytes: 11, modifiedAt: FIXTURE_NOW - 3 * HOUR },
		{ name: "os-release", path: "etc/os-release", kind: "file", sizeBytes: 386, modifiedAt: FIXTURE_NOW - 40 * DAY },
	],
	home: [{ name: "user", path: "home/user", kind: "folder" }],
	"home/user": [
		{ name: "app", path: "home/user/app", kind: "folder" },
		{ name: ".bashrc", path: "home/user/.bashrc", kind: "file", sizeBytes: 3_771, modifiedAt: FIXTURE_NOW - 9 * DAY },
		{
			name: "notes.md",
			path: "home/user/notes.md",
			kind: "file",
			sizeBytes: 412,
			modifiedAt: FIXTURE_NOW - 20 * MINUTE,
		},
	],
	"home/user/app": [
		{ name: "src", path: "home/user/app/src", kind: "folder" },
		{ name: "node_modules", path: "home/user/app/node_modules", kind: "folder", modifiedAt: FIXTURE_NOW - 2 * DAY },
		{
			name: "README.md",
			path: "home/user/app/README.md",
			kind: "file",
			sizeBytes: 1_902,
			modifiedAt: FIXTURE_NOW - 3 * DAY,
		},
		{
			name: "tsconfig.json",
			path: "home/user/app/tsconfig.json",
			kind: "file",
			sizeBytes: 318,
			modifiedAt: FIXTURE_NOW - 2 * DAY,
		},
		{
			name: "docker-compose.yml",
			path: "home/user/app/docker-compose.yml",
			kind: "file",
			sizeBytes: 640,
			modifiedAt: FIXTURE_NOW - 2 * DAY,
		},
		{
			name: "package.json",
			path: "home/user/app/package.json",
			kind: "file",
			sizeBytes: 822,
			modifiedAt: FIXTURE_NOW - 2 * DAY,
		},
		{
			name: "screenshot.png",
			path: "home/user/app/screenshot.png",
			kind: "file",
			sizeBytes: 248_113,
			modifiedAt: FIXTURE_NOW - HOUR,
		},
	],
	"home/user/app/src": [
		{
			name: "server.ts",
			path: "home/user/app/src/server.ts",
			kind: "file",
			sizeBytes: 1_204,
			modifiedAt: FIXTURE_NOW - 30 * MINUTE,
		},
	],
	var: [
		{ name: "log", path: "var/log", kind: "folder" },
		{
			name: "backup.tar.gz",
			path: "var/backup.tar.gz",
			kind: "file",
			sizeBytes: 126_353_408,
			modifiedAt: FIXTURE_NOW - 6 * HOUR,
		},
	],
	"var/log": [
		{ name: "syslog", path: "var/log/syslog", kind: "file", sizeBytes: 2_481_662, modifiedAt: FIXTURE_NOW - MINUTE },
	],
};

/**
 * An isolate's files: its workspace and nothing else. The host refuses any other path ("/ is outside /workspace, an
 * isolate's only files"), as the fixtures do.
 */
const WORKSPACE_TREE: Readonly<Record<string, readonly SnapshotEntry[]>> = {
	workspace: [
		{ name: "src", path: "workspace/src", kind: "folder" },
		{
			name: ".gitignore",
			path: "workspace/.gitignore",
			kind: "file",
			sizeBytes: 24,
			modifiedAt: FIXTURE_NOW - 5 * MINUTE,
		},
		{
			name: "README.md",
			path: "workspace/README.md",
			kind: "file",
			sizeBytes: 214,
			modifiedAt: FIXTURE_NOW - 4 * MINUTE,
		},
		{
			name: "package.json",
			path: "workspace/package.json",
			kind: "file",
			sizeBytes: 168,
			modifiedAt: FIXTURE_NOW - 4 * MINUTE,
		},
	],
	"workspace/src": [
		{
			name: "index.ts",
			path: "workspace/src/index.ts",
			kind: "file",
			sizeBytes: 96,
			modifiedAt: FIXTURE_NOW - 2 * MINUTE,
		},
	],
};

/** A folder of a sample sandbox or snapshot of this kind: an isolate's refuses anything outside /workspace. */
export function sampleFolder(kind: SandboxKind | undefined, path: string): readonly SnapshotEntry[] {
	const key = path.replace(/^\/+|\/+$/g, "");
	if (kind !== "isolate") return TREE[key] ?? [];
	if (key !== "workspace" && !key.startsWith("workspace/")) {
		throw new FilesRefusedError(`/${key} is outside /workspace, an isolate's only files`);
	}
	const entries = WORKSPACE_TREE[key];
	if (entries === undefined) throw new FilesRefusedError(`There's no folder /${key}.`);
	return entries;
}

const FILES: Readonly<Record<string, string>> = {
	"workspace/.gitignore": "node_modules\ndist\n.env\n",
	"workspace/README.md":
		"# scratch\n\nA quick place to try things. Everything here is in /workspace, the only files an isolate has.\n",
	"workspace/package.json": '{\n  "name": "scratch",\n  "private": true,\n  "type": "module"\n}\n',
	"workspace/src/index.ts": 'console.log("hello from an isolate");\n',
	"etc/hostname": "api-server\n",
	"etc/os-release": 'PRETTY_NAME="Ubuntu 24.04.3 LTS"\nNAME="Ubuntu"\nVERSION_ID="24.04"\nID=ubuntu\n',
	"home/user/.bashrc": "# ~/.bashrc\nexport PATH=$HOME/.local/bin:$PATH\nalias ll='ls -la'\n",
	"home/user/notes.md":
		"# Notes\n\n- The API listens on 3000; `kantel url 3000` gives its public address.\n- Postgres runs in Docker (`docker compose up -d db`).\n",
	"home/user/app/docker-compose.yml":
		"services:\n  db:\n    image: postgres:17\n    environment:\n      POSTGRES_PASSWORD: dev\n    ports:\n      - 5432:5432\n",
	"home/user/app/package.json":
		'{\n  "name": "app",\n  "private": true,\n  "type": "module",\n  "scripts": {\n    "dev": "node --watch src/server.ts"\n  }\n}\n',
	"home/user/app/src/server.ts":
		'import { createServer } from "node:http";\n\ncreateServer((_, res) => res.end("ok")).listen(3000);\n',
	"home/user/app/README.md":
		"# app\n\nA small API for the dev stack.\n\n## Run it\n\n```sh\npnpm install\npnpm dev\n```\n\nIt listens on 3000.\n",
	"home/user/app/tsconfig.json":
		'{\n  "compilerOptions": {\n    "target": "es2023",\n    "module": "nodenext",\n    "strict": true\n  }\n}\n',
};

const sampleText = new TextEncoder();
let syslog: Uint8Array | undefined;

/**
 * A sample file's bytes: its text; for the screenshot, a PNG's signature and then zeros, to its size; for the syslog,
 * lines written out to its size, so the preview reads a part of it.
 */
function sampleBytes(path: string): Uint8Array {
	const key = path.replace(/^\/+/, "");
	const text = FILES[key];
	if (text !== undefined) return sampleText.encode(text);
	if (key === "home/user/app/screenshot.png") {
		const png = new Uint8Array(248_113);
		png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
		return png;
	}
	if (key === "var/log/syslog") {
		if (syslog === undefined) {
			const lines: string[] = [];
			let size = 0;
			for (let at = 0; size < 2_481_662; at += 1) {
				const second = String(at % 60).padStart(2, "0");
				const line = `Nov  4 09:${String(Math.floor(at / 60) % 60).padStart(2, "0")}:${second} api-server node[812]: GET /health 200 ${at % 7}ms\n`;
				lines.push(line);
				size += line.length;
			}
			syslog = sampleText.encode(lines.join("")).subarray(0, 2_481_662);
		}
		return syslog;
	}
	throw new Error(`There's no ${path} here.`);
}

/** The part of a sample file a range asks for, and its size. */
export function samplePart(path: string, range: FileRange): FilePart {
	const bytes = sampleBytes(path);
	const start = Math.min(range.offset, bytes.byteLength);
	return { bytes: bytes.subarray(start, Math.min(start + range.length, bytes.byteLength)), size: bytes.byteLength };
}
