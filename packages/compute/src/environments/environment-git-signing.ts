/**
 * An environment's Git signing key: set, changed (its addresses, its passphrase) and removed, each sent to its sandboxes'
 * hosts. The keys themselves are read by `git-signing.ts`.
 */
import type { RouteHandlers, SignedInComputeRoutes } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import type { Principal } from "../auth.ts";
import type { Egress } from "../egress/egress.ts";
import { normaliseAllowedEmails, parseGitSigningKey } from "../git-signing.ts";
import type { SandboxRecords } from "../sandbox-records.ts";
import { type Sealer, sameSealedValue } from "../secrets.ts";
import { notFound } from "../util.ts";
import { gitSigningAad, nextSecretsVersion } from "./environment-forms.ts";
import type { EnvironmentRecords } from "./environment-records.ts";

type EnvironmentGitSigningRoutes = "setEnvironmentGitSigning" | "deleteEnvironmentGitSigning";

export interface EnvironmentGitSigningHandlersOptions {
	readonly now: () => number;
	/** The sealer, or a refusal that says the deployment has no secrets key. */
	readonly requireSealer: () => Sealer;
	readonly records: Pick<SandboxRecords, "later">;
	readonly egress: Pick<Egress, "liveFrom" | "pushEnvironmentSigning" | "requireSigningCapable">;
	readonly environments: Pick<EnvironmentRecords, "changeEnvironment" | "environmentFor" | "environmentView">;
}

export function createEnvironmentGitSigningHandlers(
	options: EnvironmentGitSigningHandlersOptions,
): Pick<RouteHandlers<SignedInComputeRoutes, Principal>, EnvironmentGitSigningRoutes> {
	const { now, requireSealer } = options;
	const { later } = options.records;
	const { liveFrom, pushEnvironmentSigning, requireSigningCapable } = options.egress;
	const { environmentView, environmentFor, changeEnvironment } = options.environments;

	return {
		setEnvironmentGitSigning: async (principal, { params, body }) => {
			const environment = await environmentFor(principal, params.environmentId, "account:admin");
			await requireSigningCapable(await liveFrom(environment));
			const sealer = requireSealer();
			const at = now();
			if (body.privateKey !== undefined) {
				const parsed = await parseGitSigningKey(body.privateKey, body.format);
				if (parsed.encrypted && (body.passphrase === undefined || body.passphrase === "")) {
					throw new KantelError("invalid", "This private key is passphrase-protected; supply its passphrase");
				}
				const emails =
					body.allowedEmails !== undefined
						? normaliseAllowedEmails(body.allowedEmails)
						: parsed.format === "gpg" && parsed.userIdEmails.length > 0
							? normaliseAllowedEmails(parsed.userIdEmails)
							: (() => {
									throw new KantelError("invalid", "allowedEmails is required for this signing key");
								})();
				const sealedKey = await sealer.seal(body.privateKey, gitSigningAad(environment.id, "privateKey"));
				const sealedPassphrase =
					body.passphrase !== undefined && body.passphrase !== ""
						? await sealer.seal(body.passphrase, gitSigningAad(environment.id, "passphrase"))
						: undefined;
				const changed = await changeEnvironment(environment.id, (current) => {
					const version = nextSecretsVersion(current.signingVersion ?? current.gitSigning?.version ?? 0, at);
					return {
						...current,
						gitSigning: {
							format: parsed.format,
							keyId: parsed.keyId,
							fingerprint: parsed.fingerprint,
							publicKey: parsed.publicKey,
							allowedEmails: emails,
							sealedKey,
							...(sealedPassphrase === undefined ? {} : { sealedPassphrase }),
							version,
							updatedAt: at,
						},
						signingVersion: version,
						updatedAt: later(current.updatedAt),
					};
				});
				await pushEnvironmentSigning(changed);
				return environmentView(changed);
			}
			if (environment.gitSigning === undefined) {
				throw new KantelError("invalid", "privateKey is required when setting a new Git signing key");
			}
			if (body.format !== undefined && body.format !== environment.gitSigning.format) {
				throw new KantelError(
					"invalid",
					`Cannot change format from ${environment.gitSigning.format} to ${body.format} without supplying a new privateKey`,
				);
			}
			if (body.allowedEmails === undefined && body.passphrase === undefined) {
				throw new KantelError("invalid", "Supply privateKey, allowedEmails or passphrase to update Git signing");
			}
			const nextEmails = body.allowedEmails === undefined ? undefined : normaliseAllowedEmails(body.allowedEmails);
			const nextSealedPassphrase =
				body.passphrase !== undefined && body.passphrase !== ""
					? await sealer.seal(body.passphrase, gitSigningAad(environment.id, "passphrase"))
					: undefined;
			const clearPassphrase = body.passphrase === "";
			if (clearPassphrase) {
				const openedKey = await sealer.openText(
					environment.gitSigning.sealedKey,
					gitSigningAad(environment.id, "privateKey"),
				);
				const parsed = await parseGitSigningKey(openedKey, environment.gitSigning.format);
				if (parsed.encrypted) {
					throw new KantelError("invalid", "Cannot clear the passphrase of a passphrase-protected private key");
				}
			}
			// A passphrase-only change (clear or replace) is validated against the private key read above; reject with
			// conflict if the key rotated before the atomic update runs so the stale passphrase can't overwrite the new key's.
			const expectedSealedKey = body.passphrase !== undefined ? environment.gitSigning.sealedKey : undefined;
			const changed = await changeEnvironment(environment.id, (current) => {
				const existing = current.gitSigning;
				if (existing === undefined) {
					throw new KantelError("invalid", "privateKey is required when setting a new Git signing key");
				}
				if (body.format !== undefined && body.format !== existing.format) {
					throw new KantelError(
						"invalid",
						`Cannot change format from ${existing.format} to ${body.format} without supplying a new privateKey`,
					);
				}
				if (expectedSealedKey !== undefined && !sameSealedValue(existing.sealedKey, expectedSealedKey)) {
					throw new KantelError(
						"conflict",
						"The environment's Git signing key changed concurrently; retry the passphrase update",
					);
				}
				const version = nextSecretsVersion(current.signingVersion ?? existing.version, at);
				const passphraseField = clearPassphrase
					? {}
					: nextSealedPassphrase !== undefined
						? { sealedPassphrase: nextSealedPassphrase }
						: existing.sealedPassphrase === undefined
							? {}
							: { sealedPassphrase: existing.sealedPassphrase };
				return {
					...current,
					gitSigning: {
						format: existing.format,
						keyId: existing.keyId,
						fingerprint: existing.fingerprint,
						publicKey: existing.publicKey,
						allowedEmails: nextEmails ?? existing.allowedEmails,
						sealedKey: existing.sealedKey,
						...passphraseField,
						version,
						updatedAt: at,
					},
					signingVersion: version,
					updatedAt: later(current.updatedAt),
				};
			});
			await pushEnvironmentSigning(changed);
			return environmentView(changed);
		},

		deleteEnvironmentGitSigning: async (principal, { params }) => {
			const environment = await environmentFor(principal, params.environmentId, "account:admin");
			if (environment.gitSigning === undefined) throw notFound("git signing key");
			const at = now();
			const changed = await changeEnvironment(environment.id, (current) => {
				const { gitSigning: _removed, ...rest } = current;
				const version = nextSecretsVersion(current.signingVersion ?? current.gitSigning?.version ?? 0, at);
				return {
					...rest,
					signingVersion: version,
					updatedAt: later(current.updatedAt),
				};
			});
			await pushEnvironmentSigning(changed);
			return environmentView(changed);
		},
	};
}
