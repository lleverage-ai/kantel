import type { Story, StoryDefault } from "../workbench/ladle.ts";
import { OutOfDateNotice } from "./out-of-date.tsx";

export default { title: "Compute/Out of date" } satisfies StoryDefault;

/** Over a page whose last refresh got no answer. */
export const Default: Story = () => <OutOfDateNotice onRetry={() => {}} />;

/** Kantel answered, but something behind it didn't. */
export const SomethingBehindKantel: Story = () => (
	<OutOfDateNotice error={{ status: 503, message: "Kantel couldn't ask GitHub" }} onRetry={() => {}} />
);
