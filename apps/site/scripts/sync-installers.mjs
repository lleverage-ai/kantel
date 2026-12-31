// Copies the CLI's installer, apps/cli/install-cli.sh, into public/ as cli.sh (the short link the console and the
// docs give: `curl -fsSL https://kantel.dev/cli.sh | sh`) and install-cli.sh (the release asset's own name). Run before
// every dev and build (the package's predev and prebuild), so the site serves the repository's one copy, never a fork.
// The copies are generated and ignored by git: edit apps/cli/install-cli.sh, never these.
//
// The copy is unstamped (tools/release/pack.sh stamps a release's version into its own copy), so it installs the latest
// GitHub Release, checking every file against the checksums the site publishes (tools/release/site-checksums.ts).
// _headers serves both as text. The host installer, apps/host/install.sh, is copied in as host.sh the same way.
//
// Both are always the repository's own, never a release's, since they are served here so that whoever could replace a
// release's files can't replace what checks them.

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const source = join(here, "../../../apps/cli/install-cli.sh");
const INSTALLER_COPIES = ["cli.sh", "install-cli.sh"];

/** The installer at `path`, whose release placeholder must still be there, or the copy would pin whatever was stamped in. */
function unstamped(path) {
	const text = readFileSync(path, "utf8");
	if (!/^KANTEL_RELEASE_VERSION="__KANTEL_VERSION__"$/m.test(text)) {
		console.error(
			`sync-installers: ${path} has no unstamped KANTEL_RELEASE_VERSION, so it wouldn't install the latest`,
		);
		process.exit(1);
	}
	return text;
}
writeFileSync(join(here, "../public/host.sh"), unstamped(join(here, "../../host/install.sh")), { mode: 0o644 });

for (const name of INSTALLER_COPIES) writeFileSync(join(here, "../public", name), unstamped(source), { mode: 0o644 });
console.log(
	`sync-installers: apps/cli/install-cli.sh into public/ as ${INSTALLER_COPIES.join(" and ")}, apps/host/install.sh as host.sh`,
);
