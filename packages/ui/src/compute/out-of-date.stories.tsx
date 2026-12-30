import type { Story, StoryDefault } from "../workbench/ladle.ts";
import { OutOfDateNotice } from "./out-of-date.tsx";

export default { title: "Compute/Out of date" } satisfies StoryDefault;

/** Over a page whose last refresh got no answer. */
export const Default: Story = () => <OutOfDateNotice onRetry={() => {}} />;
