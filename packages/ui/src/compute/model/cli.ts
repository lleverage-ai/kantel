// Getting into a sandbox from a terminal: with the CLI, and with plain SSH.

import type { Sandbox } from "./sandbox.ts";

/** The one line that installs the Kantel CLI (`kantel`), from kantel.dev: it pastes the same into bash, zsh and fish. */
export const CLI_INSTALL_COMMAND = "curl -fsSL https://kantel.dev/cli.sh | sh";

/** Teaches the coding agents of the project it is run in to use Kantel. It can be run again after an update. */
export const CLI_AGENT_COMMAND = "kantel agent setup";

/** The hosted gateway, where `kantel login` signs in when it isn't given `--url`. */
const HOSTED_ORIGIN = "https://app.kantel.dev";

/** Signs the CLI in to the Kantel at `url` (its gateway's public origin), with no `--url` for the hosted one. */
export function cliLoginCommand(url: string): string {
	return url.replace(/\/+$/, "") === HOSTED_ORIGIN ? "kantel login" : `kantel login --url ${url}`;
}

/** The CLI's command that SSHes into a sandbox. */
export const cliSshCommand = (sandboxId: string): string => `kantel ssh ${sandboxId}`;

/** The CLI's command that copies a file out of a sandbox, of any size, to the folder it is run in. */
export const cliCopyOutCommand = (sandboxId: string, path: string): string =>
	`kantel scp ${shellWord(`${sandboxId}:${path}`)} .`;

/** The CLI's command that copies a file or a folder, by its name in the folder it is run in, into a sandbox's folder. */
export const cliCopyInCommand = (sandboxId: string, name: string, folder: string, isFolder = false): string => {
	// The folder it goes in, by its slash, and not what it will be there: the CLI would put it inside one that is.
	const into = `${sandboxId}:/${folder === "" ? "" : `${folder}/`}`;
	return `kantel scp ${isFolder ? "-r " : ""}${shellWord(`./${name}`)} ${shellWord(into)}`;
};

/** SSH without the CLI: a key let in for a while, and the plain `ssh` command that connects with it. */
export interface SandboxSshKey {
	/** The command that connects, with the key's file in it when Kantel made the key. */
	readonly command: string;
	/** The private half of a key pair Kantel made, shown once: absent when a public key was given. */
	readonly privateKey?: string;
	/** Where the command expects the private key, and the name it downloads as. */
	readonly keyFile?: { readonly name: string; readonly path: string };
	/** The sandbox's SSH host key, as ssh shows it the first time (`SHA256:…`). */
	readonly hostKeyFingerprint?: string;
	/** The time a connection must start by; one started stays open. */
	readonly expiresAt?: number;
}

/** Where `sshWithoutCliCommand` connects: the API's answer to `POST /v1/sandboxes/{id}/ssh`. */
export interface SshTarget {
	readonly sandboxId: string;
	readonly user: string;
	/** The relay's WebSocket URL, when there's no SSH gateway to dial. */
	readonly proxyUrl?: string;
	readonly host: string;
	readonly port: number;
}

/** A word as a POSIX shell (and fish) reads it back unchanged. */
const shellWord = (word: string): string =>
	/^[\w@%+=:,./~-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;

/**
 * The plain `ssh` command for a sandbox, for someone without the CLI: through the relay with websocat as its
 * ProxyCommand (any WebSocket client that pipes stdin and stdout as binary frames does), or to the SSH gateway. With
 * `identityFile`, ssh offers that key only; a downloaded key is readable by others, which ssh refuses, so its mode is
 * set first. It reads the same in bash, zsh and fish.
 */
export function sshWithoutCliCommand(target: SshTarget, identityFile?: string): string {
	const key = identityFile === undefined ? [] : ["-i", identityFile, "-o", "IdentitiesOnly=yes"];
	const ssh =
		target.proxyUrl === undefined
			? ["ssh", ...key, "-p", String(target.port), `${target.user}@${target.host}`]
			: [
					"ssh",
					...key,
					"-o",
					// ssh expands %-tokens in a ProxyCommand: a literal % is %%.
					`ProxyCommand=websocat --binary ${target.proxyUrl.replaceAll("%", "%%")}`,
					`${target.user}@${target.sandboxId}`,
				];
	const line = ssh.map(shellWord).join(" ");
	return identityFile === undefined ? line : `chmod 600 ${shellWord(identityFile)} && ${line}`;
}

/** The ssh command for a sandbox, by its id, through the account's gateway. */
export const sshCommand = (sandbox: Pick<Sandbox, "id">, domain: string): string => `ssh ${sandbox.id}@ssh.${domain}`;
