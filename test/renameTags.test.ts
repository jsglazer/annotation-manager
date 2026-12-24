import { describe, expect, it } from 'vitest';
import { renameTags, tagRenamer, tagsIn } from '../src/renameTags';

const run = (text: string, from: string, to: string, own: string[] = []) => {
	const rename = tagRenamer(from, to, new Set(own));
	return rename ? renameTags(text, rename) : null;
};

describe('renaming an identifier in notes', () => {
	it('changes annotations and tagged comments, and nothing else', () => {
		const text = 'math/hot {={math/hot}a=}{@note@} {@{math/hot}b@}\n{={math/hotter}c=} {={math}d=}';
		expect(run(text, 'math/hot', 'stats/warm')).toEqual({
			content:
				'math/hot {={stats/warm}a=}{@note@} {@{stats/warm}b@}\n{={math/hotter}c=} {={math}d=}',
			count: 2,
		});
	});

	it('leaves examples in code alone', () => {
		const text = '`{={a}x=}`\n```\n{={a}y=}\n```\n{={a}z=}';
		expect(run(text, 'a', 'b')).toEqual({
			content: '`{={a}x=}`\n```\n{={a}y=}\n```\n{={b}z=}',
			count: 1,
		});
	});

	it('changes a comment inside an annotation', () => {
		expect(run('{={a}one {@{a}two@} three=}', 'a', 'long/name')?.content).toBe(
			'{={long/name}one {@{long/name}two@} three=}',
		);
	});

	it('moves the children of a wildcard, except those with a row of their own', () => {
		const text = '{={math/hot}a=} {={math/cold}b=} {={math}c=}';
		expect(run(text, 'math/*', 'stats/*', ['math/hot'])?.content).toBe(
			'{={math/hot}a=} {={stats/cold}b=} {={math}c=}',
		);
	});

	it('offers nothing when the new name cannot be a tag', () => {
		expect(tagRenamer('math/*', 'math/hot', new Set())).toBeNull();
		expect(tagRenamer('math', 'math/*', new Set())).toBeNull();
		expect(tagRenamer('math', 'two words', new Set())).toBeNull();
	});
});

describe('tagsIn', () => {
	it('lists the tags of annotations and tagged comments, not examples in code', () => {
		expect(tagsIn('{={Gen}a=}{@{math/hot}b@} {@untagged@} `{={code}x=}`')).toEqual([
			'Gen',
			'math/hot',
		]);
	});
});
