/**
 * Whether anything templates' caches are reconciled against (a template, a build, a host) has changed since they last
 * were. Apart from the cache, which reads its hosts from the host registry, as the registry says so when they change.
 */
export interface TemplateChanges {
	/** Has the next pass look at every template again. */
	markDirty(): void;
	isDirty(): boolean;
	/** How many changes there have been, for `seen`. */
	version(): number;
	/** Takes the changes up to `version` as reconciled: still dirty if there has been one since. */
	seen(version: number): void;
}

export function createTemplateChanges(): TemplateChanges {
	let dirty = true;
	let dirtyVersion = 0;
	return {
		markDirty(): void {
			dirty = true;
			dirtyVersion += 1;
		},
		isDirty: () => dirty,
		version: () => dirtyVersion,
		seen(version) {
			if (dirtyVersion === version) dirty = false;
		},
	};
}
