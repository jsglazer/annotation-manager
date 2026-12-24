import { parseAnnotations, parseComments } from './parser';

// Carrying a renamed identifier (settings grid) over to the tags already
// written in notes. Pure text work; the vault access is in main.ts.

const WRITABLE_TAG = /^[^/}\s]+(?:\/[^}\s]+)?$/;
const WILDCARD = /^([^/}\s]+)\/\*$/;

// How tags change when the identifier `from` is renamed to `to`: returns the
// new tag, or null for a tag that is not affected. Returns null instead of a
// function when the rename has no meaning for tags, e.g. a wildcard renamed to
// a single identifier. `ownKeys` are the identifiers with a row of their own:
// `math/hot` keeps its name when `math/*` is renamed, because its colors stay
// on its own row.
export function tagRenamer(
	from: string,
	to: string,
	ownKeys: ReadonlySet<string>,
): ((tag: string) => string | null) | null {
	const fromAll = WILDCARD.exec(from)?.[1];
	const toAll = WILDCARD.exec(to)?.[1];
	if (fromAll && toAll) {
		const prefix = `${fromAll}/`;
		return (tag) =>
			tag.startsWith(prefix) && !ownKeys.has(tag) ? `${toAll}/${tag.slice(prefix.length)}` : null;
	}
	if (fromAll || toAll || !WRITABLE_TAG.test(to)) return null;
	return (tag) => (tag === from ? to : null);
}

// Rewrites the tags of annotations and explicitly tagged comments. Everything
// else, including examples in code, stays exactly as it is.
export function renameTags(
	content: string,
	rename: (tag: string) => string | null,
): { content: string; count: number } {
	const edits: { at: number; length: number; tag: string }[] = [];
	for (const item of [...parseAnnotations(content), ...parseComments(content)]) {
		if (!item.parent) continue;
		const tag = item.child ? `${item.parent}/${item.child}` : item.parent;
		const next = rename(tag);
		// Both `{={tag}` and `{@{tag}` have three characters before the tag.
		if (next !== null) edits.push({ at: item.from + 3, length: tag.length, tag: next });
	}
	edits.sort((a, b) => b.at - a.at);
	let result = content;
	for (const e of edits) result = result.slice(0, e.at) + e.tag + result.slice(e.at + e.length);
	return { content: result, count: edits.length };
}

// The tags written in one note, gathered with the same reading as a rename, so
// every tag listed is one that a rename would change.
export function tagsIn(content: string): string[] {
	const tags: string[] = [];
	renameTags(content, (tag) => {
		tags.push(tag);
		return null;
	});
	return tags;
}
