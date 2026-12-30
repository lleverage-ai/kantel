import { useState } from "react";
import type { Story, StoryDefault } from "../workbench/ladle.ts";
import { Button } from "./button.tsx";
import { TextField } from "./controls.tsx";
import { Dialog } from "./dialog.tsx";

export default { title: "Primitives/Dialog" } satisfies StoryDefault;

const LINES = Array.from({ length: 24 }, (_, at) => `Line ${at + 1}`);

/** A short decision, open: a heading, a sentence and its two buttons. Close it, and Open has focus again. */
export const Short: Story = () => {
	const [open, setOpen] = useState(true);
	const close = () => setOpen(false);
	return (
		<>
			<Button onClick={() => setOpen(true)}>Open</Button>
			<Dialog
				open={open}
				title="Delete permanently?"
				onClose={close}
				actions={
					<>
						<Button onClick={close}>Cancel</Button>
						<Button variant="danger" onClick={close}>
							Delete
						</Button>
					</>
				}
			>
				<p>
					<strong>api-server</strong> and every snapshot of it go for good.
				</p>
			</Dialog>
		</>
	);
};

/** A form longer than the window: it scrolls between its heading and its buttons, which stay in view. */
export const Long: Story = () => (
	<Dialog
		open
		title="A long form"
		onClose={() => {}}
		onSubmit={() => {}}
		actions={
			<>
				<Button>Cancel</Button>
				<Button type="submit" variant="primary">
					Save
				</Button>
			</>
		}
	>
		<div className="flex flex-col gap-4">
			{LINES.map((line) => (
				<TextField key={line} label={line} />
			))}
		</div>
	</Dialog>
);

/** Something to look at, longer than the window: its close button stays in view, and the arrow keys scroll it. */
export const LongToRead: Story = () => (
	<Dialog open title="Something to read" width="wide" onClose={() => {}}>
		{LINES.map((line) => (
			<p key={line}>{line}: a paragraph with nothing in it that takes focus, so the body does.</p>
		))}
	</Dialog>
);

/** The long form on a phone. */
export const LongMobile: Story = () => <Long />;
LongMobile.meta = { width: 390 };
