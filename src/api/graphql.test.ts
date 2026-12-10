import { beforeEach, describe, expect, it } from 'vitest';
import { GROUP_MEMBERS_QUERY, PIPELINES_QUERY, gidNumber, projectGid, splitGroupMembers, toPipeline, type GqlMember, type GroupMembersResult, type PipelinesResult } from './graphql';
import { memberRows } from './hooks';
import { resolve } from './mock/graphql';
import { demoDb, resetDemo, route } from './mock/router';
import type { Member, Pipeline } from './types';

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
