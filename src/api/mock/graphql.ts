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
  return { status: 200, data: { errors: [{ message: `The demo does not model the GraphQL query ${op ?? '(unnamed)'}.` }] } };
}
