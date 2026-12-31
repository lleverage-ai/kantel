import type { Story, StoryDefault } from "../workbench/ladle.ts";
import { OtherAccount } from "./other-account.tsx";

export default { title: "Compute/Other account" } satisfies StoryDefault;

/** A link to something in another of the viewer's accounts, for the moment before the console has moved there. */
export const Opening: Story = () => (
	<OtherAccount thing="sandbox" accountId="org_a" openAccount={() => () => undefined} />
);

/** A link to something in an account the viewer isn't in. */
export const NotIn: Story = () => <OtherAccount thing="environment" accountId="org_a" openAccount={() => undefined} />;
