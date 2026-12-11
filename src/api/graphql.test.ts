import { beforeEach, describe, expect, it } from 'vitest';
import { callLog } from './client';
import {
  GROUP_MEMBERS_QUERY, GROUP_TREE_QUERY, PIPELINES_QUERY, gidNumber, projectGid, splitGroupMembers, toGroup, toPipeline, toProject,
  type GqlMember, type GroupMembersResult, type GroupTreeResult, type PipelinesResult,
} from './graphql';
import { loadTree, memberRows } from './hooks';
import { resolve } from './mock/graphql';
import { demoDb, resetDemo, route } from './mock/router';
import type { Group, Member, Pipeline, Project } from './types';

describe('GraphQL mapping', () => {
  it('reads numeric ids from global ids', () => {
    expect(gidNumber('gid://gitlab/Ci::Pipeline/3182395622')).toBe(3182395622);
    expect(gidNumber(projectGid(42))).toBe(42);
  });
  it('maps a pipeline to the REST shape', () => {
    const p = toPipeline({
      id: 'gid://gitlab/Ci::Pipeline/9', iid: '3', status: 'WAITING_FOR_RESOURCE', ref: 'main', sha: 'abc', source: 'push',
      createdAt: '2026-12-01T10:00:00Z', updatedAt: '2026-12-01T10:05:00Z', duration: 300,
      user: { id: 'gid://gitlab/User/7', username: 'ana', name: 'Ana', avatarUrl: null, webUrl: 'https://g/ana' },
    }, { id: 5, web_url: 'https://g/acme/api' });
    expect(p).toEqual({
      id: 9, iid: 3, project_id: 5, status: 'waiting_for_resource', ref: 'main', sha: 'abc', source: 'push',
      created_at: '2026-12-01T10:00:00Z', updated_at: '2026-12-01T10:05:00Z', duration: 300,
      user: { id: 7, username: 'ana', name: 'Ana', avatar_url: null, web_url: 'https://g/ana' }, web_url: 'https://g/acme/api/-/pipelines/9',
    });
  });
});

describe('demo GraphQL', () => {
  beforeEach(() => resetDemo());
  it('answers the pipelines query with the same pipelines as the REST endpoints', () => {
    const projects = demoDb().projects.slice(0, 5);
    const since = new Date(Date.now() - 14 * 864e5).toISOString();
    const r = resolve(PIPELINES_QUERY, { ids: projects.map((p) => projectGid(p.id)), since }).data as { data: PipelinesResult };
    for (const p of projects) {
      const node = r.data.projects.nodes.find((n) => gidNumber(n.id) === p.id)!;
      const viaGraphql = node.pipelines!.nodes.map((x) => toPipeline(x, p));
      const viaRest = (route('GET', `/projects/${p.id}/pipelines?updated_after=${encodeURIComponent(since)}`).data as Pipeline[])
        .map((x) => ({ ...x, user: x.user && { id: x.user.id, username: x.user.username, name: x.user.name, avatar_url: x.user.avatar_url, web_url: x.user.web_url } }));
      expect(viaGraphql.length).toBeGreaterThan(0);
      expect(viaGraphql).toEqual(JSON.parse(JSON.stringify(viaRest)));
    }
  });
  it('reports queries it does not model as GraphQL errors', () => {
    expect(resolve('query Nope { x }', {}).data).toMatchObject({ errors: [{ message: expect.stringContaining('Nope') }] });
  });

  it('answers the members query with the same people and access as the REST endpoints', () => {
    const D = demoDb();
    const nodesOf = (path: string, first?: number) => {
      const out: GqlMember[] = [];
      let after: string | null = null;
      for (;;) {
        const r = resolve(GROUP_MEMBERS_QUERY, { path, after, first }).data as { data: GroupMembersResult };
        out.push(...r.data.group!.groupMembers.nodes);
        if (!r.data.group!.groupMembers.pageInfo.hasNextPage) return out;
        after = r.data.group!.groupMembers.pageInfo.endCursor;
      }
    };
    const shape = (rows: ReturnType<typeof memberRows>) => rows.map((r) => ({ id: r.user.id, name: r.user.name, best: r.best, where: r.where }));
    for (const g of D.groups) {
      const { all, bySubgroup } = splitGroupMembers(g.full_path, nodesOf(g.full_path, 7));
      const viaGraphql = memberRows(g.full_path, all, [...bySubgroup].map(([path, members]) => ({ path, members })));
      const subs = D.groups.filter((x) => x.full_path.startsWith(g.full_path + '/'));
      const viaRest = memberRows(g.full_path, route('GET', `/groups/${g.id}/members/all`).data as Member[],
        subs.map((d) => ({ path: d.full_path, members: route('GET', `/groups/${d.id}/members`).data as Member[] })).filter((x) => x.members.length));
      expect(viaRest.length).toBeGreaterThan(0);
      expect(shape(viaGraphql)).toEqual(shape(viaRest));
    }
  });
});

describe('group tree via GraphQL', () => {
  beforeEach(() => resetDemo());
  it('maps groups and projects to the REST shape', () => {
    expect(toGroup({
      id: 'gid://gitlab/Group/4', name: 'Web', path: 'web', fullPath: 'acme/web', fullName: 'Acme / Web', description: null,
      visibility: 'internal', webUrl: 'https://g/groups/acme/web', parent: { id: 'gid://gitlab/Group/1' },
    })).toEqual({ id: 4, name: 'Web', path: 'web', full_path: 'acme/web', full_name: 'Acme / Web', parent_id: 1, description: null, visibility: 'internal', web_url: 'https://g/groups/acme/web' });
    expect(toProject({
      id: 'gid://gitlab/Project/12', name: 'api', path: 'api', fullPath: 'acme/web/api', nameWithNamespace: 'Acme / Web / api', description: 'x',
      visibility: 'private', webUrl: 'https://g/acme/web/api', lastActivityAt: '2026-12-01T10:00:00Z', openIssuesCount: 3, topics: ['go'], wikiEnabled: false,
      namespace: { id: 'gid://gitlab/Group/4', name: 'Web', path: 'web', fullPath: 'acme/web' }, repository: { rootRef: 'master' },
    })).toEqual({
      id: 12, name: 'api', path: 'api', path_with_namespace: 'acme/web/api', name_with_namespace: 'Acme / Web / api', description: 'x',
      namespace: { id: 4, name: 'Web', path: 'web', kind: 'group', full_path: 'acme/web' }, default_branch: 'master', visibility: 'private',
      open_issues_count: 3, last_activity_at: '2026-12-01T10:00:00Z', web_url: 'https://g/acme/web/api', topics: ['go'], wiki_enabled: false,
    });
  });

  it('pages through the demo group tree and finds what the REST endpoints return', () => {
    const D = demoDb();
    for (const g of D.groups) {
      const groups: Group[] = [], projects: Project[] = [];
      const vars: Record<string, unknown> = { path: g.full_path, first: 3 };
      do {
        const r = resolve(GROUP_TREE_QUERY, vars).data as { data: GroupTreeResult };
        const t = r.data.group!;
        expect(toGroup(t)).toEqual(g);
        if (t.descendantGroups) { groups.push(...t.descendantGroups.nodes.map(toGroup)); vars.withGroups = t.descendantGroups.pageInfo.hasNextPage; vars.groupsAfter = t.descendantGroups.pageInfo.endCursor; }
        if (t.projects) { projects.push(...t.projects.nodes.map(toProject)); vars.withProjects = t.projects.pageInfo.hasNextPage; vars.projectsAfter = t.projects.pageInfo.endCursor; }
      } while (vars.withGroups || vars.withProjects);
      const byId = <T extends { id: number }>(l: T[]) => [...l].sort((a, b) => a.id - b.id);
      expect(byId(groups)).toEqual(byId(route('GET', `/groups/${g.id}/descendant_groups`).data as Group[]));
      expect(projects).toEqual(route('GET', `/groups/${g.id}/projects?include_subgroups=true`).data as Project[]);
    }
  });

  it('loads the tree with GraphQL requests only', async () => {
    callLog.clear();
    const tree = await loadTree(demoDb().groups[0].full_path, 'test-graphql');
    expect(tree.groups.length).toBe(demoDb().groups.length);
    expect(tree.projects.length).toBe(demoDb().projects.length);
    expect(callLog.get().map((c) => c.path)).toEqual(['/graphql PortalGroupTree']);
  });
});
