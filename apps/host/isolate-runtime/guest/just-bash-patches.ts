// Patches to just-bash's browser bundle, applied by the guest build (guest/build.ts) on top of the package patch
// (patches/just-bash@3.6.0.patch). Each pattern is matched against the minified bundle and must match exactly once:
// a just-bash upgrade that moves one fails the build rather than silently shipping without it. The same patch is
// in Lleverage's isolate guest; keep them in step.

/** The bundle these patches apply to. */
export const JUST_BASH_BROWSER_BUNDLE = /just-bash[\\/]dist[\\/]bundle[\\/]browser\.js$/;

function replaceOnce(
	source: string,
	pattern: RegExp,
	replacement: (...groups: string[]) => string,
	name: string,
): string {
	const matches = source.match(pattern) ?? [];
	if (matches.length !== 1) {
		throw new Error(
			`just-bash ${name} patch matched ${matches.length} times; review guest/just-bash-patches.ts for this just-bash version`,
		);
	}
	return source.replace(pattern, (...args) => replacement(...(args as string[])));
}

/**
 * just-bash 3.6 lets a filesystem error thrown while opening a redirection target (`echo x > /no/such/dir/f`) escape
 * `Bash.exec`, which abandons the rest of the script and its output. Real bash fails only that command. This turns
 * such an error into that command's stderr and exit status 1, through a hook the shell installs
 * (`globalThis.__justBashFsError(error)`, answering the message or undefined to rethrow).
 */
function redirectErrors(source: string): string {
	return replaceOnce(
		source,
		/catch\((\w+)\)\{if\((\w+)\?\.finish\(\),\1 instanceof (\w+)\)return (\w+)\(\1\.stderr\);throw \1\}\}async executeSimpleCommandInner/g,
		(_match, error, redirections, globError, failure) =>
			`catch(${error}){if(${redirections}?.finish(),${error} instanceof ${globError})return ${failure}(${error}.stderr);` +
			`{let __m=globalThis.__justBashFsError?.(${error});if(typeof __m=="string")return ${failure}(__m)}` +
			`throw ${error}}}async executeSimpleCommandInner`,
		"redirect-error",
	);
}

/**
 * `head -c <bytes>` of a file without an end (/dev/zero) asks the filesystem for that many bytes, where any other command
 * reads a file whole: `fs.firstBytes(path, n)` answers them, or undefined for a file that is read as ever. No more are asked
 * for than one past the most a command may output, which just-bash then refuses itself.
 */
function headOfADevice(source: string): string {
	return replaceOnce(
		source,
		/(async function \w+\((\w+),(\w+),(\w+),\w+\)\{let\{quiet:\w+,verbose:\w+,files:\w+\}=\3;.{0,300}?let (\w+)=Math\.min\(\2\.limits\.maxOutputSize,\2\.limits\.maxStringLength\).{0,500}?let (\w+)=)(await \w+\(\2\.fs,(\w+)\));/g,
		(_match, before, context, options, command, most, _contents, read, path) =>
			`${before}(${command}==="head"&&${options}.bytes!==null?` +
			`${context}.fs.firstBytes?.(${path},Math.min(${options}.bytes,${most}+1)):void 0)??${read};`,
		"head-of-a-device",
	);
}

/**
 * `head -c 1M` is 1048576 bytes, and `head -c 1x` an error, as GNU head has them. just-bash 3.6 reads the digits alone: 1M
 * was one byte, without an error. The shell installs the hook (`globalThis.__justBashByteCount(text)`, NaN for no count).
 */
function byteCounts(source: string): string {
	const counted = (text: string) => `(globalThis.__justBashByteCount?.(${text})??parseInt(${text},10))`;
	return replaceOnce(
		source,
		/(if\(\w+==="-c"&&\w+\+1<(\w+)\.length\)(\w+)=)parseInt\((\2\[\+\+\w+\]),10\)(;else if\((\w+)\.startsWith\("-c"\)\)\3=)parseInt\((\6\.slice\(2\)),10\)(;else if\(\6\.startsWith\("--bytes="\)\)\3=)parseInt\((\6\.slice\(8\)),10\)/g,
		(_match, first, _args, _bytes, next, second, _arg, short, third, long) =>
			`${first}${counted(next)}${second}${counted(short)}${third}${counted(long)}`,
		"byte-counts",
	);
}

/** just-bash's browser bundle as the isolate runs it. */
export function patchJustBashBrowser(source: string): string {
	return byteCounts(headOfADevice(redirectErrors(source)));
}
