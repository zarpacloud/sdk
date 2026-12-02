// Permission presets for the organization recipe (gap 7, P5): an
// organization is a team, groups are roles of that team (or child teams),
// and tenant documents carry the team's permissions. Browser-safe. Every
// helper returns plain Appwrite permission strings, exactly what
// `Permission.read(Role.team(...))` and friends produce.
import { ZarpaConfigError } from './errors.js';

/**
 * Who in the team gets an action: `true` = every confirmed member
 * (`team:<id>`), a role name or a list of them = those roles
 * (`team:<id>/<role>`), `false` = nobody.
 */
export type OrgAccess = boolean | string | readonly string[];

export interface OrgPermissionOptions {
  /** Who reads. Default `true` (every member). */
  read?: OrgAccess;
  /** Who updates and deletes. Default `'owner'` (the team's owners). */
  write?: OrgAccess;
}

// Appwrite custom ids (team and user ids).
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,35}$/;
// The engine's rule for the `<role>` of `team:<id>/<role>`.
const TEAM_ROLE_RE = /^[A-Za-z0-9._-]{1,32}$/;

function id(what: string, v: unknown): string {
  if (typeof v !== 'string' || !ID_RE.test(v)) {
    throw new ZarpaConfigError(`perm: ${what} must be a valid id (letters, digits, '.', '-', '_'; up to 36 characters).`);
  }
  return v;
}

/** The roles an {@link OrgAccess} names, in order and without repeats. */
function teamRoles(teamId: string, what: string, access: OrgAccess): string[] {
  if (access === false) return [];
  if (access === true) return [`team:${teamId}`];
  const list = typeof access === 'string' ? [access] : access;
  if (!Array.isArray(list) || list.length === 0) {
    throw new ZarpaConfigError(`perm.org: ${what} must be true, false, a team role or a non-empty list of team roles.`);
  }
  const out: string[] = [];
  for (const r of list) {
    if (typeof r !== 'string' || !TEAM_ROLE_RE.test(r)) {
      throw new ZarpaConfigError(`perm.org: ${what} roles must be 1 to 32 letters, digits, '.', '-' or '_'.`);
    }
    const role = `team:${teamId}/${r}`;
    if (!out.includes(role)) out.push(role);
  }
  return out;
}

const grant = (action: 'read' | 'update' | 'delete', role: string) => `${action}("${role}")`;

/**
 * Permissions for a document that belongs to an organization (team).
 * `perm.org('acme')` → `read("team:acme")`, `update("team:acme/owner")`,
 * `delete("team:acme/owner")`. `write` gives update and delete. Use it with
 * `documentSecurity` on, and do not grant `read("users")` on the collection.
 */
function org(teamId: string, opts: OrgPermissionOptions = {}): string[] {
  const team = id('teamId', teamId);
  const readers = teamRoles(team, 'read', opts.read ?? true);
  const writers = teamRoles(team, 'write', opts.write ?? 'owner');
  return [
    ...readers.map((r) => grant('read', r)),
    ...writers.map((r) => grant('update', r)),
    ...writers.map((r) => grant('delete', r)),
  ];
}

/** Read, update and delete for one user: `read("user:<id>")`, `update(...)`, `delete(...)`. */
function owner(userId: string): string[] {
  const role = `user:${id('userId', userId)}`;
  return [grant('read', role), grant('update', role), grant('delete', role)];
}

/** Anyone may read, signed in or not: `read("any")`. Only for data meant to be public. */
function publicRead(): string[] {
  return [grant('read', 'any')];
}

/** Joins permission lists, keeping the first of each repeated string. */
function merge(...lists: readonly (readonly string[])[]): string[] {
  return [...new Set(lists.flat())];
}

export const perm = Object.freeze({ org, owner, publicRead, merge });
