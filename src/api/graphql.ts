/*
 * GitLab GraphQL (`POST /api/graphql`) queries the portal uses where one GraphQL request replaces
 * many REST requests, and the mapping of their results to the REST shapes in `types.ts`, so the
 * views do not care which API answered. Field names checked against the gitlab.com schema (Dec 2026).
 */
import type { Pipeline, PipelineStatus, Project, User } from './types';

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
