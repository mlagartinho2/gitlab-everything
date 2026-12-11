/* Answers the portal's GraphQL queries (see `api/graphql.ts`) from the demo data, in GitLab's response shape. */
import { gidNumber } from '../graphql';
import { demoDb } from './router';

interface GqlResponse { status: number; data: unknown }

export function mockGraphql(query: string, variables: Record<string, unknown> = {}): Promise<GqlResponse> {
  return new Promise((res) => setTimeout(() => res(JSON.parse(JSON.stringify(resolve(query, variables)))), import.meta.env.MODE === 'test' ? 0 : 80 + Math.random() * 160));
}

export function resolve(query: string, variables: Record<string, unknown>): GqlResponse {
  const op = /^\s*query\s+(\w+)/.exec(query)?.[1];
  const D = demoDb();
  if (op === 'PortalPipelines') {
    const ids = ((variables.ids as string[] | undefined) ?? []).map(gidNumber);
    const since = variables.since ? new Date(String(variables.since)) : null;
    const user = (id: number) => { const u = D.users.find((x) => x.id === id); return u ? { id: `gid://gitlab/User/${u.id}`, username: u.username, name: u.name, avatarUrl: u.avatar_url ?? null, webUrl: u.web_url ?? null } : null; };
    const nodes = D.projects.filter((p) => ids.includes(p.id)).slice(0, 30).map((p) => ({
      id: `gid://gitlab/Project/${p.id}`,
      pipelines: {
        nodes: D.pipelines.filter((x) => x.project_id === p.id && (!since || new Date(x.updated_at) >= since))
          .sort((a, b) => b.id - a.id).slice(0, 100)
          .map((x) => ({
            id: `gid://gitlab/Ci::Pipeline/${x.id}`, iid: String(x.iid ?? x.id), status: x.status.toUpperCase(), ref: x.ref, sha: x.sha, source: x.source ?? null,
            createdAt: x.created_at, updatedAt: x.updated_at, duration: x.duration ?? null, user: x.user ? user(x.user.id) : null,
          })),
      },
    }));
    return { status: 200, data: { data: { projects: { nodes } } } };
  }
  if (op === 'PortalGroupMembers') {
    const path = String(variables.path ?? '');
    const g = D.groups.find((x) => x.full_path === path);
    if (!g) return { status: 200, data: { data: { group: null } } };
    const under = (fp: string, root: string) => fp === root || fp.startsWith(root + '/');
    const gql = (id: number) => { const u = D.users.find((x) => x.id === id)!; return { id: `gid://gitlab/User/${u.id}`, username: u.username, name: u.name, state: u.state ?? 'active', avatarUrl: u.avatar_url ?? null, webUrl: u.web_url ?? null }; };
    // Direct and inherited (ancestors), then the direct members of every subgroup, like GitLab's relations.
    const all = D.membership.filter((m) => {
      const mg = D.groups.find((x) => x.id === m.group_id)!;
      return under(path, mg.full_path) || under(mg.full_path, path);
    }).map((m) => ({
      accessLevel: { integerValue: m.access_level },
      expiresAt: m.expires_at ? `${m.expires_at}T00:00:00Z` : null,
      group: { fullPath: D.groups.find((x) => x.id === m.group_id)!.full_path },
      user: gql(m.user_id),
    }));
    const first = Math.min(Number(variables.first ?? 100), 100);
    const start = variables.after ? Number(variables.after) : 0;
    const nodes = all.slice(start, start + first);
    const end = start + nodes.length;
    return { status: 200, data: { data: { group: { groupMembers: { pageInfo: { hasNextPage: end < all.length, endCursor: String(end) }, nodes } } } } };
  }
  if (op === 'PortalGroupTree') {
    const path = String(variables.path ?? '');
    const root = D.groups.find((x) => x.full_path === path);
    if (!root) return { status: 200, data: { data: { group: null } } };
    const under = (fp: string) => fp.startsWith(path + '/');
    const gid = (id: number) => `gid://gitlab/Group/${id}`;
    const group = (g: (typeof D.groups)[number]) => ({
      id: gid(g.id), name: g.name, path: g.path, fullPath: g.full_path, fullName: g.full_name ?? null, description: g.description ?? null,
      visibility: g.visibility ?? null, webUrl: g.web_url, parent: g.parent_id ? { id: gid(g.parent_id) } : null,
    });
    // Cursors are offsets; pages are 100 like GitLab's, or `first` when a test asks for smaller ones.
    const page = <T,>(all: T[], after: unknown) => {
      const start = after ? Number(after) : 0, size = Math.min(Number(variables.first ?? 100), 100);
      const nodes = all.slice(start, start + size), end = start + nodes.length;
      return { pageInfo: { hasNextPage: end < all.length, endCursor: String(end) }, nodes };
    };
    const out: Record<string, unknown> = group(root);
    if (variables.withGroups !== false) {
      out.descendantGroups = page(D.groups.filter((g) => under(g.full_path)).sort((a, b) => a.name.localeCompare(b.name)).map(group), variables.groupsAfter);
    }
    if (variables.withProjects !== false) {
      const ps = D.projects.filter((p) => under(p.path_with_namespace)).sort((a, b) => b.last_activity_at.localeCompare(a.last_activity_at));
      out.projects = page(ps.map((p) => ({
        id: `gid://gitlab/Project/${p.id}`, name: p.name, path: p.path, fullPath: p.path_with_namespace, nameWithNamespace: p.name_with_namespace ?? null,
        description: p.description ?? null, visibility: p.visibility ?? null, webUrl: p.web_url, lastActivityAt: p.last_activity_at,
        openIssuesCount: p.open_issues_count ?? null, topics: p.topics ?? [], wikiEnabled: p.wiki_enabled ?? true,
        namespace: { id: gid(p.namespace.id), name: p.namespace.name, path: p.namespace.path, fullPath: p.namespace.full_path },
        repository: { rootRef: p.default_branch ?? null },
      })), variables.projectsAfter);
    }
    return { status: 200, data: { data: { group: out } } };
  }
  return { status: 200, data: { errors: [{ message: `The demo does not model the GraphQL query ${op ?? '(unnamed)'}.` }] } };
}
