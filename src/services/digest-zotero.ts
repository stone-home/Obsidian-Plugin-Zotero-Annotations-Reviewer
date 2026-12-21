import { TranslationLookup, ZoteroItemJson } from './digest-translate';
import {
	DigestHttp,
	DigestHttpResponse,
	DigestRecord,
	getHeader,
} from './digest-types';

const APP_NAME = 'Obsidian Paper Digest';
const BASE_HEADERS: Record<string, string> = {
	'Zotero-API-Version': '3',
	'Zotero-Allowed-Request': '1',
	'User-Agent': 'obsidian/zotero',
};
/** Fields a translator may emit that the Zotero write API does not accept. */
const NON_API_FIELDS = [
	'key',
	'version',
	'attachments',
	'notes',
	'seeAlso',
	'id',
	'itemID',
];
/** A Zotero collection, with its full path for display. */
export type ZoteroCollection = {
	key: string;
	name: string;
	path: string;
	depth: number;
};

/** What the local Zotero answered when probed. */
export type ZoteroStatus =
	| { state: 'online'; collections: ZoteroCollection[] }
	| { state: 'offline' }
	| { state: 'disabled' }
	| { state: 'error'; message: string };

/** Outcome of creating an item. */
export type ZoteroWriteResult =
	{ ok: true; key: string } | { ok: false; reason: string };

/** Persistence of the local API key (secret storage in production). */
export type ZoteroKeyStore = {
	get(): Promise<string | null>;
	set(key: string | null): Promise<void>;
};

/** Outcome of the accept pipeline. */
export type DigestAcceptResult =
	{ ok: true; key: string } | { ok: false; reason: string };

/** The field by which a library item was found to be the same paper. */
export type ZoteroMatchField = NonNullable<DigestRecord['found_in_zotero']>;

/** A library item that is the same paper as a digest record. */
export type ZoteroExistingItem = {
	key: string;
	title: string;
	doi?: string;
	url?: string;
	by: ZoteroMatchField;
};

/** Outcome of looking a paper up in the local library. */
export type ZoteroExistingLookup =
	{ ok: true; match?: ZoteroExistingItem } | { ok: false; reason: string };

type LibraryItem = { key: string; data: Record<string, unknown> };
type LibrarySearch = { ok: true; items: LibraryItem[] } | { ok: false; reason: string };

const CHILD_ITEM_TYPES = new Set(['note', 'attachment', 'annotation']);
const DOI_PREFIX = /^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:)/;

const textOf = (value: unknown): string => (typeof value === 'string' ? value : '');

/** DOIs are case-insensitive; a resolver or `doi:` prefix is not part of the DOI. */
function normaliseDoi(value: string): string {
	return value.trim().toLowerCase().replace(DOI_PREFIX, '').trim();
}

function normaliseTitle(value: string): string {
	return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

function normaliseUrl(value: string): string {
	const url = value.trim();
	return url.endsWith('/') ? url.slice(0, -1) : url;
}

/** The item's DOI field plus any `DOI:` line in Extra (types without a DOI field). */
function itemDois(data: Record<string, unknown>): string[] {
	const dois = [textOf(data.DOI)];
	for (const line of textOf(data.extra).split(/\r?\n/)) {
		const found = /^\s*DOI:\s*(\S+)/i.exec(line);
		if (found) dois.push(found[1]);
	}
	return dois;
}

/** Strict equality per field: only case, spacing and the listed prefixes are ignored. */
const SAME_PAPER: Record<
	ZoteroMatchField,
	(record: DigestRecord, data: Record<string, unknown>) => boolean
> = {
	doi: (record, data) =>
		itemDois(data).some(
			(doi) => normaliseDoi(doi) === normaliseDoi(record.doi ?? '')
		),
	title: (record, data) =>
		normaliseTitle(textOf(data.title)) === normaliseTitle(record.title),
	url: (record, data) =>
		normaliseUrl(textOf(data.url)) === normaliseUrl(record.url ?? ''),
};

/** Top-level regular items of a library search response. */
function readLibraryItems(parsed: unknown): LibraryItem[] {
	const items: LibraryItem[] = [];
	for (const entry of Array.isArray(parsed) ? parsed : []) {
		const data = entry?.data as Record<string, unknown> | undefined;
		if (typeof data !== 'object' || data === null) continue;
		const key = typeof entry.key === 'string' ? entry.key : data.key;
		if (typeof key !== 'string' || CHILD_ITEM_TYPES.has(textOf(data.itemType))) {
			continue;
		}
		items.push({ key, data });
	}
	return items;
}

/** Orders collections as a tree and gives each its full path. */
export function buildCollectionList(raw: unknown): ZoteroCollection[] {
	type Node = { key: string; name: string; parent: string | null };
	const nodes = new Map<string, Node>();
	for (const entry of Array.isArray(raw) ? raw : []) {
		const data = (entry?.data ?? entry) as Record<string, unknown> | undefined;
		const key = entry?.key ?? data?.key;
		if (typeof key !== 'string' || typeof data?.name !== 'string') continue;
		const parent =
			typeof data.parentCollection === 'string' ? data.parentCollection : null;
		nodes.set(key, { key, name: data.name, parent });
	}
	const resolve = (node: Node, seen: Set<string>): string[] => {
		const parent = node.parent ? nodes.get(node.parent) : undefined;
		if (!parent || seen.has(parent.key)) return [node.name];
		seen.add(parent.key);
		return [...resolve(parent, seen), node.name];
	};
	return Array.from(nodes.values())
		.map((node) => {
			const names = resolve(node, new Set([node.key]));
			return {
				key: node.key,
				name: node.name,
				path: names.join(' / '),
				depth: names.length - 1,
			};
		})
		.sort((a, b) => a.path.localeCompare(b.path));
}

/** Tags written for the chosen research directions. */
export function directionTags(prefix: string, directions: string[]): { tag: string }[] {
	return directions.map((id) => ({ tag: prefix + id }));
}

/**
 * Prepares a looked-up item for writing: translator tags are replaced by the
 * direction tags and the item is placed in the chosen collections (none
 * leaves it at the library root).
 */
export function prepareLookupItem(
	item: ZoteroItemJson,
	tags: { tag: string }[],
	collectionKeys: string[]
): ZoteroItemJson {
	const prepared: ZoteroItemJson = { ...item };
	for (const field of NON_API_FIELDS) delete prepared[field];
	prepared.tags = tags;
	prepared.collections = [...collectionKeys];
	return prepared;
}

/** Client of the local API served by a running Zotero. */
export class ZoteroLocalClient {
	private serverId: string | undefined;

	constructor(
		private readonly http: DigestHttp,
		private readonly getPort: () => number,
		private readonly keys: ZoteroKeyStore
	) {}

	private url(path: string): string {
		return `http://127.0.0.1:${this.getPort()}${path}`;
	}

	/**
	 * Probes Zotero and reads its collections. The same request also yields
	 * the server id that write requests must carry.
	 */
	async status(): Promise<ZoteroStatus> {
		let response: DigestHttpResponse;
		try {
			response = await this.http({
				url: this.url('/api/users/0/collections'),
				method: 'GET',
				headers: BASE_HEADERS,
			});
		} catch {
			return { state: 'offline' };
		}
		if (response.status === 403) return { state: 'disabled' };
		if (response.status !== 200) {
			return {
				state: 'error',
				message: `Zotero answered HTTP ${response.status}`,
			};
		}
		this.serverId = getHeader(response.headers, 'Zotero-Server-ID');
		try {
			return {
				state: 'online',
				collections: buildCollectionList(JSON.parse(response.text)),
			};
		} catch {
			return {
				state: 'error',
				message: 'Zotero returned an unreadable collection list',
			};
		}
	}

	/**
	 * Asks Zotero for a write key; Zotero shows an approval prompt.
	 * @throws Error when the request is denied or writes are not supported.
	 */
	private async authorize(): Promise<string> {
		const response = await this.http({
			url: this.url('/api/local/authorize'),
			method: 'POST',
			contentType: 'application/json',
			headers: {
				...BASE_HEADERS,
				'Content-Type': 'application/json',
				'Zotero-Server-ID': this.serverId ?? '',
			},
			body: JSON.stringify({ appName: APP_NAME }),
		});
		if (response.status === 404) {
			throw new Error('This Zotero version does not support local writes');
		}
		if (response.status === 403) {
			throw new Error(
				response.text.includes('not enabled')
					? 'Zotero local API is not enabled'
					: 'Write access was denied in Zotero'
			);
		}
		if (response.status !== 200) {
			throw new Error(`Zotero authorization failed (HTTP ${response.status})`);
		}
		const body = JSON.parse(response.text) as { key?: string; remember?: boolean };
		if (!body.key) throw new Error('Zotero returned no write key');
		if (body.remember) await this.keys.set(body.key);
		return body.key;
	}

	private postItem(item: ZoteroItemJson, key: string): Promise<DigestHttpResponse> {
		return this.http({
			url: this.url('/api/users/0/items'),
			method: 'POST',
			contentType: 'application/json',
			headers: {
				...BASE_HEADERS,
				'Content-Type': 'application/json',
				'Zotero-API-Key': key,
				'Zotero-Server-ID': this.serverId ?? '',
			},
			body: JSON.stringify([item]),
		});
	}

	/** Creates one item and returns its Zotero key. */
	async createItem(item: ZoteroItemJson): Promise<ZoteroWriteResult> {
		try {
			if (!this.serverId) {
				const status = await this.status();
				if (status.state !== 'online') {
					return { ok: false, reason: 'Zotero is not reachable' };
				}
			}
			let key = (await this.keys.get()) ?? (await this.authorize());
			let response = await this.postItem(item, key);
			if (response.status === 401) {
				await this.keys.set(null);
				key = await this.authorize();
				response = await this.postItem(item, key);
			}
			if (response.status === 403) {
				return { ok: false, reason: 'Zotero local API is not enabled' };
			}
			if (response.status !== 200) {
				return {
					ok: false,
					reason: `Zotero refused the item (HTTP ${response.status}): ${response.text.slice(0, 200)}`,
				};
			}
			return this.readWriteResult(response.text);
		} catch (e) {
			return { ok: false, reason: (e as Error).message };
		}
	}

	/**
	 * Looks for the same paper in the library: by DOI, then title, then URL.
	 * Each step runs only when the earlier ones found nothing.
	 */
	async findExisting(record: DigestRecord): Promise<ZoteroExistingLookup> {
		const steps: [ZoteroMatchField, string | undefined, string][] = [
			['doi', record.doi, 'everything'],
			['title', record.title.replace(/"/g, ''), 'titleCreatorYear'],
			['url', record.url, 'everything'],
		];
		for (const [by, q, qmode] of steps) {
			if (!q?.trim()) continue;
			const found = await this.searchLibrary(q, qmode);
			if (!found.ok) return found;
			const item = found.items.find((entry) =>
				SAME_PAPER[by](record, entry.data)
			);
			if (!item) continue;
			const match: ZoteroExistingItem = {
				key: item.key,
				title: textOf(item.data.title),
				by,
			};
			if (textOf(item.data.DOI)) match.doi = textOf(item.data.DOI);
			if (textOf(item.data.url)) match.url = textOf(item.data.url);
			return { ok: true, match };
		}
		return { ok: true };
	}

	/** Runs a quick search over top-level items of the user library. */
	private async searchLibrary(q: string, qmode: string): Promise<LibrarySearch> {
		const params = new URLSearchParams({ q, qmode });
		let response: DigestHttpResponse;
		try {
			response = await this.http({
				url: this.url(`/api/users/0/items/top?${params.toString()}`),
				method: 'GET',
				headers: BASE_HEADERS,
			});
		} catch {
			return { ok: false, reason: 'Zotero is not reachable' };
		}
		if (response.status === 403) {
			return { ok: false, reason: 'Zotero local API is not enabled' };
		}
		if (response.status !== 200) {
			return {
				ok: false,
				reason: `Zotero search failed (HTTP ${response.status})`,
			};
		}
		try {
			return { ok: true, items: readLibraryItems(JSON.parse(response.text)) };
		} catch {
			return { ok: false, reason: 'Zotero returned an unreadable search result' };
		}
	}

	private readWriteResult(text: string): ZoteroWriteResult {
		const body = JSON.parse(text) as {
			success?: Record<string, string>;
			successful?: Record<string, { key?: string }>;
			failed?: Record<string, { message?: string; code?: number }>;
		};
		const key = body.success?.['0'] ?? body.successful?.['0']?.key;
		if (key) return { ok: true, key };
		const failure = body.failed?.['0'];
		return {
			ok: false,
			reason: failure?.message
				? `Zotero rejected the item: ${failure.message}`
				: 'Zotero did not report a created item',
		};
	}
}

/** The services the accept pipeline needs. */
export type DigestAcceptDeps = {
	lookup(identifier: string): Promise<TranslationLookup>;
	createItem(item: ZoteroItemJson): Promise<ZoteroWriteResult>;
};

/**
 * Creates the Zotero item for an accepted paper from the metadata its DOI
 * resolves to. Nothing is written when the lookup finds no metadata.
 */
export async function acceptRecord(
	deps: DigestAcceptDeps,
	record: DigestRecord,
	tags: { tag: string }[],
	collectionKeys: string[]
): Promise<DigestAcceptResult> {
	if (!record.doi) return { ok: false, reason: 'This paper has no DOI to look up' };
	const found = await deps.lookup(record.doi);
	if (!found.ok) return { ok: false, reason: found.reason };
	return deps.createItem(prepareLookupItem(found.item, tags, collectionKeys));
}
