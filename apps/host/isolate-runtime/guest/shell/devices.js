// The devices of the shell's /dev. just-bash makes /dev/null and /dev/zero ordinary empty files: what was written to one was
// read back, and a read of /dev/zero gave nothing, and no error. Here each does what Linux's does, as far as a filesystem that
// reads and writes whole files can:
//
//   name               read                                       written
//   null               nothing                                    thrown away
//   zero               zeros, as many as `head -c` asks for       thrown away
//   full               zeros, as many as `head -c` asks for       "No space left on device"
//   random, urandom    random bytes, as many as `head -c` asks    thrown away
//   stdin              an error: a command isn't given its input by this name
//   stdout             an error                                   an error, other than as a redirection
//   stderr             an error                                   added to the end of the whole command line's stderr
//
// Anything else that reads one of those without an end is refused, as the shell would have to hold all of it: an error, and a
// line for the command's stderr that says what to do (unreadable). No other file can be made in /dev, nor one of these removed
// or replaced. /dev/fd is the shell's own (process substitution).

const DEVICES = new Set(["null", "zero", "full", "random", "urandom"]);
const STREAMS = new Set(["stdin", "stdout", "stderr"]);

const WORDING = {
	EACCES: "Permission denied",
	EFBIG: "it has no end",
	ENOENT: "No such file or directory",
	ENOSPC: "No space left on device",
};
const failure = (code, path) => Object.assign(new Error(WORDING[code]), { code, path, reason: WORDING[code] });

// What a count's suffix multiplies it by: a power of 1024, or of 1000 where `B` follows.
const UNITS = "KMGTPEZYRQ";

/** A count of bytes as GNU head and tail take one (1K is 1024, 1kB 1000, 1b 512, and K alone 1K); NaN for anything else.
 * Installed as `globalThis.__justBashByteCount` (the hook guest/just-bash-patches.ts adds). */
export function byteCount(text) {
	const [, digits, block, unit, thousand] =
		/^(?=[+-]?\d|[a-zA-Z])([+-]?\d*)(?:(b)|([kmKMGTPEZYRQ])(?:(B)|iB)?)?$/.exec(text) ?? [];
	if (digits === undefined) return Number.NaN;
	const count = digits === "" ? 1 : Number(digits);
	if (block !== undefined) return count * 512;
	return count * (thousand ? 1000 : 1024) ** (unit ? UNITS.indexOf(unit.toUpperCase()) + 1 : 0);
}

/** Bytes as a byte string, one character each. */
function byteString(bytes) {
	let out = "";
	for (let i = 0; i < bytes.length; i += 8192) out += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
	return out;
}

const bytesOf = (content) =>
	typeof content === "string" ? Uint8Array.from(content, (char) => char.charCodeAt(0)) : content;

/**
 * Put the devices in `fs`, just-bash's InMemoryFs, for one command. `random(bytes)` fills an array with random bytes.
 * `firstBytes(path, n)` answers the first `n` bytes of a device without an end as a byte string, and undefined for any other
 * file (guest/just-bash-patches.ts has `head -c` ask it); `unreadable()` is why a device wasn't read, where one was asked
 * for; `stderr()` is what commands wrote to /dev/stderr by name (`awk '{ print > "/dev/stderr" }'`). A redirection to
 * /dev/stdout or /dev/stderr is the shell's own, and never comes here.
 */
export function addDevices(fs, { random }) {
	const now = new Date();
	for (const dir of ["/dev", "/dev/fd"]) fs.data.set(dir, { type: "directory", mode: 0o755, mtime: now });
	for (const name of [...DEVICES, ...STREAMS]) {
		fs.data.set(`/dev/${name}`, { type: "file", content: new Uint8Array(0), mode: 0o666, mtime: now });
	}
	const toStderr = [];
	let refused;

	/** The file's name in /dev, through any symbolic links; undefined for a file anywhere else. */
	const inDev = (path) => {
		let full;
		try {
			full = fs.resolvePathWithSymlinks(path);
		} catch {
			return undefined;
		}
		return full.startsWith("/dev/") && !full.startsWith("/dev/fd/") ? full.slice("/dev/".length) : undefined;
	};
	const isDevice = (path) => DEVICES.has(inDev(path));
	/** Refuses what would change which files /dev has. */
	const keepDev = (path) => {
		if (inDev(path) !== undefined || fs.resolvePath("/", path) === "/dev") throw failure("EACCES", path);
	};
	const sizeOf = (content) => (typeof content === "string" ? content.length : content.byteLength);

	/** What writing `content` to `path` comes to: true where that is all done, as it is a device's. */
	const written = (path, content, options) => {
		const name = inDev(path);
		if (name === undefined) return false;
		if (name === "full" && sizeOf(content) > 0) throw failure("ENOSPC", path);
		if (name === "stderr") {
			const encoding = typeof options === "string" ? options : options?.encoding;
			const bytes = encoding === "binary" || encoding === "latin1";
			toStderr.push(typeof content !== "string" || bytes ? new TextDecoder().decode(bytesOf(content)) : content);
			return true;
		}
		// just-bash writes each of its own files there once, empty, as a command starts.
		if (!fs.data.has(`/dev/${name}`) || (STREAMS.has(name) && sizeOf(content) > 0)) throw failure("EACCES", path);
		return true;
	};

	const { writeFileSync, writeFileLazy, appendFile, readFileBuffer, cp, mv, rm, link, symlink, chmod, utimes } = fs;
	const { createExclusive, mkdirSync, stat, lstat, readdirWithFileTypes } = fs;
	fs.writeFileSync = (path, content, ...rest) => {
		if (!written(path, content, rest[0])) writeFileSync.call(fs, path, content, ...rest);
	};
	fs.appendFile = async (path, content, ...rest) => {
		if (!written(path, content, rest[0])) await appendFile.call(fs, path, content, ...rest);
	};
	fs.writeFileLazy = (path, ...rest) => {
		keepDev(path);
		writeFileLazy.call(fs, path, ...rest);
	};
	fs.readFileBuffer = async (path) => {
		const name = inDev(path);
		if (name === "null") return new Uint8Array(0);
		if (DEVICES.has(name)) {
			refused ??= `/dev/${name} has no end, and this shell reads a file whole. Take part of it: head -c <bytes> /dev/${name}.`;
			throw failure("EFBIG", path);
		}
		if (STREAMS.has(name)) {
			refused ??= `/dev/${name} can't be read by name in an isolate. Most commands read their input with no file named.`;
			throw failure("ENOENT", path);
		}
		return readFileBuffer.call(fs, path);
	};
	fs.cp = async (from, to, options) => {
		// A device's contents, rather than the device.
		if (isDevice(from)) return fs.writeFile(to, await fs.readFileBuffer(from));
		if (isDevice(to)) return fs.writeFile(to, await fs.readFileBuffer(from));
		keepDev(to);
		return cp.call(fs, from, to, options);
	};
	fs.mv = async (from, to) => {
		keepDev(from);
		keepDev(to);
		return mv.call(fs, from, to);
	};
	for (const [name, act] of Object.entries({ rm, chmod, utimes, createExclusive })) {
		fs[name] = async (path, ...rest) => {
			// A link to a device is itself removed.
			const own = name === "rm" && fs.data.get(fs.resolvePath("/", path))?.type === "symlink";
			if (!own || fs.resolvePath("/", path).startsWith("/dev/")) keepDev(path);
			return act.call(fs, path, ...rest);
		};
	}
	for (const [name, act] of Object.entries({ link, symlink })) {
		fs[name] = async (target, path) => {
			keepDev(path);
			if (name === "link") keepDev(target);
			return act.call(fs, target, path);
		};
	}
	fs.mkdirSync = (path, options) => {
		if (!fs.data.has(fs.resolvePath("/", path))) keepDev(path);
		return mkdirSync.call(fs, path, options);
	};
	// Neither a file nor a directory, as `test -f` and `find -type f` are to see.
	const typed = (path, of) => (isDevice(path) ? { ...of, isFile: false } : of);
	fs.stat = async (path) => typed(path, await stat.call(fs, path));
	fs.lstat = async (path) => {
		const of = await lstat.call(fs, path);
		return of.isSymbolicLink ? of : typed(path, of);
	};

	fs.readdirWithFileTypes = async (path) => {
		const entries = await readdirWithFileTypes.call(fs, path);
		if (!entries.some((entry) => DEVICES.has(entry.name))) return entries;
		return entries.map((entry) => (isDevice(`${path}/${entry.name}`) ? { ...entry, isFile: false } : entry));
	};

	return {
		firstBytes: (path, n) => {
			const name = inDev(path);
			if (!DEVICES.has(name) || name === "null") return undefined;
			if (name === "zero" || name === "full") return "\0".repeat(n);
			const bytes = new Uint8Array(n);
			random(bytes);
			return byteString(bytes);
		},
		unreadable: () => refused,
		stderr: () => toStderr.join(""),
	};
}
