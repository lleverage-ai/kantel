import { useCallback, useState } from "react";

/**
 * Deleting one of a list of snapshots: the one it asks about, what the dialog that asks is given (`ConfirmDelete`), and
 * the list without those deleted here, ahead of the next read. `onDeleted` says it, and reads the list again.
 */
export function useSnapshotDelete<T extends { readonly id: string }>(
	remove: (id: string) => Promise<void>,
	onDeleted: (gone: T) => void,
) {
	const [removed, setRemoved] = useState<ReadonlySet<string>>(new Set());
	const [deleting, setDeleting] = useState<T>();
	const left = useCallback(
		(snapshots: readonly T[]) => (removed.size === 0 ? snapshots : snapshots.filter(({ id }) => !removed.has(id))),
		[removed],
	);
	return {
		left,
		deleting,
		ask: setDeleting,
		confirm: {
			open: deleting !== undefined,
			onClose: () => setDeleting(undefined),
			onConfirm: async () => {
				if (deleting === undefined) return;
				await remove(deleting.id);
				setRemoved((current) => new Set(current).add(deleting.id));
				onDeleted(deleting);
			},
		},
	};
}
