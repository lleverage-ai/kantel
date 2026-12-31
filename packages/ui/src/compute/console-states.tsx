// What the console shows in a page's place: its shape while the first read is on its way, and what happened when the
// console or a page can't be shown.

import type { ReactNode } from "react";
import { Button, buttonClass, buttonLabelClass } from "../primitives/button.tsx";
import { CopyButton } from "../primitives/controls.tsx";
import { ErrorBoundary } from "../primitives/error-boundary.tsx";
import { AlertIcon } from "../primitives/icons.tsx";
import { Skeleton, skeletonClass } from "../primitives/spinner.tsx";
import { EmptyState } from "../primitives/surface.tsx";
import { messageOf } from "./compute-model.ts";
import { computePath } from "./compute-paths.ts";

/**
 * The console while its first read is on its way: the page's own shape (a title, the filters, a few rows) in
 * placeholders, so the page that arrives lands where the eye already is. Announced once, as a status.
 */
export function ConsoleLoading({ narrow, title }: { narrow: boolean; title: string | undefined }) {
	const rows = narrow ? 6 : 8;
	return (
		<div
			// The page's own spacing (computePage's gap, the header's height and rule), so nothing moves when it arrives.
			className={`flex flex-col gap-5 ${narrow ? "p-gutter-narrow" : "p-gutter"}`}
			role="status"
			aria-label="Opening the console"
		>
			<div className="flex min-h-(--kt-page-header-height) items-center justify-between gap-4 border-b border-border pb-3">
				{title === undefined ? (
					<span className={`${skeletonClass} h-(--kt-text-heading) w-32`} />
				) : (
					<p className="m-0 truncate text-heading font-strong leading-tight text-fg">{title}</p>
				)}
				<span className={`${skeletonClass} h-control-sm w-28 rounded-control`} />
			</div>
			<div className={`flex gap-3 ${narrow ? "flex-col" : "items-center justify-between"}`}>
				<span className={`${skeletonClass} h-(--kt-control-md) w-72 max-w-full rounded-control`} />
				<span className={`${skeletonClass} h-(--kt-control-md) ${narrow ? "w-full" : "w-80"} rounded-control`} />
			</div>
			{narrow ? (
				// The phone list as it loads: Select all over a card of three-line rows, the shape of what replaces it.
				<div className="flex flex-col gap-2">
					<div className="flex h-control-sm items-center gap-3">
						<span className={`${skeletonClass} size-3.5 flex-none`} />
						<span className={`${skeletonClass} h-(--kt-text-sm) w-20`} />
					</div>
					<div className="flex flex-col rounded-panel border border-border bg-raised">
						{Array.from({ length: rows }, (_, row) => (
							<div
								// biome-ignore lint/suspicious/noArrayIndexKey: identical placeholder rows.
								key={row}
								className="flex items-start gap-3 border-b border-border px-3 py-3 last:border-b-0"
							>
								<span className={`${skeletonClass} mt-1 size-3.5 flex-none`} />
								<div className="flex min-w-0 flex-1 flex-col gap-2 py-0.5">
									<Skeleton width={`${40 + ((row * 17) % 30)}%`} />
									<Skeleton width={`${55 + ((row * 11) % 25)}%`} />
									{/* The stop time's line, which most loaded rows have. */}
									<Skeleton width={`${25 + ((row * 7) % 15)}%`} />
								</div>
								{/* The state, then its CPU under it, as a loaded row has them on the right. */}
								<div className="flex w-16 flex-none flex-col items-end gap-2 py-0.5">
									<Skeleton />
									<Skeleton width="75%" />
								</div>
							</div>
						))}
					</div>
				</div>
			) : (
				// Rows of placeholders in the table's card, until the sandboxes list arrives.
				<div className="flex flex-col rounded-panel border border-border bg-raised">
					{Array.from({ length: rows }, (_, row) => (
						<div
							// biome-ignore lint/suspicious/noArrayIndexKey: identical placeholder rows.
							key={row}
							className="flex items-center gap-6 border-b border-border px-4 py-4 last:border-b-0"
						>
							<div className="min-w-0 flex-1">
								<Skeleton width={`${40 + ((row * 17) % 30)}%`} />
							</div>
							<div className="w-24">
								<Skeleton width="70%" />
							</div>
							<div className="w-40">
								<Skeleton width="80%" />
							</div>
							<div className="w-24">
								<Skeleton width="60%" />
							</div>
						</div>
					))}
				</div>
			)}
		</div>
	);
}

/** For an address that names no page. */
export function PageNotFound({ base }: { base: string }) {
	return (
		<EmptyState
			title="Page not found"
			action={
				<a className={`${buttonClass("secondary", "sm")} no-underline`} href={computePath("sandboxes", base)}>
					<span className={buttonLabelClass}>Go to Sandboxes</span>
				</a>
			}
		/>
	);
}

/** The console can't read what it needs: what happened, in a sentence, and the one thing to do about it. */
export function ConsoleUnavailable({
	title,
	message,
	onRetry,
}: {
	title: string | undefined;
	message: string;
	onRetry: () => void;
}) {
	return (
		<PageStopped
			title={title}
			heading={title === undefined ? "Can't load the console" : `Can't load ${title.toLowerCase()}`}
			details={`${title ?? "Console"}: ${message}`}
			onRetry={onRetry}
		>
			{message} Check that the Kantel server is running and that this device is online.
		</PageStopped>
	);
}

/** In place of a page that can't be shown: what happened, why or what to do, and Try again. */
export function PageStopped({
	title,
	heading,
	details,
	onRetry,
	children,
}: {
	title: string | undefined;
	heading: string;
	/** What to send whoever runs the server, with the time added. */
	details: string;
	onRetry: () => void;
	children: ReactNode;
}) {
	return (
		<div className="flex w-full flex-1 flex-col gap-6">
			{/* The page keeps its title, so the failure reads as this page's, not a blank takeover. */}
			{title === undefined ? null : (
				<p className="m-0 border-b border-border pb-4 text-heading font-strong leading-tight text-fg">{title}</p>
			)}
			{/* Centred in the open page, a little above the middle, as one composed stop; its heading at the size a whole-page
			    state uses (as first run's), a step under the page's title. */}
			<div className="flex flex-1 flex-col items-center justify-center gap-4 pt-8 pb-24 text-center" role="alert">
				<span className="grid size-14 place-items-center rounded-mark bg-status-error-soft text-status-error">
					<AlertIcon size="lg" />
				</span>
				<div className="flex max-w-card flex-col gap-2">
					<h1 className="m-0 text-xl font-strong leading-tight text-fg">{heading}</h1>
					<p className="m-0 text-md leading-normal text-muted">{children}</p>
				</div>
				{/* Try again, and what to send whoever runs the server: the page, the time and what went wrong. */}
				<div className="flex flex-wrap items-center justify-center gap-2">
					<Button variant="primary" size="md" onClick={onRetry}>
						Try again
					</Button>
					<CopyButton text={`${details} (${new Date().toISOString()})`} label="Copy details" size="md" />
				</div>
			</div>
		</div>
	);
}

/** A page, or what stands in its place once drawing it has thrown, with the console still around it. */
export function PageBoundary({
	at,
	title,
	onRetry,
	children,
}: {
	/** The page's address: going elsewhere clears a failure. */
	at: string;
	title: string;
	onRetry: () => void;
	children: ReactNode;
}) {
	return (
		<ErrorBoundary
			at={at}
			fallback={(error, retry) => (
				<PageStopped
					title={title}
					heading="This page stopped working"
					details={`${title}: ${messageOf(error, String(error))}`}
					onRetry={() => {
						retry();
						onRetry();
					}}
				>
					Try again, or open another page.
				</PageStopped>
			)}
		>
			{children}
		</ErrorBoundary>
	);
}
