/*
 * Wiki page lists kept in IndexedDB between visits, so a large wiki's page tree shows at once
 * while the slow `GET …/wikis` refreshes it in the background. Holds page titles and slugs only,
 * never page content. Stored per GitLab instance, root group, user and wiki; at most MAX_LISTS
 * lists (least recently used dropped). Everything is removed when the live connection changes or
 * ends. Demo mode stores nothing unless the demo wiki settings ask for it (for the tests).
 */
import { entriesToDrop } from '../lib/lru';
import { connection, type Connection } from './connection';
import { demoWikiSettings } from './mock/router';
import type { WikiPageMeta } from './types';

const DB_NAME = 'gle-cache';
const STORE = 'wiki-pages';
export const MAX_LISTS = 30;

export interface StoredPageList { key: string; pages: WikiPageMeta[]; savedAt: number; usedAt: number }

let dbp: Promise<IDBDatabase | null> | null = null;
function openDb(): Promise<IDBDatabase | null> {
  dbp ??= new Promise((resolve) => {
    if (typeof indexedDB === 'undefined') { resolve(null); return; }
    try {
      const r = indexedDB.open(DB_NAME, 1);
      r.onupgradeneeded = () => { r.result.createObjectStore(STORE, { keyPath: 'key' }); };
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => resolve(null);
      r.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbp;
}
const done = <T,>(r: IDBRequest<T>) => new Promise<T>((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
/** Runs `fn` on the store; storage problems (private mode, quota, blocked) mean "no stored list", never an error. */
async function withStore<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => Promise<T>): Promise<T | null> {
  const db = await openDb();
  if (!db) return null;
  try { return await fn(db.transaction(STORE, mode).objectStore(STORE)); } catch { return null; }
}

/** Whether page lists may be stored for this connection. */
export const canStorePageLists = (c: Connection) => c.mode === 'live' || demoWikiSettings().persistLists;
/** Where a wiki's list is stored: instance, root group, user and wiki, so different users never share one. */
export const pageListKey = (c: Connection, userId: number, space: string) =>
  `${c.mode === 'live' ? `${c.base}|${c.root}` : 'demo'}|u${userId}|${space}`;

export async function readPageList(key: string): Promise<StoredPageList | null> {
  return withStore('readwrite', async (s) => {
    const hit = (await done(s.get(key))) as StoredPageList | undefined;
    if (!hit) return null;
    s.put({ ...hit, usedAt: Date.now() });
    return hit;
  });
}

export async function savePageList(key: string, pages: WikiPageMeta[]): Promise<void> {
  const now = Date.now();
  await withStore('readwrite', async (s) => {
    await done(s.put({ key, pages: pages.map(({ slug, title, format }) => ({ slug, title, format })), savedAt: now, usedAt: now } satisfies StoredPageList));
    const all = (await done(s.getAll())) as StoredPageList[];
    for (const k of entriesToDrop(all, MAX_LISTS)) s.delete(k);
  });
}

export async function clearPageLists(): Promise<void> {
  await withStore('readwrite', (s) => done(s.clear()).then(() => undefined));
}

// Disconnecting, or switching to another instance, group or token, removes every stored list.
const identity = (c: Connection) => (c.mode === 'live' ? `live|${c.base}|${c.root}|${c.token}` : 'demo');
let lastIdentity = identity(connection.get());
connection.subscribe(() => {
  const next = identity(connection.get());
  if (next !== lastIdentity && lastIdentity.startsWith('live|')) void clearPageLists();
  lastIdentity = next;
});
