import { KantelError } from "@kantel/contracts";

/**
 * An experimental feature's switch, a deployment's setting `name`: `experimental` on; unset, empty or `off` off. Anything
 * else is refused, which stops the gateway, so a typo can't leave the feature off unnoticed.
 */
export function experimentalSwitch(raw: string | undefined, name: string): boolean {
	const value = raw?.trim().toLowerCase() ?? "";
	if (value === "" || value === "off") return false;
	if (value === "experimental") return true;
	throw new KantelError("invalid", `${name} must be \`experimental\` or \`off\``);
}
