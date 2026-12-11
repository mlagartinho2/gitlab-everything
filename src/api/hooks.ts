import { QueryClient, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo } from 'react';
import { DAY, HOUR, byDate } from '../lib/format';
import { createLimiter } from '../lib/limit';
import { applyPageChange } from '../lib/wiki/tree';
import { get, getAll, graphql, groupPath, write } from './client';
import {
  GROUP_MEMBERS_QUERY, GROUP_TREE_QUERY, PIPELINES_QUERY, gidNumber, projectGid, splitGroupMembers, toGroup, toPipeline, toProject,
  type GqlMember, type GroupMembersResult, type GroupTreeResult, type PipelinesResult,
} from './graphql';
import { connection, useConnection, type Connection } from './connection';
import { canStorePageLists, pageListKey, readPageList, savePageList } from './pageListCache';
import type { GitLabEvent, Group, Issue, Member, MergeRequest, Pipeline, Project, User, WikiPageMeta } from './types';

export const queryClient = new QueryClient({
  defaultOptions: { queries: { staleTime: 60_000, retry: 1, refetchOnWindowFocus: false } },
});

const connKey = (c: Connection) => (c.mode === 'demo' ? 'demo' : `${c.base}|${c.root}|${c.token.slice(-6)}`);
/** Query keys always start with the connection, so demo and live data never mix. */
export function useKey() {
  const c = useConnection();
  return connKey(c);
}

/* ---------- tree and scope ---------- */
export interface Tree {
  root: Group;
  groups: Group[];
  projects: Project[];
  projMap: Map<number, Project>;
}
export type Scope =
  | { type: 'group'; id: number; name: string; full_path: string; description?: string | null; web_url: string }
  | { type: 'project'; id: number; name: string; full_path: string; description?: string | null; web_url: string };

export const groupScope = (g: Group): Scope => ({ type: 'group', id: g.id, name: g.name, full_path: g.full_path, description: g.description, web_url: g.web_url });
export const projectScope = (p: Project): Scope => ({ type: 'project', id: p.id, name: p.name, full_path: p.path_with_namespace, description: p.description, web_url: p.web_url });
export const scopeBase = (s: Scope) => (s.type === 'group' ? groupPath(s.id) : `/projects/${s.id}`);
export const inGroup = (fullPath: string, g: { full_path: string }) => fullPath === g.full_path || fullPath.startsWith(g.full_path + '/');
/** Path relative to the root group, which is how the portal shows paths. */
export const relPath = (tree: Tree | undefined, p?: string) => {
  if (!p) return '';
  const r = tree?.root.full_path;
  return !r || p === r ? p : p.startsWith(r + '/') ? p.slice(r.length + 1) : p;
};

/** Connections whose GitLab refused a GraphQL query this session; they use REST from then on. */
const graphqlOff = new Set<string>();

/** Pages of 100 the group tree reads at most: 1,000 subgroups and 1,000 projects. */
const TREE_PAGES = 10;

/**
 * The root group with all its subgroups and unarchived projects. One GraphQL query, repeated with
 * cursors while either list has more pages; if GraphQL fails, the REST calls (root group, then
 * descendant groups and projects), and REST for the rest of the session.
 */
export async function loadTree(root: string, key = connKey(connection.get())): Promise<Tree> {
  if (!graphqlOff.has(key)) {
    try {
      return await loadTreeGraphql(root);
    } catch {
      graphqlOff.add(key);
    }
  }
  const g = await get<Group>(groupPath(root));
  const [groups, projects] = await Promise.all([
    getAll<Group>(`${groupPath(g.id)}/descendant_groups?all_available=true`, TREE_PAGES),
    getAll<Project>(`${groupPath(g.id)}/projects?include_subgroups=true&archived=false&order_by=last_activity_at`, TREE_PAGES),
  ]);
  return treeOf(g, groups, projects);
}

const treeOf = (root: Group, groups: Group[], projects: Project[]): Tree =>
  ({ root, groups: [root, ...groups], projects, projMap: new Map(projects.map((p) => [p.id, p])) });

async function loadTreeGraphql(root: string): Promise<Tree> {
  // GraphQL finds groups by path only; a numeric root costs one REST call to learn its path.
  const path = /^\d+$/.test(root) ? (await get<Group>(groupPath(root))).full_path : root;
  const groups: Group[] = [], projects: Project[] = [];
  let rootGroup: Group | null = null;
  const vars: Record<string, unknown> = { path, withGroups: true, withProjects: true, groupsAfter: null, projectsAfter: null };
  for (let round = 0; round < TREE_PAGES && (vars.withGroups || vars.withProjects); round++) {
    const { group } = await graphql<GroupTreeResult>(GROUP_TREE_QUERY, vars);
    if (!group) throw new Error(`GraphQL found no group ${path}.`);
    rootGroup ??= toGroup(group);
    if (vars.withGroups) {
      const c = group.descendantGroups;
      if (!c) throw new Error('GraphQL returned no descendant groups.');
      groups.push(...c.nodes.map(toGroup));
      vars.withGroups = c.pageInfo.hasNextPage;
      vars.groupsAfter = c.pageInfo.endCursor;
    }
    if (vars.withProjects) {
      const c = group.projects;
      if (!c) throw new Error('GraphQL returned no projects.');
      projects.push(...c.nodes.map(toProject));
      vars.withProjects = c.pageInfo.hasNextPage;
      vars.projectsAfter = c.pageInfo.endCursor;
    }
  }
  return treeOf(rootGroup!, groups, projects);
}

export function useTree() {
  const c = useConnection();
  return useQuery({ queryKey: [connKey(c), 'tree'], queryFn: () => loadTree(c.root, connKey(c)), staleTime: 5 * 60_000 });
}

export function scopeProjects(tree: Tree, scope: Scope): Project[] {
  if (scope.type === 'project') return [tree.projMap.get(scope.id)].filter(Boolean) as Project[];
  return tree.projects.filter((p) => inGroup(p.namespace.full_path, scope)).sort(byDate<Project>('last_activity_at'));
}

/* ---------- generic ---------- */
export function useGet<T>(path: string | null) {
  const key = useKey();
  return useQuery({ queryKey: [key, 'get', path], queryFn: () => get<T>(path!), enabled: !!path });
}
export function useGetAll<T>(path: string | null, pages = 3) {
  const key = useKey();
  return useQuery({ queryKey: [key, 'all', path, pages], queryFn: () => getAll<T>(path!, pages), enabled: !!path });
}

/* ---------- scope-aware loaders ---------- */
export const useMergeRequests = (scope: Scope, state = 'opened') =>
  useGetAll<MergeRequest>(`${scopeBase(scope)}/merge_requests?state=${state}&scope=all&order_by=updated_at`);
export const useIssues = (scope: Scope, state = 'opened') =>
  useGetAll<Issue>(`${scopeBase(scope)}/issues?state=${state}&scope=all&order_by=updated_at`);

export interface PipelineRow extends Pipeline { _project: Project }

/**
 * Pipelines from the last 14 days for the 30 most active projects in scope. One GraphQL query
 * for all of them; if GraphQL fails (blocked, older GitLab, timeout), one REST request per project,
 * and REST for the rest of the session.
 */
export function usePipelines(tree: Tree, scope: Scope) {
  const key = useKey();
  return useQuery({
    queryKey: [key, 'pipelines', scope.type, scope.id],
    queryFn: async () => {
      const ps = scopeProjects(tree, scope).slice(0, 30);
      const since = new Date(Math.floor((Date.now() - 14 * DAY) / HOUR) * HOUR).toISOString();
      let rows: PipelineRow[] | null = null;
      if (ps.length && !graphqlOff.has(key)) {
        try {
          const r = await graphql<PipelinesResult>(PIPELINES_QUERY, { ids: ps.map((p) => projectGid(p.id)), since });
          const byId = new Map(ps.map((p) => [p.id, p]));
          rows = r.projects.nodes.flatMap((n) => {
            const p = byId.get(gidNumber(n.id));
            return p ? (n.pipelines?.nodes ?? []).map((x) => ({ ...toPipeline(x, p), _project: p })) : [];
          });
        } catch {
          graphqlOff.add(key);
        }
      }
      if (!rows) {
        const lists = await Promise.all(ps.map((p) =>
          getAll<Pipeline>(`/projects/${p.id}/pipelines?updated_after=${encodeURIComponent(since)}&order_by=id&sort=desc`, 1)
            .then((l) => l.map((x) => ({ ...x, _project: p })))
            .catch(() => [] as PipelineRow[])));
        rows = lists.flat();
      }
      return rows.sort(byDate<PipelineRow>('created_at'));
    },
  });
}
/** The newest pipeline on each project's default branch. */
export function latestDefault(pipes: PipelineRow[]) {
  const m = new Map<number, PipelineRow>();
  for (const p of pipes) {
    if (p.ref !== (p._project.default_branch || 'main')) continue;
    if (!m.has(p.project_id)) m.set(p.project_id, p);
  }
  return m;
}

export interface MemberRow { user: Member; best: number; where: { path: string; level: number; expires?: string | null }[] }
/** Members with access (including inherited) plus direct grants in every subgroup. */
export function useMembers(tree: Tree, scope: Scope) {
  const key = useKey();
  return useQuery({
    queryKey: [key, 'members', scope.type, scope.id],
    queryFn: async (): Promise<MemberRow[]> => {
      if (scope.type === 'project') {
        const l = await getAll<Member>(`/projects/${scope.id}/members/all`);
        return l.map((m) => ({ user: m, best: m.access_level, where: [{ path: scope.full_path, level: m.access_level, expires: m.expires_at }] }));
      }
      // One paginated GraphQL query for the group and every subgroup; REST needs one call per subgroup.
      if (!graphqlOff.has(key)) {
        try {
          const nodes: GqlMember[] = [];
          let after: string | null = null;
          for (let page = 0; page < 10; page++) {
            const r: GroupMembersResult = await graphql<GroupMembersResult>(GROUP_MEMBERS_QUERY, { path: scope.full_path, after });
            if (!r.group) throw new Error('Group not found');
            nodes.push(...r.group.groupMembers.nodes);
            if (!r.group.groupMembers.pageInfo.hasNextPage) break;
            after = r.group.groupMembers.pageInfo.endCursor;
          }
          const { all, bySubgroup } = splitGroupMembers(scope.full_path, nodes);
          return memberRows(scope.full_path, all, [...bySubgroup].map(([path, members]) => ({ path, members })));
        } catch {
          graphqlOff.add(key);
        }
      }
      const desc = tree.groups.filter((x) => x.id !== scope.id && inGroup(x.full_path, scope)).slice(0, 25);
      const [inh, ...direct] = await Promise.all([
        getAll<Member>(`${groupPath(scope.id)}/members/all`),
        ...desc.map((d) => getAll<Member>(`${groupPath(d.id)}/members`).then((members) => ({ path: d.full_path, members })).catch(() => ({ path: d.full_path, members: [] as Member[] }))),
      ]);
      return memberRows(scope.full_path, inh as Member[], direct as { path: string; members: Member[] }[]);
    },
  });
}

/** One row per person: their best access and every place that grants it (the group itself first, then subgroups). */
export function memberRows(scopePath: string, all: Member[], subgroups: { path: string; members: Member[] }[]): MemberRow[] {
  const by = new Map<number, MemberRow>();
  const add = (m: Member, path: string) => {
    const e = by.get(m.id) || { user: m, best: 0, where: [] };
    e.where.push({ path, level: m.access_level, expires: m.expires_at });
    e.best = Math.max(e.best, m.access_level);
    by.set(m.id, e);
  };
  all.forEach((m) => add(m, scopePath));
  [...subgroups].sort((a, b) => a.path.localeCompare(b.path)).forEach((s) => s.members.forEach((m) => add(m, s.path)));
  return [...by.values()].sort((a, b) => b.best - a.best || a.user.name.localeCompare(b.user.name));
}

export function useEvents(tree: Tree, scope: Scope) {
  const key = useKey();
  return useQuery({
    queryKey: [key, 'events', scope.type, scope.id],
    queryFn: async () => {
      const ps = scopeProjects(tree, scope).slice(0, 15);
      const lists = await Promise.all(ps.map((p) => get<GitLabEvent[]>(`/projects/${p.id}/events?per_page=20`).catch(() => [])));
      return { events: lists.flat().sort(byDate<GitLabEvent>('created_at')).slice(0, 120), projects: ps.length };
    },
  });
}

/* ---------- wikis ---------- */
export interface WikiSpace {
  key: string; // "group-1" or "project-1011", also used in URLs
  type: 'group' | 'project';
  id: number;
  name: string;
  path: string;
  web: string;
  base: string; // API path to the wiki, e.g. /projects/1011/wikis
  /** The page list, or null while it is still loading (`GET …/wikis` can take ~50 s on large wikis). */
  pages: WikiPageMeta[] | null;
}
export const spaceKey = (type: 'group' | 'project', id: number) => `${type}-${id}`;
export function parseSpaceKey(k: string): { type: 'group' | 'project'; id: number } | null {
  const m = /^(group|project)-(\d+)$/.exec(k);
  return m ? { type: m[1] as 'group' | 'project', id: +m[2] } : null;
}
export function spaceFor(tree: Tree, key: string): Omit<WikiSpace, 'pages'> | null {
  const k = parseSpaceKey(key);
  if (!k) return null;
  if (k.type === 'group') {
    const g = tree.groups.find((x) => x.id === k.id);
    return g ? { key, type: 'group', id: g.id, name: g.name, path: g.full_path, web: g.web_url, base: `${groupPath(g.id)}/wikis` } : null;
  }
  const p = tree.projMap.get(k.id);
  return p ? { key, type: 'project', id: p.id, name: p.name, path: p.path_with_namespace, web: p.web_url, base: `/projects/${p.id}/wikis` } : null;
}
/** A wiki without its page list: everything the group tree already says about it. */
export type WikiSpaceMeta = Omit<WikiSpace, 'pages' | 'error'>;
/**
 * Every wiki under the scope, straight from the group tree (no requests): the group wikis
 * (Premium) of the scope and its subgroups, then the project wikis that are turned on.
 */
export function wikiSpacesIn(tree: Tree, scope: Scope): WikiSpaceMeta[] {
  const out: WikiSpaceMeta[] = [];
  if (scope.type === 'group') for (const g of tree.groups.filter((x) => inGroup(x.full_path, scope))) out.push(spaceFor(tree, spaceKey('group', g.id))!);
  for (const p of scopeProjects(tree, scope).filter((p) => p.wiki_enabled !== false && p.wiki_access_level !== 'disabled')) out.push(spaceFor(tree, spaceKey('project', p.id))!);
  return out;
}

/** At most this many wiki page lists load at once; each can take long on a large wiki. */
const wikiListLimit = createLimiter(4);
export interface WikiListState {
  space: WikiSpaceMeta;
  /** Loaded (or stored) pages; null until requested and loaded. */
  pages: WikiPageMeta[] | null;
  error: unknown;
  /** Set while showing the list stored from an earlier visit: when it was saved (ms). */
  storedAt?: number;
}
/**
 * Page lists for the wiki directory, loaded only for the wikis in `wanted` (those scrolled into
 * view, or all of them when the user asks), at most four at a time. Shares its cache, and the
 * lists stored in IndexedDB, with `useWikiSpace`.
 */
export function useWikiLists(spaces: WikiSpaceMeta[], wanted: Set<string>): WikiListState[] {
  const k = useKey();
  const c = useConnection();
  const me = useCurrentUser();
  const userId = canStorePageLists(c) ? me.data?.id : undefined;
  const storeKey = (space: string) => (userId != null ? pageListKey(c, userId, space) : null);
  const stored = useQueries({
    queries: spaces.map((s) => {
      const sk = wanted.has(s.key) ? storeKey(s.key) : null;
      return { queryKey: [k, 'wiki-stored', sk], enabled: !!sk, staleTime: Infinity, queryFn: () => readPageList(sk!) };
    }),
  });
  const lists = useQueries({
    queries: spaces.map((s, i) => ({
      queryKey: wikiPagesKey(k, s.key),
      enabled: wanted.has(s.key),
      queryFn: async () => {
        const got = await wikiListLimit(() => get<WikiPageMeta[]>(s.base));
        const pages = Array.isArray(got) ? got : [];
        const sk = storeKey(s.key);
        if (sk) void savePageList(sk, pages);
        return pages;
      },
      placeholderData: stored[i]?.data?.pages,
    })),
  });
  return spaces.map((space, i) => ({
    space,
    pages: lists[i].data ?? null,
    error: lists[i].error,
    storedAt: lists[i].isPlaceholderData ? stored[i]?.data?.savedAt : undefined,
  }));
}
/** The signed-in user (demo: the demo user). Used to keep stored data per user. */
export function useCurrentUser() {
  const key = useKey();
  return useQuery({ queryKey: [key, 'me'], queryFn: () => get<User>('/user'), staleTime: Infinity });
}

/** Query key of a wiki's page list. */
export const wikiPagesKey = (conn: string, space: string) => [conn, 'wiki', space];

/**
 * One wiki for the full-screen workspace. The wiki itself (name, API base) comes straight from the
 * group tree, so pages can load at once; its page list loads separately and is `null` until it arrives.
 * Nothing should wait on the list before showing a page.
 */
export function useWikiSpace(tree: Tree | undefined, key: string) {
  const k = useKey();
  const c = useConnection();
  const me = useCurrentUser();
  const meta = useMemo(() => (tree ? spaceFor(tree, key) : null), [tree, key]);
  // The list from an earlier visit, kept in IndexedDB, shows while the fresh one loads.
  const storeKey = meta && me.data && canStorePageLists(c) ? pageListKey(c, me.data.id, key) : null;
  const stored = useQuery({
    queryKey: [k, 'wiki-stored', storeKey],
    enabled: !!storeKey,
    staleTime: Infinity,
    queryFn: () => readPageList(storeKey!),
  });
  const list = useQuery({
    queryKey: wikiPagesKey(k, key),
    enabled: !!meta,
    queryFn: async () => {
      const pages = await get<WikiPageMeta[]>(meta!.base);
      return Array.isArray(pages) ? pages : [];
    },
    placeholderData: stored.data?.pages,
  });
  // Keep the stored copy in step with every fresh list, including lists patched after a write.
  const fresh = list.isPlaceholderData ? undefined : list.data;
  useEffect(() => {
    if (storeKey && fresh) void savePageList(storeKey, fresh);
  }, [storeKey, fresh]);
  const space = useMemo((): WikiSpace | null => (meta ? { ...meta, pages: list.data ?? null } : null), [meta, list.data]);
  return {
    space,
    /** The tree is loaded but this wiki is not part of it. */
    unknown: !!tree && !meta,
    listError: list.error,
    retryList: list.refetch,
    /** When the list shown is the stored one from an earlier visit: when it was saved (ms). */
    storedAt: list.isPlaceholderData ? stored.data?.savedAt : undefined,
  };
}

/** What a wiki write changed, so the cached page list can follow without waiting for a reload. */
export interface WikiChange {
  space: string;
  removed?: string;
  added?: WikiPageMeta;
}
/**
 * After a write: patch the cached page list right away, refresh other queries (awaited, so the page
 * shows the new content), and reload wiki page lists in the background, because on large wikis that
 * takes long and nothing should wait on it.
 */
export async function refreshAfterWrite(qc: QueryClient, conn: string, change?: WikiChange) {
  if (change) {
    qc.setQueryData<WikiPageMeta[]>(wikiPagesKey(conn, change.space), (l) => (l ? applyPageChange(l, change) : l));
  }
  const isWikiList = (q: { queryKey: readonly unknown[] }) => ['wiki', 'wikis', 'wiki-stored'].includes(String(q.queryKey[1]));
  void qc.invalidateQueries({ queryKey: [conn], predicate: isWikiList });
  await qc.invalidateQueries({ queryKey: [conn], predicate: (q) => !isWikiList(q) });
}

/* ---------- writes ---------- */
/** A write that refreshes every cached query for this connection afterwards. */
export function useWrite() {
  const qc = useQueryClient();
  const key = useKey();
  return useCallback(async <T,>(method: 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown, change?: WikiChange) => {
    const out = await write<T>(method, path, body);
    await refreshAfterWrite(qc, key, change);
    return out;
  }, [qc, key]);
}

export const isDemo = () => connection.get().mode === 'demo';
