import {
	TranslationLookup,
	ZoteroItemJson,
} from '../../../src/services/digest-translate';
import {
	DigestHttp,
	DigestHttpRequest,
	DigestHttpResponse,
	DigestRecord,
} from '../../../src/services/digest-types';
import {
	ZoteroExistingLookup,
	ZoteroLocalClient,
	ZoteroWriteResult,
	acceptRecord,
	buildCollectionList,
	directionTags,
	prepareLookupItem,
} from '../../../src/services/digest-zotero';

type Reply = Partial<DigestHttpResponse> | Error;

const SERVER_ID = 'sDkJLP2UTvTm';
const COLLECTIONS = [
	{ key: 'C2', data: { key: 'C2', name: 'Architecture', parentCollection: 'C1' } },
	{ key: 'C1', data: { key: 'C1', name: 'infrastructure', parentCollection: false } },
	{ key: 'C3', data: { key: 'C3', name: 'Visualisation', parentCollection: false } },
];
const WRITE_OK = JSON.stringify({
	successful: { '0': { key: 'ALAWJ7PH' } },
	success: { '0': 'ALAWJ7PH' },
	unchanged: {},
	failed: {},
});

function setup(
	routes: Partial<Record<'collections' | 'authorize' | 'items', Reply[]>>
) {
	const requests: DigestHttpRequest[] = [];
	const queues = {
		collections: [...(routes.collections ?? [])],
		authorize: [...(routes.authorize ?? [])],
		items: [...(routes.items ?? [])],
	};
	const http: DigestHttp = async (request) => {
		requests.push(request);
		const route = request.url.endsWith('/collections')
			? 'collections'
			: request.url.endsWith('/authorize')
				? 'authorize'
				: 'items';
		const reply = queues[route].shift();
		if (!reply) throw new Error(`unexpected request to ${route}`);
		if (reply instanceof Error) throw reply;
		return { status: 200, text: '', headers: {}, ...reply };
	};
	const keys = { value: null as string | null };
	const client = new ZoteroLocalClient(http, () => 23119, {
		get: async () => keys.value,
		set: async (key) => {
			keys.value = key;
		},
	});
	const sent = (route: string) =>
		requests.filter((request) => request.url.endsWith(`/${route}`));
	return { client, requests, keys, sent };
}

const collectionsOk: Reply = {
	headers: { 'Zotero-Server-ID': SERVER_ID },
	text: JSON.stringify(COLLECTIONS),
};
const authorizeOk = (remember: boolean): Reply => ({
	text: JSON.stringify({ key: 'local-key', remember }),
});

describe('buildCollectionList', () => {
	it('orders collections as a tree with full paths', () => {
		expect(buildCollectionList(COLLECTIONS)).toEqual([
			{ key: 'C1', name: 'infrastructure', path: 'infrastructure', depth: 0 },
			{
				key: 'C2',
				name: 'Architecture',
				path: 'infrastructure / Architecture',
				depth: 1,
			},
			{ key: 'C3', name: 'Visualisation', path: 'Visualisation', depth: 0 },
		]);
	});

	it('accepts flat entries and skips unusable ones', () => {
		expect(
			buildCollectionList([
				{ key: 'A', name: 'Flat' },
				{ key: 'B', data: { name: 3 } },
				{ data: { name: 'No key' } },
				null,
				{ key: 'D', data: { name: 'Orphan', parentCollection: 'GONE' } },
			]).map((collection) => collection.path)
		).toEqual(['Flat', 'Orphan']);
		expect(buildCollectionList('nope')).toEqual([]);
	});

	it('does not loop on cyclic parents', () => {
		const list = buildCollectionList([
			{ key: 'A', data: { name: 'a', parentCollection: 'B' } },
			{ key: 'B', data: { name: 'b', parentCollection: 'A' } },
		]);

		expect(list.map((collection) => collection.path).sort()).toEqual([
			'a / b',
			'b / a',
		]);
	});
});

describe('item builders', () => {
	it('builds manual direction tags with the prefix', () => {
		expect(directionTags('dir/', ['llm', 'gpu'])).toEqual([
			{ tag: 'dir/llm' },
			{ tag: 'dir/gpu' },
		]);
	});

	it('replaces translator tags, strips non-API fields and sets the collection', () => {
		const looked: ZoteroItemJson = {
			key: '5385JXGT',
			version: 0,
			itemType: 'preprint',
			title: 'T',
			tags: [{ tag: 'cs.LG', type: 1 }],
			attachments: [],
			notes: [],
			seeAlso: [],
			id: 1,
			itemID: 2,
		};

		expect(prepareLookupItem(looked, [{ tag: 'dir/llm' }], ['C2'])).toEqual({
			itemType: 'preprint',
			title: 'T',
			tags: [{ tag: 'dir/llm' }],
			collections: ['C2'],
		});
		expect(prepareLookupItem(looked, [], []).collections).toEqual([]);
		expect(looked.key).toBe('5385JXGT');
	});
});

describe('ZoteroLocalClient.status', () => {
	it('returns the collections and sends the request headers', async () => {
		const { client, requests } = setup({ collections: [collectionsOk] });

		const status = await client.status();

		expect(status.state).toBe('online');
		expect(status.state === 'online' && status.collections).toHaveLength(3);
		expect(requests[0]).toEqual({
			url: 'http://127.0.0.1:23119/api/users/0/collections',
			method: 'GET',
			headers: {
				'Zotero-API-Version': '3',
				'Zotero-Allowed-Request': '1',
				'User-Agent': 'obsidian/zotero',
			},
		});
	});

	it.each<[string, Reply, object]>([
		['offline when the request fails', new Error('refused'), { state: 'offline' }],
		[
			'disabled for HTTP 403',
			{ status: 403, text: 'Local API is not enabled' },
			{ state: 'disabled' },
		],
		[
			'an error for another status',
			{ status: 500 },
			{ state: 'error', message: 'Zotero answered HTTP 500' },
		],
		[
			'an error for an unreadable body',
			{ text: 'not json' },
			{
				state: 'error',
				message: 'Zotero returned an unreadable collection list',
			},
		],
	])('reports %s', async (_name, reply, expected) => {
		const { client } = setup({ collections: [reply] });

		expect(await client.status()).toEqual(expected);
	});
});

describe('ZoteroLocalClient.createItem', () => {
	const item: ZoteroItemJson = { itemType: 'preprint', title: 'T' };

	it('probes, authorizes with the server id, then writes the item', async () => {
		const { client, sent, keys } = setup({
			collections: [collectionsOk],
			authorize: [authorizeOk(true)],
			items: [{ text: WRITE_OK }],
		});

		expect(await client.createItem(item)).toEqual({ ok: true, key: 'ALAWJ7PH' });

		const authorize = sent('authorize')[0];
		expect(authorize.headers?.['Zotero-Server-ID']).toBe(SERVER_ID);
		expect(JSON.parse(authorize.body ?? '{}')).toEqual({
			appName: 'Obsidian Paper Digest',
		});
		const write = sent('items')[0];
		expect(write.url).toBe('http://127.0.0.1:23119/api/users/0/items');
		expect(write.headers).toMatchObject({
			'Zotero-API-Key': 'local-key',
			'Zotero-Server-ID': SERVER_ID,
			'Content-Type': 'application/json',
		});
		expect(JSON.parse(write.body ?? '[]')).toEqual([item]);
		expect(keys.value).toBe('local-key');
	});

	it('does not store a single-use key', async () => {
		const { client, keys } = setup({
			collections: [collectionsOk],
			authorize: [authorizeOk(false)],
			items: [{ text: WRITE_OK }],
		});

		expect((await client.createItem(item)).ok).toBe(true);
		expect(keys.value).toBeNull();
	});

	it('reuses a stored key and the known server id', async () => {
		const { client, keys, sent } = setup({
			collections: [collectionsOk],
			items: [{ text: WRITE_OK }, { text: WRITE_OK }],
		});
		keys.value = 'stored';
		await client.status();

		await client.createItem(item);
		await client.createItem(item);

		expect(sent('collections')).toHaveLength(1);
		expect(sent('authorize')).toHaveLength(0);
		expect(sent('items')[1].headers?.['Zotero-API-Key']).toBe('stored');
	});

	it('re-authorizes once when the stored key is refused', async () => {
		const { client, keys, sent } = setup({
			collections: [collectionsOk],
			authorize: [authorizeOk(true)],
			items: [{ status: 401 }, { text: WRITE_OK }],
		});
		keys.value = 'stale';

		expect(await client.createItem(item)).toEqual({ ok: true, key: 'ALAWJ7PH' });
		expect(
			sent('items').map((request) => request.headers?.['Zotero-API-Key'])
		).toEqual(['stale', 'local-key']);
		expect(keys.value).toBe('local-key');
	});

	it('reads the key from the successful map when success is absent', async () => {
		const { client } = setup({
			collections: [collectionsOk],
			authorize: [authorizeOk(true)],
			items: [
				{ text: JSON.stringify({ successful: { '0': { key: 'FROMFULL' } } }) },
			],
		});

		expect(await client.createItem(item)).toEqual({ ok: true, key: 'FROMFULL' });
	});

	it.each<[string, Reply, string]>([
		[
			'a per-item failure',
			{
				text: JSON.stringify({
					success: {},
					failed: { '0': { message: 'Invalid field' } },
				}),
			},
			'Zotero rejected the item: Invalid field',
		],
		['an empty result', { text: '{}' }, 'Zotero did not report a created item'],
		['HTTP 403', { status: 403 }, 'Zotero local API is not enabled'],
		[
			'another status',
			{ status: 412, text: 'Server ID mismatch' },
			'Zotero refused the item (HTTP 412): Server ID mismatch',
		],
		['a failed request', new Error('socket hang up'), 'socket hang up'],
	])('reports %s', async (_name, reply, reason) => {
		const { client } = setup({
			collections: [collectionsOk],
			authorize: [authorizeOk(true)],
			items: [reply],
		});

		expect(await client.createItem(item)).toEqual({ ok: false, reason });
	});

	it('fails when Zotero cannot be probed', async () => {
		const { client } = setup({ collections: [new Error('refused')] });

		expect(await client.createItem(item)).toEqual({
			ok: false,
			reason: 'Zotero is not reachable',
		});
	});

	it.each<[string, Reply, string]>([
		[
			'no local writes',
			{ status: 404 },
			'This Zotero version does not support local writes',
		],
		[
			'a disabled local API',
			{ status: 403, text: 'Local API is not enabled' },
			'Zotero local API is not enabled',
		],
		[
			'a denied prompt',
			{ status: 403, text: '{"denied":true}' },
			'Write access was denied in Zotero',
		],
		['another status', { status: 428 }, 'Zotero authorization failed (HTTP 428)'],
		['a missing key', { text: '{}' }, 'Zotero returned no write key'],
	])('reports authorization with %s', async (_name, reply, reason) => {
		const { client } = setup({ collections: [collectionsOk], authorize: [reply] });

		expect(await client.createItem(item)).toEqual({ ok: false, reason });
	});

	it('sends an empty server id when Zotero did not return one', async () => {
		const { client, sent } = setup({
			collections: [{ text: '[]' }],
			authorize: [authorizeOk(true)],
			items: [{ text: WRITE_OK }],
		});

		await client.createItem(item);

		expect(sent('authorize')[0].headers?.['Zotero-Server-ID']).toBe('');
		expect(sent('items')[0].headers?.['Zotero-Server-ID']).toBe('');
	});
});

describe('ZoteroLocalClient.findExisting', () => {
	const PORT = 24119;
	const DOI = '10.1000/xyz123';
	const TITLE = 'Paged Attention for Serving';
	const PAGE_URL = 'https://example.org/papers/42';
	const record: DigestRecord = {
		key: 'k1',
		title: TITLE,
		doi: DOI,
		url: PAGE_URL,
		status: 'unchecked',
		added_at: '2026-11-01T00:00:00.000Z',
	};

	/** A Zotero API item as /items/top returns it. */
	const zItem = (key: string, data: Record<string, unknown> = {}) => ({
		key,
		version: 7,
		library: { type: 'user', id: 0 },
		data: {
			key,
			version: 7,
			itemType: 'journalArticle',
			title: '',
			DOI: '',
			url: '',
			extra: '',
			...data,
		},
	});

	type Answer = (params: URLSearchParams) => Reply;

	/** Answers each search from a map keyed by `qmode|q`; anything else is `[]`. */
	const byQuery =
		(results: Record<string, unknown[]>): Answer =>
		(params) => ({
			text: JSON.stringify(
				results[`${params.get('qmode')}|${params.get('q')}`] ?? []
			),
		});

	function searchSetup(answer: Answer) {
		const requests: DigestHttpRequest[] = [];
		const http: DigestHttp = async (request) => {
			requests.push(request);
			const reply = answer(new URL(request.url).searchParams);
			if (reply instanceof Error) throw reply;
			return { status: 200, text: '[]', headers: {}, ...reply };
		};
		const client = new ZoteroLocalClient(http, () => PORT, {
			get: async () => null,
			set: async () => undefined,
		});
		const queries = () =>
			requests.map((request) => {
				const params = new URL(request.url).searchParams;
				return [params.get('qmode'), params.get('q')];
			});
		const find = (r: DigestRecord = record): Promise<ZoteroExistingLookup> =>
			client.findExisting(r);
		return { client, requests, queries, find };
	}

	it('matches by DOI with one everything-mode search sent like status()', async () => {
		const { requests, queries, find } = searchSetup(
			byQuery({
				[`everything|${DOI}`]: [
					zItem('DOIKEY', {
						title: 'Stored Title',
						DOI: '10.1000/XYZ123',
						url: 'https://publisher.example/x',
					}),
				],
			})
		);

		expect(await find()).toEqual({
			ok: true,
			match: {
				key: 'DOIKEY',
				title: 'Stored Title',
				doi: '10.1000/XYZ123',
				url: 'https://publisher.example/x',
				by: 'doi',
			},
		});
		expect(requests).toHaveLength(1);
		const sent = new URL(requests[0].url);
		expect(`${sent.origin}${sent.pathname}`).toBe(
			`http://127.0.0.1:${PORT}/api/users/0/items/top`
		);
		expect(requests[0].method).toBe('GET');
		expect(requests[0].headers).toEqual({
			'Zotero-API-Version': '3',
			'Zotero-Allowed-Request': '1',
			'User-Agent': 'obsidian/zotero',
		});
		expect(queries()).toEqual([['everything', DOI]]);
	});

	it('falls back to the title when the DOI step only finds another DOI, then stops', async () => {
		const quoted = { ...record, title: 'The "Paged" Attention Kernel' };
		const preprint = zItem('ARXIV1', {
			itemType: 'preprint',
			title: 'The "Paged" Attention Kernel',
			DOI: '10.48550/arXiv.2309.06180',
			url: 'https://arxiv.org/abs/2309.06180',
		});
		const { queries, find } = searchSetup(
			byQuery({
				[`everything|${DOI}`]: [preprint],
				'titleCreatorYear|The Paged Attention Kernel': [preprint],
			})
		);

		expect(await find(quoted)).toEqual({
			ok: true,
			match: {
				key: 'ARXIV1',
				title: 'The "Paged" Attention Kernel',
				doi: '10.48550/arXiv.2309.06180',
				url: 'https://arxiv.org/abs/2309.06180',
				by: 'title',
			},
		});
		expect(queries()).toEqual([
			['everything', DOI],
			['titleCreatorYear', 'The Paged Attention Kernel'],
		]);
	});

	it('falls back to the URL when DOI and title find nothing', async () => {
		const { queries, find } = searchSetup(
			byQuery({
				[`titleCreatorYear|${TITLE}`]: [zItem('NEAR', { title: `${TITLE}.` })],
				[`everything|${PAGE_URL}`]: [
					zItem('BYURL', {
						title: 'Stored under another title',
						url: PAGE_URL,
					}),
				],
			})
		);

		expect(await find()).toEqual({
			ok: true,
			match: {
				key: 'BYURL',
				title: 'Stored under another title',
				url: PAGE_URL,
				by: 'url',
			},
		});
		expect(queries()).toEqual([
			['everything', DOI],
			['titleCreatorYear', TITLE],
			['everything', PAGE_URL],
		]);
	});

	it('reports no match after all three steps find nothing', async () => {
		const { queries, find } = searchSetup(byQuery({}));

		const result = await find();

		expect(result).toEqual({ ok: true });
		expect(result.ok && result.match).toBeFalsy();
		expect(queries()).toEqual([
			['everything', DOI],
			['titleCreatorYear', TITLE],
			['everything', PAGE_URL],
		]);
	});

	it('skips the DOI search without a DOI and the URL search without a URL', async () => {
		const titleOnly = searchSetup(byQuery({}));
		expect(
			await titleOnly.find({ ...record, doi: undefined, url: undefined })
		).toEqual({ ok: true });
		expect(titleOnly.queries()).toEqual([['titleCreatorYear', TITLE]]);

		const noUrl = searchSetup(byQuery({}));
		expect(await noUrl.find({ ...record, url: undefined })).toEqual({ ok: true });
		expect(noUrl.queries()).toEqual([
			['everything', DOI],
			['titleCreatorYear', TITLE],
		]);

		const noDoi = searchSetup(
			byQuery({ [`everything|${PAGE_URL}`]: [zItem('U', { url: PAGE_URL })] })
		);
		expect(await noDoi.find({ ...record, doi: undefined })).toMatchObject({
			ok: true,
			match: { key: 'U', by: 'url' },
		});
		expect(noDoi.queries()).toEqual([
			['titleCreatorYear', TITLE],
			['everything', PAGE_URL],
		]);
	});

	it('gives an empty title and leaves out an empty URL in the match', async () => {
		const { find } = searchSetup(
			byQuery({
				[`everything|${DOI}`]: [
					{ key: 'BARE', data: { key: 'BARE', itemType: 'book', DOI } },
				],
			})
		);

		expect(await find()).toEqual({
			ok: true,
			match: { key: 'BARE', title: '', doi: DOI, by: 'doi' },
		});
	});

	describe('DOI equality', () => {
		it.each<[string, string, string]>([
			['case and surrounding spaces', '10.1000/ABC.def', '  10.1000/abc.DEF '],
			[
				'an https://doi.org/ prefix',
				'10.1000/abc.def',
				'https://doi.org/10.1000/abc.def',
			],
			[
				'an http://dx.doi.org/ prefix',
				'10.1000/abc.def',
				'http://dx.doi.org/10.1000/ABC.DEF',
			],
			[
				'an https://dx.doi.org/ prefix',
				'10.1000/abc.def',
				'https://dx.doi.org/10.1000/abc.def',
			],
			[
				'an http://doi.org/ prefix',
				'10.1000/abc.def',
				'http://doi.org/10.1000/abc.def',
			],
			['a doi: prefix', '10.1000/abc.def', 'doi:10.1000/abc.def'],
			[
				'a prefix on the record side',
				'https://doi.org/10.1000/ABC.def',
				'10.1000/abc.def',
			],
		])('matches despite %s', async (_name, recordDoi, itemDoi) => {
			const { find, queries } = searchSetup(
				byQuery({
					[`everything|${recordDoi}`]: [zItem('D1', { DOI: itemDoi })],
				})
			);

			expect(await find({ ...record, doi: recordDoi })).toMatchObject({
				ok: true,
				match: { key: 'D1', by: 'doi' },
			});
			expect(queries()).toHaveLength(1);
		});

		it.each<[string, string]>([
			['an arXiv DOI for a publisher DOI', '10.48550/arXiv.xyz123'],
			['a DOI that only starts the same', '10.1000/xyz12'],
			['a DOI that only ends the same', '10.1000/xyz1234'],
		])('does not match %s', async (_name, itemDoi) => {
			const { find, queries } = searchSetup(
				byQuery({ [`everything|${DOI}`]: [zItem('OTHER', { DOI: itemDoi })] })
			);

			expect(await find({ ...record, url: undefined })).toEqual({ ok: true });
			expect(queries()).toHaveLength(2);
		});

		it('reads the DOI from a DOI line in extra', async () => {
			const { find } = searchSetup(
				byQuery({
					[`everything|${DOI}`]: [
						{
							key: 'EXTRA1',
							data: {
								key: 'EXTRA1',
								itemType: 'conferencePaper',
								title: 'Stored Paper',
								extra: `arXiv: 2309.06180\nDOI: ${DOI.toUpperCase()}\nCitation Key: x2026`,
							},
						},
					],
				})
			);

			expect(await find()).toMatchObject({
				ok: true,
				match: { key: 'EXTRA1', title: 'Stored Paper', by: 'doi' },
			});
		});

		it('does not take a different DOI in extra as a match', async () => {
			const { find } = searchSetup(
				byQuery({
					[`everything|${DOI}`]: [
						zItem('EXTRA2', { extra: 'DOI: 10.48550/arXiv.xyz123' }),
					],
				})
			);

			expect(await find({ ...record, url: undefined })).toEqual({ ok: true });
		});

		it.each<[string, Record<string, unknown>]>([
			['a doi: prefix followed by a space', { DOI: `doi: ${DOI}` }],
			['an upper-case DOI: prefix', { DOI: `DOI:${DOI.toUpperCase()}` }],
			['a lower-case doi line in extra', { extra: `doi: ${DOI}` }],
		])('also matches %s', async (_name, fields) => {
			const { find } = searchSetup(
				byQuery({ [`everything|${DOI}`]: [zItem('LOOSE', fields)] })
			);

			expect(await find()).toMatchObject({
				ok: true,
				match: { key: 'LOOSE', by: 'doi' },
			});
		});
	});

	describe('title equality', () => {
		it.each<[string, string]>([
			['case', 'paged attention FOR serving'],
			['surrounding spaces', `   ${TITLE}  `],
			['runs of whitespace', 'Paged   Attention\tfor\n Serving'],
		])('matches despite %s', async (_name, itemTitle) => {
			const { find } = searchSetup(
				byQuery({
					[`titleCreatorYear|${TITLE}`]: [zItem('T1', { title: itemTitle })],
				})
			);

			expect(await find({ ...record, doi: undefined, url: undefined })).toEqual({
				ok: true,
				match: { key: 'T1', title: itemTitle, by: 'title' },
			});
		});

		it.each<[string, string]>([
			['a trailing period', `${TITLE}.`],
			['a dash for a space', 'Paged-Attention for Serving'],
			['an added colon', 'Paged Attention: for Serving'],
			['an extra word', `${TITLE} Revisited`],
			['a missing word', 'Paged Attention Serving'],
		])('does not match %s', async (_name, itemTitle) => {
			const { find } = searchSetup(
				byQuery({
					[`titleCreatorYear|${TITLE}`]: [zItem('T2', { title: itemTitle })],
				})
			);

			expect(await find({ ...record, doi: undefined, url: undefined })).toEqual({
				ok: true,
			});
		});
	});

	describe('URL equality', () => {
		it.each<[string, string, string]>([
			['a trailing slash on the item', PAGE_URL, `${PAGE_URL}/`],
			['a trailing slash on the record', `${PAGE_URL}/`, PAGE_URL],
			['surrounding spaces', PAGE_URL, `  ${PAGE_URL} `],
		])('matches despite %s', async (_name, recordUrl, itemUrl) => {
			const { find } = searchSetup(
				byQuery({
					[`everything|${recordUrl}`]: [zItem('U1', { url: itemUrl })],
				})
			);

			expect(await find({ ...record, doi: undefined, url: recordUrl })).toEqual({
				ok: true,
				match: { key: 'U1', title: '', url: itemUrl, by: 'url' },
			});
		});

		it.each<[string, string]>([
			['a different case', 'https://example.org/Papers/42'],
			['another scheme', 'http://example.org/papers/42'],
			['a query string', `${PAGE_URL}?ref=feed`],
			['two trailing slashes', `${PAGE_URL}//`],
		])('does not match %s', async (_name, itemUrl) => {
			const { find } = searchSetup(
				byQuery({ [`everything|${PAGE_URL}`]: [zItem('U2', { url: itemUrl })] })
			);

			expect(await find({ ...record, doi: undefined })).toEqual({ ok: true });
		});
	});

	it('ignores note, attachment and annotation items', async () => {
		const children = (field: Record<string, unknown>) =>
			['note', 'attachment', 'annotation'].map((itemType) =>
				zItem(`CHILD-${itemType}`, { itemType, ...field })
			);
		const { find, queries } = searchSetup(
			byQuery({
				[`everything|${DOI}`]: children({ DOI, extra: `DOI: ${DOI}` }),
				[`titleCreatorYear|${TITLE}`]: children({ title: TITLE }),
				[`everything|${PAGE_URL}`]: children({ url: PAGE_URL }),
			})
		);

		expect(await find()).toEqual({ ok: true });
		expect(queries()).toHaveLength(3);
	});

	it('takes the regular item after skipped child items', async () => {
		const { find } = searchSetup(
			byQuery({
				[`everything|${DOI}`]: [
					zItem('ATT', { itemType: 'attachment', DOI }),
					zItem('REAL', { DOI }),
				],
			})
		);

		expect(await find()).toMatchObject({
			ok: true,
			match: { key: 'REAL', by: 'doi' },
		});
	});

	it.each<[string, Reply, string]>([
		[
			'HTTP 403',
			{ status: 403, text: 'Local API is not enabled' },
			'Zotero local API is not enabled',
		],
		[
			'another status',
			{ status: 500, text: 'boom' },
			'Zotero search failed (HTTP 500)',
		],
		[
			'a failed request',
			new Error('connect ECONNREFUSED'),
			'Zotero is not reachable',
		],
		[
			'an unreadable body',
			{ text: 'not json' },
			'Zotero returned an unreadable search result',
		],
	])('stops at the first search and reports %s', async (_name, reply, reason) => {
		const { find, requests } = searchSetup(() => reply);

		expect(await find()).toEqual({ ok: false, reason });
		expect(requests).toHaveLength(1);
	});

	it('stops when a later step fails', async () => {
		const { find, queries } = searchSetup((params) =>
			params.get('qmode') === 'titleCreatorYear'
				? { status: 500 }
				: { text: '[]' }
		);

		expect(await find()).toEqual({
			ok: false,
			reason: 'Zotero search failed (HTTP 500)',
		});
		expect(queries()).toEqual([
			['everything', DOI],
			['titleCreatorYear', TITLE],
		]);
	});

	it('treats a JSON body that is not a list as no candidates and goes on', async () => {
		const { find, queries } = searchSetup(() => ({ text: '{}' }));

		expect(await find()).toEqual({ ok: true });
		expect(queries()).toEqual([
			['everything', DOI],
			['titleCreatorYear', TITLE],
			['everything', PAGE_URL],
		]);
	});
});

describe('acceptRecord', () => {
	const record: DigestRecord = {
		key: '10.1000/a',
		title: 'Title',
		doi: '10.1000/a',
		status: 'unchecked',
		added_at: '2026-11-01T00:00:00.000Z',
	};
	const tags = [{ tag: 'dir/llm' }];

	function deps(
		lookup: TranslationLookup,
		write: ZoteroWriteResult = { ok: true, key: 'ZK' }
	) {
		const created: ZoteroItemJson[] = [];
		return {
			created,
			lookup: jest.fn(async () => lookup),
			createItem: jest.fn(async (item: ZoteroItemJson) => {
				created.push(item);
				return write;
			}),
		};
	}

	it('looks the DOI up and writes the prepared item', async () => {
		const d = deps({
			ok: true,
			item: { itemType: 'preprint', key: 'X', tags: [{ tag: 'a' }] },
		});

		expect(await acceptRecord(d, record, tags, ['C2', 'C3'])).toEqual({
			ok: true,
			key: 'ZK',
		});
		expect(d.lookup).toHaveBeenCalledWith('10.1000/a');
		expect(d.created[0]).toEqual({
			itemType: 'preprint',
			tags,
			collections: ['C2', 'C3'],
		});
	});

	it('writes nothing when the paper has no DOI', async () => {
		const d = deps({ ok: true, item: { itemType: 'preprint' } });

		expect(
			await acceptRecord(d, { ...record, doi: undefined }, tags, ['C2'])
		).toEqual({
			ok: false,
			reason: 'This paper has no DOI to look up',
		});
		expect(d.lookup).not.toHaveBeenCalled();
		expect(d.createItem).not.toHaveBeenCalled();
	});

	it('writes nothing when the lookup fails', async () => {
		const d = deps({ ok: false, reason: 'Lookup found nothing for 10.1000/a' });

		expect(await acceptRecord(d, record, tags, ['C2'])).toEqual({
			ok: false,
			reason: 'Lookup found nothing for 10.1000/a',
		});
		expect(d.createItem).not.toHaveBeenCalled();
	});

	it('reports a failed write', async () => {
		const d = deps(
			{ ok: true, item: { itemType: 'preprint' } },
			{ ok: false, reason: 'Zotero rejected the item: x' }
		);

		expect(await acceptRecord(d, record, tags, [])).toEqual({
			ok: false,
			reason: 'Zotero rejected the item: x',
		});
	});
});
