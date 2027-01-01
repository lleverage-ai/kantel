import { useState } from "react";
import type { Story, StoryDefault } from "../../workbench/ladle.ts";
import { createComputeFixtures, FIXTURE_NOW } from "../fixtures.ts";
import { SandboxSsh } from "./sandbox-ssh.tsx";

export default { title: "Compute/Sandbox SSH" } satisfies StoryDefault;

const ID = "sbx_7f3k2m9qa1";

function Scenario({
	open = false,
	fail = false,
	narrow = false,
	signIn = true,
	setup = false,
}: {
	open?: boolean;
	/** Letting the key in fails, as when the sandbox's sshd won't take it. */
	fail?: boolean;
	narrow?: boolean;
	/** There's a gateway to sign the CLI in to. */
	signIn?: boolean;
	/** Setting up the CLI is open. */
	setup?: boolean;
}) {
	const [source] = useState(() => {
		const { sandboxes } = createComputeFixtures();
		return fail
			? {
					sshKey: async () => {
						throw new Error("The sandbox could not let the key in: mkdir: cannot create directory");
					},
				}
			: signIn
				? sandboxes
				: { ...(sandboxes.sshKey === undefined ? {} : { sshKey: sandboxes.sshKey }) };
	});
	return (
		<div className={narrow ? "max-w-(--kt-popover-width)" : "max-w-content"}>
			<SandboxSsh
				source={source}
				sandbox={{ id: ID, kind: "microvm" }}
				now={FIXTURE_NOW}
				withoutCliOpen={open}
				cliSetupOpen={setup}
			/>
		</div>
	);
}

/** The CLI's command, and the one line that installs the CLI. */
export const Default: Story = () => <Scenario />;

/** Plain ssh, opened: paste a public key, or Get the command for a key pair Kantel makes and you download. */
export const WithoutCli: Story = () => <Scenario open />;

/** Letting the key in failed: the reason, and the button to try again. */
export const WithoutCliFails: Story = () => <Scenario open fail />;

/** Setting up the CLI, opened: the line that installs it, and the one that signs it in. */
export const Setup: Story = () => <Scenario setup />;

/** Where there's no gateway to name: no sign-in line. */
export const NoSignIn: Story = () => <Scenario setup signIn={false} />;

/** At 420px: the commands truncate on one line, and the key's form stacks. */
export const Mobile: Story = () => <Scenario open narrow />;
