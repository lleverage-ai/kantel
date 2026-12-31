/**
 * A folder's entries a page at a time, of a running sandbox or a snapshot. Pages go by name: a cursor holds the last name
 * its page read, so files made or deleted between two pages neither repeat an entry nor leave one out.
 */
import { KantelError } from "@kantel/contracts";
import type { BackendFileEntry, BackendFileList, FilesPage } from "./backend.ts";
import { parsePage } from "./util.ts";

/** Before a name in a cursor. Not base64, so no cursor from before names (`parsePage`'s, an offset) starts with it. */
const NAMED = "n.";

/** A name's bytes, a character for each: compared, they are in the order hosts and guest agents list in. */
const bytesOf = (name: string): string => String.fromCharCode(...new TextEncoder().encode(name));

/** A cursor for what follows a name, given as its bytes in base64: in the URL-safe alphabet, as it goes in a query. */
const cursorAfter = (name: string): string =>
	`${NAMED}${name.replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "")}`;

/** The bytes of the name a cursor follows; empty without one. */
function nameIn(cursor: string): string {
	try {
		return atob(cursor.slice(NAMED.length).replaceAll("-", "+").replaceAll("_", "/"));
	} catch {
		throw new KantelError("invalid", "The cursor is not valid");
	}
}

/**
 * The page of a folder that a request asks for, `list` reading it. A whole folder (from a host or guest agent before
 * pages, or for a cursor that is an offset, which only the whole folder has) is cut here. Such a one can have files whose
 * names read alike, their bytes not being UTF-8: a page that would end between them goes on to the last.
 */
export async function filesPage(
	query: { readonly limit?: number; readonly cursor?: string },
	list: (page?: FilesPage) => Promise<BackendFileList>,
): Promise<{ readonly entries: readonly BackendFileEntry[]; readonly nextCursor?: string }> {
	const named = query.cursor?.startsWith(NAMED) === true;
	const past = named ? nameIn(query.cursor ?? "") : "";
	const { offset, size: limit } = parsePage(query.limit, named ? undefined : query.cursor);
	const answer = await list(offset > 0 ? undefined : { limit, ...(past === "" ? {} : { after: btoa(past) }) });
	if (answer.paged === true) {
		return {
			entries: answer.entries,
			...(answer.next === undefined ? {} : { nextCursor: cursorAfter(answer.next) }),
		};
	}
	const rest = answer.entries
		.map((entry) => ({ entry, name: bytesOf(entry.name) }))
		.filter(({ name }) => name > past)
		.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
		.slice(offset);
	let end = Math.min(limit, rest.length);
	while (end > 0 && rest[end]?.name === rest[end - 1]?.name) end += 1;
	const last = rest[end - 1];
	return {
		entries: rest.slice(0, end).map(({ entry }) => entry),
		...(last === undefined || end === rest.length ? {} : { nextCursor: cursorAfter(btoa(last.name)) }),
	};
}
