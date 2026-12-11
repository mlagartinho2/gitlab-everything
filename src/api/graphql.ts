/*
 * GitLab GraphQL (`POST /api/graphql`) queries the portal uses where one GraphQL request replaces
 * many REST requests, and the mapping of their results to the REST shapes in `types.ts`, so the
 * views do not care which API answered. Field names checked against the gitlab.com schema (Dec 2026).
 */
import type { Group, Member, Pipeline, PipelineStatus, Project, User } from './types';

/** Numeric id from a global id such as `gid://gitlab/Ci::Pipeline/123`. */
export const gidNumber = (gid: string) => Number(gid.slice(gid.lastIndexOf('/') + 1));
export const projectGid = (id: number) => `gid://gitlab/Project/${id}`;

/** Pipelines updated since a time, for up to 30 projects (a GitLab page holds at most 100). */
export const PIPELINES_QUERY = `query PortalPipelines($ids: [ID!], $since: Time) {
  projects(ids: $ids, first: 30) {
    nodes {
      id
      pipelines(updatedAfter: $since, first: 100) {
        nodes { id iid status ref sha source createdAt updatedAt duration user { id username name avatarUrl webUrl } }
      }
    }
  }
}`;

export interface GqlUser { id: string; username: string; name: string; avatarUrl?: string | null; webUrl?: string | null }
export interface GqlPipeline {
  id: string; iid: string; status: string; ref: string | null; sha: string | null; source: string | null;
  createdAt: string; updatedAt: string; duration: number | null; user: GqlUser | null;
}
export interface PipelinesResult { projects: { nodes: { id: string; pipelines: { nodes: GqlPipeline[] } | null }[] } }

const toUser = (u: GqlUser): User => ({ id: gidNumber(u.id), username: u.username, name: u.name, avatar_url: u.avatarUrl ?? null, web_url: u.webUrl ?? undefined });

/** A GraphQL pipeline in the REST shape. `web_url` is built from the project's REST `web_url`. */
export function toPipeline(n: GqlPipeline, project: Pick<Project, 'id' | 'web_url'>): Pipeline {
  const id = gidNumber(n.id);
  return {
    id, iid: Number(n.iid), project_id: project.id, status: n.status.toLowerCase() as PipelineStatus,
    ref: n.ref ?? '', sha: n.sha ?? '', source: n.source ?? undefined, created_at: n.createdAt, updated_at: n.updatedAt,
    duration: n.duration, user: n.user ? toUser(n.user) : undefined, web_url: `${project.web_url}/-/pipelines/${id}`,
  };
}

/**
 * Members of a group: direct, inherited and shared (what REST `members/all` returns) plus the
 * direct members of every subgroup (`DESCENDANTS`), in one paginated query. Each node says which
 * group grants it.
 */
export const GROUP_MEMBERS_QUERY = `query PortalGroupMembers($path: ID!, $after: String) {
  group(fullPath: $path) {
    groupMembers(relations: [DIRECT, INHERITED, SHARED_FROM_GROUPS, DESCENDANTS], first: 100, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes { accessLevel { integerValue } expiresAt group { fullPath } user { id username name state avatarUrl webUrl } }
    }
  }
}`;
export interface GqlMember {
  accessLevel: { integerValue: number } | null;
  expiresAt: string | null;
  group: { fullPath: string } | null;
  user: (GqlUser & { state?: string | null }) | null;
}
export interface GroupMembersResult {
  group: { groupMembers: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: GqlMember[] } } | null;
}

/**
 * GraphQL members as the REST calls would return them: `all` is one entry per user with their best
 * access from the group itself, its ancestors and shares (REST `members/all`); `bySubgroup` holds the
 * direct members of each subgroup (REST `members` per subgroup).
 */
export function splitGroupMembers(scopePath: string, nodes: GqlMember[]): { all: Member[]; bySubgroup: Map<string, Member[]> } {
  const all = new Map<number, Member>();
  const bySubgroup = new Map<string, Member[]>();
  for (const n of nodes) {
    if (!n.user) continue;
    const m: Member = {
      ...toUser(n.user), state: n.user.state ?? undefined,
      access_level: n.accessLevel?.integerValue ?? 0, expires_at: n.expiresAt ? n.expiresAt.slice(0, 10) : null,
    };
    const where = n.group?.fullPath ?? scopePath;
    if (where.startsWith(scopePath + '/')) {
      bySubgroup.set(where, [...(bySubgroup.get(where) ?? []), m]);
    } else {
      const cur = all.get(m.id);
      if (!cur || cur.access_level < m.access_level) all.set(m.id, m);
    }
  }
  return { all: [...all.values()], bySubgroup };
}

/**
 * The group tree: the root group, every descendant group and every unarchived project in them, in
 * one paginated query. Each request brings the next 100 groups and the next 100 projects; a
 * connection that has no more pages is left out with `@include`, so the requests stop as soon as
 * the longer list is done. `rootRef` is the default branch (GitLab caches it, as REST does).
 */
export const GROUP_TREE_QUERY = `query PortalGroupTree($path: ID!, $groupsAfter: String, $projectsAfter: String, $withGroups: Boolean = true, $withProjects: Boolean = true) {
  group(fullPath: $path) {
    id name path fullPath fullName description visibility webUrl parent { id }
    descendantGroups(first: 100, after: $groupsAfter) @include(if: $withGroups) {
      pageInfo { hasNextPage endCursor }
      nodes { id name path fullPath fullName description visibility webUrl parent { id } }
    }
    projects(includeSubgroups: true, includeArchived: false, sort: ACTIVITY_DESC, first: 100, after: $projectsAfter) @include(if: $withProjects) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id name path fullPath nameWithNamespace description visibility webUrl lastActivityAt openIssuesCount topics wikiEnabled
        namespace { id name path fullPath }
        repository { rootRef }
      }
    }
  }
}`;
export interface PageInfo { hasNextPage: boolean; endCursor: string | null }
export interface GqlGroup {
  id: string; name: string; path: string; fullPath: string; fullName?: string | null; description?: string | null;
  visibility?: string | null; webUrl: string; parent: { id: string } | null;
}
export interface GqlProject {
  id: string; name: string; path: string; fullPath: string; nameWithNamespace?: string | null; description?: string | null;
  visibility?: string | null; webUrl: string; lastActivityAt: string; openIssuesCount?: number | null; topics?: string[] | null;
  wikiEnabled?: boolean | null; namespace: { id: string; name: string; path: string; fullPath: string } | null;
  repository: { rootRef: string | null } | null;
}
export interface GroupTreeResult {
  group: (GqlGroup & {
    descendantGroups?: { pageInfo: PageInfo; nodes: GqlGroup[] } | null;
    projects?: { pageInfo: PageInfo; nodes: GqlProject[] } | null;
  }) | null;
}

/** A GraphQL group in the REST shape. */
export const toGroup = (g: GqlGroup): Group => ({
  id: gidNumber(g.id), name: g.name, path: g.path, full_path: g.fullPath, full_name: g.fullName ?? undefined,
  parent_id: g.parent ? gidNumber(g.parent.id) : null, description: g.description ?? null, visibility: g.visibility ?? undefined, web_url: g.webUrl,
});

/**
 * A GraphQL project in the REST shape. GraphQL has no `wiki_access_level`; `wikiEnabled` (for the
 * current user) stands in for it. Projects in a group tree always live in a group namespace.
 */
export const toProject = (p: GqlProject): Project => ({
  id: gidNumber(p.id), name: p.name, path: p.path, path_with_namespace: p.fullPath, name_with_namespace: p.nameWithNamespace ?? undefined,
  description: p.description ?? null,
  namespace: p.namespace
    ? { id: gidNumber(p.namespace.id), name: p.namespace.name, path: p.namespace.path, kind: 'group', full_path: p.namespace.fullPath }
    : { id: 0, name: '', path: '', kind: 'group', full_path: p.fullPath.slice(0, p.fullPath.lastIndexOf('/')) },
  default_branch: p.repository?.rootRef ?? undefined, visibility: p.visibility ?? undefined, open_issues_count: p.openIssuesCount ?? undefined,
  last_activity_at: p.lastActivityAt, web_url: p.webUrl, topics: p.topics ?? [], wiki_enabled: p.wikiEnabled ?? undefined,
});
