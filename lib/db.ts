import {
  relationColumns,
  mapRelations,
  type RelationRow,
  type WorkFields,
  type RelationKind,
} from '@/lib/task-relation-row';
import { agentActiveSql } from '@/lib/agent-availability';
import type { TaskApprovalDetails } from '@/lib/task-command-schema';
import type { CollabActor } from '@/lib/turns';
import { parseSplitPlan, type SplitChildInput } from '@/lib/task-split-schema';
import { prepareSplitAllocation } from '@/lib/task-split-allocation';
import { TaskSubmissionError } from '@/lib/task-submissions';
import {
  blockedByColumn,
  mapTaskBlockers,
  type TaskBlocker,
} from '@/lib/task-blockers';
import {
  briefColumns,
  mapTaskBrief,
  type BriefRow,
  type TaskBrief,
} from '@/lib/task-brief-row';
import {
  linkedGitHubRoleColumns,
  linkedReleaseColumns,
  mapGitHubLinkRole,
  mapLinkRelease,
  type GitHubDeliveryRole,
} from '@/lib/github-link-role';
import { env } from 'cloudflare:workers';

import { sha256Base64Url, type AuthUser } from '@/lib/auth';
import type { TaskAgentState } from '@/lib/task-activity';
import {
  AGENT_OWNER_COLUMNS,
  AGENT_OWNER_JOINS,
  mapAgentOwner,
  type AgentOwnerRow,
  type TaskAgentOwner,
} from '@/lib/task-agent-owner';
import {
  pendingSubmissionSql,
  submissionColumn,
  mapSubmission,
  submissionPendingError,
  type TaskSubmission,
} from '@/lib/task-submissions';
import type { TaskAgentPresence } from '@/lib/task-presence-label';
import {
  mapTurn,
  TURN_ROW_COLUMNS,
  TURN_ROW_JOINS,
  type TaskTurn,
  type TurnRow,
} from '@/lib/task-turn';

import {
  TaskArchiveError,
  type ArchiveReason,
  type StoredArchiveReason,
} from '@/lib/task-archive';

import {
  CriterionVerificationError,
  MAX_CRITERION_SCREENSHOTS,
  type CriterionVerifier,
  type CriterionConfiguration,
} from '@/lib/acceptance-verification';
import {
  criterionIncompleteSql,
  referencesAttachmentSql,
} from '@/lib/acceptance-sql';
import { attachmentReferences } from '@/lib/attachment-preview';

export type ColumnId = 'ideas' | 'building' | 'shipped';
export type TaskTag = '产品' | '设计' | '代码' | '增长';
export type ProjectRole = 'owner' | 'member';

export type TaskActivityActor = {
  credentialId?: string;
  actorId: string;
  actorName: string;
  actorLogin: string;
  actorAvatarUrl: string | null;
  /** How summaries name the actor: "Alice 的 codex" for an agent. */
  summaryName?: string;
  /** system: Kanby itself, e.g. accepting a verified delivery on its own. */
  source?: 'user' | 'agent' | 'system';
};

export type TaskRecord = WorkFields & {
  id: string;
  number?: number;
  title: string;
  note: string;
  tag: TaskTag;
  owner: AuthUser;
  owners: AuthUser[];
  due?: string;
  status: ColumnId;
  position: number;
  updatedAt: number;
  archivedAt?: number;
  archiveReason?: StoredArchiveReason;
  reviewerId?: string;
  deliveryEvidence?: string[];
  parent?: {
    id: string;
    title: string;
    archived: boolean;
  };
  attachments: TaskAttachmentRecord[];
  acceptanceCriteria: TaskAcceptanceCriterionRecord[];
  githubLink?: TaskGitHubLinkRecord;
  githubLinks?: TaskGitHubLinkRecord[];
  agentState?: Omit<TaskAgentState, 'taskId'>;
  agentPresence?: TaskAgentPresence[];
  turn?: TaskTurn;
  /** The agent responsible for the card; see lib/task-agent-owner.ts. */
  agent?: TaskAgentOwner;
  submission?: TaskSubmission;
  /** Open waits: this card waits for these cards to be shipped or archived. */
  blockedBy?: TaskBlocker[];
  /** Rewritable "current state" shown above the description. */
  brief?: TaskBrief;
  reopenRequiresSubmission?: boolean;
};

export type TaskAcceptanceCriterionRecord = {
  id: string;
  body: string;
  completed: boolean;
  verifier?: CriterionVerifier;
  workflow?: string;
  /** Checking it needs a screenshot in the evidence. */
  requiresScreenshot?: true;
  evidence?: string;
  verifiedBy?: string;
  position: number;
  createdAt: number;
  updatedAt: number;
};

export type TaskGitHubLinkRecord = {
  repository: string;
  kind: 'issue' | 'pull_request';
  number: number;
  url: string;
  title: string;
  state: string;
  ciStatus: string | null;
  headSha?: string;
  deliveryRole?: GitHubDeliveryRole;
  primaryIssue?: boolean;
  /** Production release that first carried this merged PR. */
  release?: { commit: string; releasedAt: number };
  /** The project records production releases for this PR's repository. */
  releaseTracked?: boolean;
};

export type AttachmentPurpose = 'file' | 'report';

export type TaskAttachmentRecord = {
  id: string;
  name: string;
  contentType: string;
  size: number;
  createdAt: number;
  url: string;
  /** Reports do not count toward the per-card file limit or the delivery snapshot. */
  purpose: AttachmentPurpose;
  /** Reports only: 1-based version among reports with the same name. */
  version?: number;
  /** Reports only: false once a newer report with the same name exists. */
  latest?: boolean;
};

export type StoredTaskAttachment = TaskAttachmentRecord & {
  projectId: string;
  taskId: string;
  objectKey: string;
};

export type ProjectRecord = {
  id: string;
  name: string;
  slug: string;
  role: ProjectRole;
  memberCount: number;
  taskCount: number;
  shippedCount: number;
  updatedAt: number;
  autonomy: 'supervised' | 'peer' | 'autonomous';
};

export type ProjectMemberRecord = {
  id: string;
  login: string;
  name: string;
  avatarUrl: string | null;
  role: ProjectRole;
  pending?: boolean;
};

type TaskRow = Partial<TurnRow> &
  AgentOwnerRow &
  BriefRow &
  RelationRow & {
    submission_json?: string | null;
    blocked_by_json?: string | null;
    reopen_requires_submission?: number;
    id: string;
    task_number: number | null;
    title: string;
    note: string;
    tag: TaskTag;
    owner_id: string;
    owner_login: string;
    owner_name: string;
    owner_avatar_url: string | null;
    due: string | null;
    status: ColumnId;
    position: number;
    updated_at: number;
    archived_at: number | null;
    archive_reason?: StoredArchiveReason | null;
    reviewer_id?: string | null;
    delivery_evidence_json?: string | null;
    parent_task_id: string | null;
  };

type ParentTaskRow = {
  id: string;
  title: string;
  archived_at: number | null;
};

type TaskAttachmentRow = {
  id: string;
  project_id: string;
  task_id: string;
  object_key: string;
  file_name: string;
  content_type: string;
  size: number;
  created_at: number;
  purpose: AttachmentPurpose | null;
  version: number | null;
  latest: number | null;
};

/** Columns for `FROM task_attachments a`, including report versions. */
const ATTACHMENT_COLUMNS = `a.id, a.project_id, a.task_id, a.object_key, a.file_name, a.content_type, a.size, a.created_at, a.purpose,
  CASE WHEN a.purpose = 'report' THEN (SELECT COUNT(*) FROM task_attachments v
    WHERE v.task_id = a.task_id AND v.purpose = 'report' AND v.file_name = a.file_name
      AND (v.created_at < a.created_at OR (v.created_at = a.created_at AND v.id <= a.id))) END AS version,
  CASE WHEN a.purpose = 'report' THEN NOT EXISTS (SELECT 1 FROM task_attachments v
    WHERE v.task_id = a.task_id AND v.purpose = 'report' AND v.file_name = a.file_name
      AND (v.created_at > a.created_at OR (v.created_at = a.created_at AND v.id > a.id))) END AS latest`;

type TaskAcceptanceCriterionRow = {
  id: string;
  task_id: string;
  body: string;
  created_by?: string | null;
  completed: number;
  verifier: CriterionVerifier | null;
  workflow: string | null;
  requires_screenshot?: number;
  evidence: string | null;
  verified_by: string | null;
  position: number;
  created_at: number;
  updated_at: number;
};

type TaskAssigneeRow = {
  task_id: string;
  user_id: string;
  login: string;
  name: string;
  avatar_url: string | null;
  position: number;
};

type TaskGitHubLinkRow = {
  task_id: string;
  full_name: string;
  kind: 'issue' | 'pull_request';
  item_number: number;
  url: string;
  title: string;
  state: string;
  ci_status: string | null;
  head_sha: string | null;
  delivery_role: GitHubDeliveryRole;
  primary_issue: number;
  release_commit: string | null;
  released_at: number | null;
  release_tracked: number | null;
};

type DbBindings = { DB?: D1Database };

export function database(): D1Database {
  const db = (env as unknown as DbBindings).DB;
  if (!db) throw new Error('D1 binding DB is unavailable');
  return db;
}

function projectSlugBase(name: string, id: string) {
  const normalized = name
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/[^\p{Letter}\p{Number}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 56)
    .replace(/-+$/g, '');
  const slug = normalized || `project-${id.slice(0, 8)}`;
  return new Set(['api', 'demo', '_next']).has(slug) ? `project-${slug}` : slug;
}

async function uniqueProjectSlug(db: D1Database, name: string, id: string) {
  const base = projectSlugBase(name, id);
  const existing = await db
    .prepare('SELECT id FROM projects WHERE slug = ? AND id != ? LIMIT 1')
    .bind(base, id)
    .first<{ id: string }>();
  return existing ? `${base.slice(0, 47)}-${id.slice(0, 8)}` : base;
}

export async function ensureSchema(): Promise<void> {
  database();
}

function mapAttachment(row: TaskAttachmentRow): StoredTaskAttachment {
  return {
    id: row.id,
    projectId: row.project_id,
    taskId: row.task_id,
    objectKey: row.object_key,
    name: row.file_name,
    contentType: row.content_type,
    size: Number(row.size),
    createdAt: Number(row.created_at),
    url: `/api/attachments?id=${encodeURIComponent(row.id)}`,
    purpose: row.purpose === 'report' ? 'report' : 'file',
    ...(row.purpose === 'report'
      ? { version: Number(row.version ?? 1), latest: Boolean(row.latest) }
      : {}),
  };
}

/** The public shape of an attachment, without storage details. */
export function publicAttachment(
  attachment: StoredTaskAttachment,
): TaskAttachmentRecord {
  const {
    projectId: _projectId,
    taskId: _taskId,
    objectKey: _objectKey,
    ...record
  } = attachment;
  return record;
}

function mapAcceptanceCriterion(
  row: TaskAcceptanceCriterionRow,
): TaskAcceptanceCriterionRecord {
  return {
    id: row.id,
    body: row.body,
    completed: Boolean(row.completed),
    ...(row.verifier ? { verifier: row.verifier } : {}),
    ...(row.workflow ? { workflow: row.workflow } : {}),
    ...(row.requires_screenshot ? { requiresScreenshot: true as const } : {}),
    ...(row.evidence ? { evidence: row.evidence } : {}),
    ...(row.verified_by ? { verifiedBy: row.verified_by } : {}),
    position: Number(row.position),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function mapTaskAssignee(row: TaskAssigneeRow): AuthUser {
  return {
    id: row.user_id,
    login: row.login,
    name: row.name,
    avatarUrl: row.avatar_url,
  };
}

function mapTask(
  row: TaskRow,
  attachments: TaskAttachmentRecord[] = [],
  acceptanceCriteria: TaskAcceptanceCriterionRecord[] = [],
  assignees: AuthUser[] = [],
  githubLinks?: TaskGitHubLinkRecord[],
  agentState?: Omit<TaskAgentState, 'taskId'>,
  parent?: ParentTaskRow,
): TaskRecord {
  const legacyOwner: AuthUser = {
    id: row.owner_id,
    login: row.owner_login,
    name: row.owner_name,
    avatarUrl: row.owner_avatar_url,
  };
  const owners = assignees.length > 0 ? assignees : [legacyOwner];
  return {
    id: row.id,
    number: row.task_number == null ? undefined : Number(row.task_number),
    title: row.title,
    note: row.note,
    tag: row.tag,
    owner: owners[0] ?? legacyOwner,
    owners,
    due: row.due ?? undefined,
    status: row.status,
    position: row.position,
    updatedAt: Number(row.updated_at),
    archivedAt: row.archived_at == null ? undefined : Number(row.archived_at),
    ...(row.archived_at == null
      ? {}
      : { archiveReason: row.archive_reason ?? 'unknown' }),
    reviewerId: row.reviewer_id ?? undefined,
    deliveryEvidence: row.delivery_evidence_json
      ? (JSON.parse(row.delivery_evidence_json) as string[])
      : [],
    parent: parent
      ? {
          id: parent.id,
          title: parent.title,
          archived: parent.archived_at !== null,
        }
      : undefined,
    attachments,
    acceptanceCriteria,
    githubLink: githubLinks?.[0],
    githubLinks,
    agentState,
    agent: mapAgentOwner(row),
    ...(row.submission_json
      ? { submission: mapSubmission(row.submission_json) }
      : {}),
    ...(row.reopen_requires_submission
      ? { reopenRequiresSubmission: true }
      : {}),
    ...mapRelations(row),
    blockedBy: mapTaskBlockers(row.blocked_by_json),
    brief: mapTaskBrief(row),
    turn: mapTurn({
      turn_kind: row.turn_kind ?? null,
      turn_user_id: row.turn_user_id ?? null,
      turn_token_id: row.turn_token_id ?? null,
      turn_reason: row.turn_reason ?? null,
      turn_note: row.turn_note ?? null,
      turn_since: row.turn_since ?? null,
      turn_user_login: row.turn_user_login ?? null,
      turn_user_name: row.turn_user_name ?? null,
      turn_user_avatar_url: row.turn_user_avatar_url ?? null,
      turn_agent_name: row.turn_agent_name ?? null,
    }),
  };
}

function mapTaskGitHubLink(row: TaskGitHubLinkRow): TaskGitHubLinkRecord {
  return {
    repository: row.full_name,
    kind: row.kind,
    number: Number(row.item_number),
    url: row.url,
    title: row.title,
    state: row.state,
    ciStatus: row.ci_status,
    ...(row.kind === 'pull_request' && row.head_sha
      ? { headSha: row.head_sha }
      : {}),
    ...mapGitHubLinkRole(row),
    ...mapLinkRelease(row),
  };
}

export async function hasPendingProjectInvitation(
  username: string,
  emails: string[],
  githubUserId?: string,
): Promise<boolean> {
  await ensureSchema();
  const identities = [username, ...emails]
    .map((identity) => identity.trim().toLowerCase())
    .filter(Boolean);
  if (identities.length === 0 && !githubUserId) return false;
  // Same matching as acceptance: an invitation bound to another GitHub id
  // does not admit whoever now holds that login.
  const row = await database()
    .prepare(
      `SELECT 1 AS found FROM project_invitations WHERE accepted_at IS NULL AND (
         github_user_id = ?
         OR (github_user_id IS NULL AND identity IN (SELECT value FROM json_each(?)))
       ) LIMIT 1`,
    )
    .bind(githubUserId ?? null, JSON.stringify(identities))
    .first<{ found: number }>();
  return Boolean(row?.found);
}

export async function hasActiveProjectMembership(
  userId: string,
): Promise<boolean> {
  await ensureSchema();
  const row = await database()
    .prepare('SELECT 1 AS found FROM project_members WHERE user_id = ? LIMIT 1')
    .bind(userId)
    .first<{ found: number }>();
  return Boolean(row?.found);
}

/** Placeholder logins start with "#", which GitHub logins never contain. */
export const STALE_LOGIN_PREFIX = '#';

function releaseStaleLogin(db: D1Database, login: string, ownerId: string) {
  return db
    .prepare(
      `UPDATE users SET login = '${STALE_LOGIN_PREFIX}' || id WHERE login = ? AND id != ?`,
    )
    .bind(login, ownerId);
}

/**
 * Sign-in through GitHub OAuth, with the profile GitHub just returned. Only
 * this path may move a login between rows: GitHub logins can be renamed and
 * reused, so another row still holding this login is stale and is released
 * (to a value no GitHub login can take) before this user claims it. Login- or
 * e-mail-addressed invitations are accepted only here, from fresh data.
 */
export async function registerOAuthUser(
  user: AuthUser,
  emails: string[] = [],
): Promise<void> {
  await ensureSchema();
  const db = database();
  const now = Date.now();
  const login = user.login.toLowerCase();
  await db.batch([
    releaseStaleLogin(db, login, user.id),
    db
      .prepare(
        `INSERT INTO users (id, login, name, avatar_url, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET login = excluded.login, name = excluded.name, avatar_url = excluded.avatar_url, updated_at = excluded.updated_at`,
      )
      .bind(user.id, login, user.name, user.avatarUrl, now, now),
  ]);
  await acceptInvitations(user.id, [login, ...emails]);
  await claimLegacyProject(user.id, now);
}

/**
 * Keeps the row of a user with a valid session cookie. The cookie's login may
 * be up to 30 days stale, so this updates by id only and never writes a login
 * that another row holds; only invitations bound to this GitHub id are
 * accepted.
 */
export async function touchSessionUser(user: AuthUser): Promise<void> {
  await ensureSchema();
  const db = database();
  const now = Date.now();
  const login = user.login.toLowerCase();
  await db
    .prepare(
      `INSERT INTO users (id, login, name, avatar_url, created_at, updated_at)
     SELECT ?, CASE WHEN EXISTS (SELECT 1 FROM users WHERE login = ? AND id != ?)
                    THEN '${STALE_LOGIN_PREFIX}' || ? ELSE ? END, ?, ?, ?, ?
     WHERE 1
     ON CONFLICT(id) DO UPDATE SET name = excluded.name, avatar_url = excluded.avatar_url, updated_at = excluded.updated_at`,
    )
    .bind(
      user.id,
      login,
      user.id,
      user.id,
      login,
      user.name,
      user.avatarUrl,
      now,
      now,
    )
    .run();
  await acceptInvitations(user.id, []);
  await claimLegacyProject(user.id, now);
}

/**
 * Accepts pending invitations for this GitHub user: those bound to its id
 * (resolved when the invitation was made), plus unbound ones addressed to one
 * of `identities` (fresh OAuth login / verified e-mails). An invitation bound
 * to another id is never accepted by whoever now holds that login.
 */
async function acceptInvitations(userId: string, identities: string[]) {
  const db = database();
  const now = Date.now();
  const normalized = identities
    .map((identity) => identity.trim().toLowerCase())
    .filter(Boolean);
  const pendingForUser = `accepted_at IS NULL AND (
    github_user_id = ?
    OR (github_user_id IS NULL AND identity IN (SELECT value FROM json_each(?)))
  )`;
  const addresses = JSON.stringify(normalized);
  await db.batch([
    db
      .prepare(
        `INSERT OR IGNORE INTO project_members (project_id, user_id, role, created_at)
         SELECT project_id, ?, 'member', ? FROM project_invitations WHERE ${pendingForUser}`,
      )
      .bind(userId, now, userId, addresses),
    db
      .prepare(
        `UPDATE project_invitations SET accepted_at = ? WHERE ${pendingForUser}`,
      )
      .bind(now, userId, addresses),
  ]);
}

async function claimLegacyProject(userId: string, now: number) {
  const db = database();
  const membership = await db
    .prepare(
      'SELECT 1 AS member FROM project_members WHERE user_id = ? LIMIT 1',
    )
    .bind(userId)
    .first<{ member: number }>();
  if (membership?.member) return;
  const legacy = await db
    .prepare("SELECT owner_id FROM projects WHERE id = 'legacy'")
    .first<{ owner_id: string | null }>();
  if (!legacy || legacy.owner_id) return;
  await db.batch([
    db
      .prepare(
        "UPDATE projects SET owner_id = ?, updated_at = ? WHERE id = 'legacy' AND owner_id IS NULL",
      )
      .bind(userId, now),
    db
      .prepare(
        `INSERT OR IGNORE INTO project_members (project_id, user_id, role, created_at)
         SELECT id, owner_id, 'owner', ? FROM projects WHERE id = 'legacy' AND owner_id = ?`,
      )
      .bind(now, userId),
  ]);
}

export async function listProjects(userId: string): Promise<ProjectRecord[]> {
  await ensureSchema();
  const result = await database()
    .prepare(
      `SELECT p.id, p.name, p.slug, pm.role, p.updated_at, p.autonomy,
       (SELECT COUNT(*) FROM project_members all_members WHERE all_members.project_id = p.id) AS member_count,
       (SELECT COUNT(*) FROM tasks project_tasks WHERE project_tasks.project_id = p.id AND project_tasks.archived_at IS NULL) AS task_count,
       (SELECT COUNT(*) FROM tasks shipped_tasks WHERE shipped_tasks.project_id = p.id AND shipped_tasks.archived_at IS NULL AND shipped_tasks.status = 'shipped') AS shipped_count
     FROM projects p
     JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = ?
     ORDER BY p.updated_at DESC`,
    )
    .bind(userId)
    .all<{
      id: string;
      name: string;
      slug: string;
      role: ProjectRole;
      updated_at: number;
      autonomy: ProjectRecord['autonomy'];
      member_count: number;
      task_count: number;
      shipped_count: number;
    }>();
  return result.results.map((project) => ({
    autonomy: project.autonomy,
    id: project.id,
    name: project.name,
    slug: project.slug,
    role: project.role,
    memberCount: Number(project.member_count),
    taskCount: Number(project.task_count),
    shippedCount: Number(project.shipped_count),
    updatedAt: Number(project.updated_at),
  }));
}

export async function createProject(
  user: AuthUser,
  name: string,
): Promise<ProjectRecord> {
  await touchSessionUser(user);
  const db = database();
  const id = crypto.randomUUID();
  const slug = await uniqueProjectSlug(db, name, id);
  const now = Date.now();
  await db.batch([
    db
      .prepare(
        'INSERT INTO projects (id, name, slug, owner_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .bind(id, name, slug, user.id, now, now),
    db
      .prepare(
        "INSERT INTO project_members (project_id, user_id, role, created_at) VALUES (?, ?, 'owner', ?)",
      )
      .bind(id, user.id, now),
  ]);
  return {
    id,
    name,
    slug,
    role: 'owner',
    memberCount: 1,
    taskCount: 0,
    shippedCount: 0,
    updatedAt: now,
    // New projects let agents review each other (column default).
    autonomy: 'peer',
  };
}

export async function renameProject(
  projectId: string,
  name: string,
): Promise<void> {
  await ensureSchema();
  await database()
    .prepare('UPDATE projects SET name = ?, updated_at = ? WHERE id = ?')
    .bind(name, Date.now(), projectId)
    .run();
}

export async function getProjectRole(
  projectId: string,
  userId: string,
): Promise<ProjectRole | null> {
  await ensureSchema();
  const membership = await database()
    .prepare(
      'SELECT role FROM project_members WHERE project_id = ? AND user_id = ?',
    )
    .bind(projectId, userId)
    .first<{ role: ProjectRole }>();
  return membership?.role ?? null;
}

export async function listProjectMembers(
  projectId: string,
): Promise<ProjectMemberRecord[]> {
  await ensureSchema();
  const db = database();
  const [members, invitations] = await Promise.all([
    db
      .prepare(
        `SELECT u.id, u.login, u.name, u.avatar_url, pm.role
       FROM project_members pm JOIN users u ON u.id = pm.user_id
       WHERE pm.project_id = ? ORDER BY CASE pm.role WHEN 'owner' THEN 0 ELSE 1 END, pm.created_at`,
      )
      .bind(projectId)
      .all<{
        id: string;
        login: string;
        name: string;
        avatar_url: string | null;
        role: ProjectRole;
      }>(),
    db
      .prepare(
        'SELECT id, identity FROM project_invitations WHERE project_id = ? AND accepted_at IS NULL ORDER BY created_at',
      )
      .bind(projectId)
      .all<{ id: string; identity: string }>(),
  ]);
  return [
    ...members.results.map((member) => ({
      id: member.id,
      login: member.login,
      name: member.name,
      avatarUrl: member.avatar_url,
      role: member.role,
    })),
    ...invitations.results.map((invitation) => ({
      id: `invite:${invitation.id}`,
      login: invitation.identity,
      name: invitation.identity,
      avatarUrl: null,
      role: 'member' as const,
      pending: true,
    })),
  ];
}

export type GitHubLoginResolution =
  | { kind: 'found'; id: string; login: string }
  | { kind: 'not_found' }
  | { kind: 'unavailable' };

export type InviteResult = 'added' | 'invited' | 'not_found';

/**
 * Invites by e-mail or GitHub login. A login is resolved through GitHub to the
 * account that holds it now: a local row whose stored login is stale (renamed
 * since its last sign-in) is never added in its place. When GitHub cannot be
 * reached the invitation stays pending and is accepted only by whoever signs
 * in with that login.
 */
export async function inviteProjectMember(
  projectId: string,
  invitedBy: string,
  identity: string,
  resolveLogin?: (login: string) => Promise<GitHubLoginResolution>,
): Promise<InviteResult> {
  await ensureSchema();
  const normalized = identity.trim().toLowerCase().replace(/^@/, '');
  const db = database();
  const now = Date.now();
  let githubUserId: string | null = null;
  if (!normalized.includes('@')) {
    const resolution = resolveLogin
      ? await resolveLogin(normalized)
      : ({ kind: 'unavailable' } as const);
    if (resolution.kind === 'not_found') return 'not_found';
    if (resolution.kind === 'found') {
      const holder = await db
        .prepare('SELECT id FROM users WHERE id = ?')
        .bind(resolution.id)
        .first<{ id: string }>();
      const statements = [releaseStaleLogin(db, normalized, resolution.id)];
      if (holder)
        statements.push(
          db
            .prepare('UPDATE users SET login = ? WHERE id = ?')
            .bind(resolution.login.toLowerCase(), holder.id),
          db
            .prepare(
              "INSERT OR IGNORE INTO project_members (project_id, user_id, role, created_at) VALUES (?, ?, 'member', ?)",
            )
            .bind(projectId, holder.id, now),
        );
      await db.batch(statements);
      if (holder) return 'added';
      githubUserId = resolution.id;
    }
  }
  await db
    .prepare(
      `INSERT INTO project_invitations (id, project_id, identity, github_user_id, invited_by, created_at, accepted_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL)
     ON CONFLICT(project_id, identity) DO UPDATE SET github_user_id = excluded.github_user_id, invited_by = excluded.invited_by, created_at = excluded.created_at, accepted_at = NULL`,
    )
    .bind(
      crypto.randomUUID(),
      projectId,
      normalized,
      githubUserId,
      invitedBy,
      now,
    )
    .run();
  return 'invited';
}

export async function removeProjectMember(
  projectId: string,
  memberId: string,
): Promise<void> {
  await ensureSchema();
  const db = database();
  if (memberId.startsWith('invite:')) {
    await db
      .prepare(
        'DELETE FROM project_invitations WHERE project_id = ? AND id = ?',
      )
      .bind(projectId, memberId.slice(7))
      .run();
    return;
  }
  const now = Date.now();
  const removed = `NOT EXISTS (SELECT 1 FROM project_members WHERE project_id = ? AND user_id = ?)`;
  // Removing a member revokes their Agent Tokens for this project and frees
  // their claims, so re-adding the member later cannot revive old tokens.
  // Browser sessions are deliberately left alone: they are not project
  // scoped, every request re-checks membership, and signing the user out
  // everywhere would let any project owner log anyone out at will
  // (invite, then remove).
  await db.batch([
    db
      .prepare(
        "DELETE FROM project_members WHERE project_id = ? AND user_id = ? AND role != 'owner'",
      )
      .bind(projectId, memberId),
    db
      .prepare(
        // Every claim under any of the member's tokens, including tokens
        // they revoked earlier.
        `DELETE FROM task_agent_claims WHERE project_id = ? AND token_id IN (
           SELECT id FROM agents WHERE project_id = ? AND sponsor_user_id = ?
         ) AND ${removed}`,
      )
      .bind(projectId, projectId, memberId, projectId, memberId),
    db
      .prepare(
        `UPDATE agents SET status = 'retired', retired_at = ?
         WHERE project_id = ? AND sponsor_user_id = ? AND status <> 'retired' AND ${removed}`,
      )
      .bind(now, projectId, memberId, projectId, memberId),
    db
      .prepare(
        `UPDATE agent_tokens SET revoked_at = ?
         WHERE project_id = ? AND user_id = ? AND revoked_at IS NULL AND ${removed}`,
      )
      .bind(now, projectId, memberId, projectId, memberId),
  ]);
}

export async function listTasks(
  projectId: string,
  archived = false,
): Promise<TaskRecord[]> {
  await ensureSchema();
  const db = database();
  const archiveFilter = archived ? 'IS NOT NULL' : 'IS NULL';
  const visibleIds = `SELECT id FROM tasks WHERE project_id = ? AND archived_at ${archiveFilter}`;
  const [
    result,
    attachmentResult,
    acceptanceResult,
    assigneeResult,
    linkResult,
    parentResult,
  ] = await Promise.all([
    db
      .prepare(
        `SELECT t.id, t.task_number, t.title, t.note, t.tag, t.owner_id, t.owner_login, t.owner_name, t.owner_avatar_url, t.due, t.status, t.position, t.updated_at, t.archived_at, t.archive_reason, t.parent_task_id, t.reviewer_id, (SELECT json_group_array(value) FROM (SELECT value FROM task_delivery_evidence WHERE task_id = t.id ORDER BY value)) AS delivery_evidence_json,
           ${TURN_ROW_COLUMNS}, ${AGENT_OWNER_COLUMNS}, ${submissionColumn}, ${blockedByColumn}, ${briefColumns}, ${relationColumns}
         FROM tasks t ${TURN_ROW_JOINS} ${AGENT_OWNER_JOINS}
         WHERE t.project_id = ? AND t.archived_at ${archiveFilter}
         ORDER BY ${archived ? 't.archived_at DESC' : "CASE t.status WHEN 'ideas' THEN 0 WHEN 'building' THEN 1 ELSE 2 END, t.position ASC, t.created_at ASC, t.id ASC"}`,
      )
      .bind(projectId)
      .all<TaskRow>(),
    db
      .prepare(
        `SELECT ${ATTACHMENT_COLUMNS} FROM task_attachments a WHERE a.project_id = ? AND a.task_id IN (${visibleIds}) ORDER BY a.created_at ASC`,
      )
      .bind(projectId, projectId)
      .all<TaskAttachmentRow>(),
    db
      .prepare(
        `SELECT id, task_id, body, completed, position, created_at, updated_at, verifier, workflow, requires_screenshot, evidence, verified_by FROM task_acceptance_items WHERE project_id = ? AND task_id IN (${visibleIds}) ORDER BY task_id, position, created_at, id`,
      )
      .bind(projectId, projectId)
      .all<TaskAcceptanceCriterionRow>(),
    db
      .prepare(
        `SELECT ta.task_id, ta.user_id, u.login, u.name, u.avatar_url, ta.position
           FROM task_assignees ta JOIN users u ON u.id = ta.user_id
           WHERE ta.project_id = ? AND ta.task_id IN (${visibleIds})
           ORDER BY ta.task_id, ta.position, ta.created_at, ta.user_id`,
      )
      .bind(projectId, projectId)
      .all<TaskAssigneeRow>(),
    db
      .prepare(
        `SELECT gtl.task_id, gr.full_name, gtl.kind, gtl.item_number, gtl.url, gtl.title, gtl.state, gtl.ci_status, gtl.head_sha, ${linkedGitHubRoleColumns}, ${linkedReleaseColumns}
       FROM github_task_links gtl JOIN github_repositories gr ON gr.id = gtl.repository_id WHERE gtl.project_id = ? AND gtl.task_id IN (${visibleIds})
       ORDER BY (gtl.kind = 'pull_request') DESC, gtl.updated_at DESC, gtl.repository_id, gtl.item_number`,
      )
      .bind(projectId, projectId)
      .all<TaskGitHubLinkRow>(),
    db
      .prepare(`SELECT id, title, archived_at FROM tasks WHERE project_id = ? AND id IN (
        SELECT parent_task_id FROM tasks WHERE project_id = ? AND archived_at ${archiveFilter} AND parent_task_id IS NOT NULL
      )`)
      .bind(projectId, projectId)
      .all<ParentTaskRow>(),
  ]);
  const attachmentsByTask = new Map<string, TaskAttachmentRecord[]>();
  for (const row of attachmentResult.results) {
    const attachment = mapAttachment(row);
    const current = attachmentsByTask.get(row.task_id) ?? [];
    current.push(attachment);
    attachmentsByTask.set(row.task_id, current);
  }
  const linksByTask = new Map<string, TaskGitHubLinkRecord[]>();
  for (const row of linkResult.results) {
    const links = linksByTask.get(row.task_id) ?? [];
    links.push(mapTaskGitHubLink(row));
    linksByTask.set(row.task_id, links);
  }
  const acceptanceByTask = new Map<string, TaskAcceptanceCriterionRecord[]>();
  for (const row of acceptanceResult.results) {
    const items = acceptanceByTask.get(row.task_id) ?? [];
    items.push(mapAcceptanceCriterion(row));
    acceptanceByTask.set(row.task_id, items);
  }
  const assigneesByTask = new Map<string, AuthUser[]>();
  for (const row of assigneeResult.results) {
    const owners = assigneesByTask.get(row.task_id) ?? [];
    owners.push(mapTaskAssignee(row));
    assigneesByTask.set(row.task_id, owners);
  }
  const parentsById = new Map(parentResult.results.map((row) => [row.id, row]));
  const { listProjectAgentStates } = await import('@/lib/task-activity');
  const { taskPresence } = await import('@/lib/task-presence');
  const [agentStates, presence] = await Promise.all([
    archived ? [] : listProjectAgentStates(projectId),
    archived ? null : taskPresence(projectId),
  ]);
  const agentStatesByTask = new Map(
    agentStates.map(({ taskId, ...state }) => [taskId, state]),
  );
  return result.results.map((row) => ({
    ...mapTask(
      row,
      attachmentsByTask.get(row.id) ?? [],
      acceptanceByTask.get(row.id) ?? [],
      assigneesByTask.get(row.id) ?? [],
      linksByTask.get(row.id),
      agentStatesByTask.get(row.id),
      row.parent_task_id ? parentsById.get(row.parent_task_id) : undefined,
    ),
    agentPresence: presence?.get(row.id),
  }));
}

export function getTask(
  projectId: string,
  reference: string,
): Promise<TaskRecord | null> {
  // Preserve the mini API's exact, canonical KANBY-N reference matching.
  const number = /^KANBY-(0|[1-9]\d*)$/.exec(reference)?.[1];
  const key = number === undefined ? reference : Number(number);
  if (typeof key === 'number' && !Number.isSafeInteger(key))
    return Promise.resolve(null);
  return getTaskByKey(projectId, key);
}

/** Edit fields needed by the existing status transition; hydrate the response after the write. */
export async function getTaskForApproval(projectId: string, taskId: string) {
  await ensureSchema();
  const row = await database()
    .prepare(`SELECT t.id, t.title, t.note, t.tag, t.due, t.status, t.owner_id,
    (SELECT json_group_array(user_id) FROM (
      SELECT ta.user_id FROM task_assignees ta JOIN users u ON u.id = ta.user_id
      WHERE ta.project_id = t.project_id AND ta.task_id = t.id
      ORDER BY ta.position, ta.created_at, ta.user_id
    )) AS owner_ids
    FROM tasks t WHERE t.project_id = ? AND t.id = ? AND t.archived_at IS NULL`)
    .bind(projectId, taskId)
    .first<
      Pick<
        TaskRow,
        'id' | 'title' | 'note' | 'tag' | 'due' | 'status' | 'owner_id'
      > & { owner_ids: string }
    >();
  if (!row) return null;
  const owners: string[] = JSON.parse(row.owner_ids);
  const ownerIds = owners.length ? owners : [row.owner_id];
  return {
    id: row.id,
    title: row.title,
    note: row.note,
    tag: row.tag,
    due: row.due ?? undefined,
    status: row.status,
    ownerId: ownerIds[0],
    ownerIds,
  };
}

export function getTaskById(
  projectId: string,
  taskId: string,
  includeArchived = false,
): Promise<TaskRecord | null> {
  return getTaskByKey(projectId, taskId, includeArchived);
}

async function getTaskByKey(
  projectId: string,
  key: string | number,
  includeArchived = false,
): Promise<TaskRecord | null> {
  await ensureSchema();
  const db = database();
  const task = await db
    .prepare(
      `SELECT t.id, t.task_number, t.title, t.note, t.tag, t.owner_id, t.owner_login, t.owner_name, t.owner_avatar_url, t.due, t.status, t.position, t.updated_at, t.archived_at, t.archive_reason, t.parent_task_id, t.reviewer_id, (SELECT json_group_array(value) FROM (SELECT value FROM task_delivery_evidence WHERE task_id = t.id ORDER BY value)) AS delivery_evidence_json,
         ${TURN_ROW_COLUMNS}, ${AGENT_OWNER_COLUMNS}, ${submissionColumn}, ${blockedByColumn}, ${briefColumns}, ${relationColumns}
       FROM tasks t ${TURN_ROW_JOINS} ${AGENT_OWNER_JOINS}
       WHERE t.project_id = ? ${includeArchived ? '' : 'AND t.archived_at IS NULL'}
         AND ${typeof key === 'number' ? 't.task_number' : 't.id'} = ?`,
    )
    .bind(projectId, key)
    .first<TaskRow>();
  if (!task) return null;
  if (task.archived_at !== null) return hydrateTask(db, projectId, task);
  const { taskPresence } = await import('@/lib/task-presence');
  const [record, state, presence] = await Promise.all([
    hydrateTask(db, projectId, task),
    // Restrict the session lookup to the card already resolved in this project.
    db
      .prepare(
        `SELECT c.agent_name, c.lease_expires_at, c.updated_at,
         e.body AS latest_progress, e.created_at AS latest_progress_at, u.name AS owner_name
       FROM task_agent_claims c
       LEFT JOIN agents at ON at.id = c.token_id
       LEFT JOIN users u ON u.id = at.sponsor_user_id
       LEFT JOIN task_events e ON e.id = (
         SELECT recent.id FROM task_events recent
         WHERE recent.project_id = c.project_id AND recent.task_id = c.task_id
           AND recent.kind = 'agent.progress' AND recent.created_at >= c.created_at
         ORDER BY recent.created_at DESC, recent.id DESC LIMIT 1
       )
       WHERE c.task_id = ? AND c.project_id = ? AND c.lease_expires_at > ?`,
      )
      .bind(task.id, projectId, Date.now())
      .first<{
        agent_name: string;
        lease_expires_at: number;
        updated_at: number;
        latest_progress: string | null;
        latest_progress_at: number | null;
        owner_name: string | null;
      }>(),
    taskPresence(projectId, task.id),
  ]);
  return {
    ...record,
    agentPresence: presence.get(task.id),
    agentState: state
      ? {
          agentName: state.agent_name,
          agentLabel: state.owner_name
            ? `${state.owner_name} 的 ${state.agent_name}`
            : state.agent_name,
          leaseExpiresAt: Number(state.lease_expires_at),
          lastHeartbeatAt: Number(state.updated_at),
          latestProgress: state.latest_progress,
          latestProgressAt:
            state.latest_progress_at == null
              ? null
              : Number(state.latest_progress_at),
        }
      : undefined,
  };
}

// The insert trigger tracks allocated numbers, including writes from older workers.
export const NEXT_TASK_NUMBER_SQL =
  '(SELECT last_task_number + 1 FROM projects WHERE id = ?)';

export class InvalidTaskAssigneeError extends Error {
  constructor() {
    super('请选择当前项目成员');
    this.name = 'InvalidTaskAssigneeError';
  }
}

async function taskAssigneeProfiles(
  db: D1Database,
  projectId: string,
  userIds: string[],
) {
  const rows = await db
    .prepare(`SELECT u.id, u.login, u.name, u.avatar_url
    FROM project_members pm JOIN users u ON u.id = pm.user_id
    WHERE pm.project_id = ? AND pm.user_id IN (SELECT value FROM json_each(?))`)
    .bind(projectId, JSON.stringify(userIds))
    .all<{
      id: string;
      login: string;
      name: string;
      avatar_url: string | null;
    }>();
  return new Map(
    rows.results.map(({ avatar_url, ...user }) => [
      user.id,
      { ...user, avatarUrl: avatar_url },
    ]),
  );
}

export async function createTask(
  user: AuthUser,
  projectId: string,
  input: Pick<WorkFields, 'workType' | 'priority'> & {
    webCreateKey?: string;
    relation?: { kind: RelationKind; target: string };
    title: string;
    status: ColumnId;
    due?: string;
    note?: string;
    ownerIds?: string[];
    turnUserId?: string;
  },
  activityActor?: TaskActivityActor,
  assignmentActor?: CollabActor,
): Promise<TaskRecord> {
  await ensureSchema();
  const db = database();
  const now = Date.now();
  // The creation event and every effect of this insert commit in one batch.
  // Check before resolving mutable references, then again if another writer won.
  const key = activityActor && input.webCreateKey;
  const dedupeKey = key
    ? 'web-create:' + (await sha256Base64Url(JSON.stringify([user.id, key])))
    : null;
  const requestHash = key
    ? await sha256Base64Url(JSON.stringify(input))
    : undefined;
  async function replay() {
    if (!dedupeKey) return null;
    const receipt = await db
      .prepare(`SELECT task_id,json_extract(metadata,'$.requestHash') AS hash FROM task_events
      WHERE project_id=? AND dedupe_key=? AND kind='task.created' AND source='user' AND actor_id=?`)
      .bind(projectId, dedupeKey, user.id)
      .first<{ task_id: string; hash: string }>();
    if (!receipt) return null;
    if (receipt.hash !== requestHash)
      throw new TaskSubmissionError(
        409,
        'idempotency_conflict',
        '这份草稿已提交，请先查看已创建的卡片。',
      );
    const existing = await getTaskById(projectId, receipt.task_id);
    if (!existing)
      throw new TaskSubmissionError(
        409,
        'idempotency_conflict',
        '已创建的卡片已归档。',
      );
    return existing;
  }
  const existing = await replay();
  if (existing) return existing;
  const target = input.relation
    ? await (
        await import('@/lib/task-relations')
      ).relationTarget(projectId, input.relation.target)
    : null;
  const ownerIds = input.ownerIds ?? [user.id];
  const firstTurnId = input.turnUserId ?? ownerIds[0];
  const taskMemberIds = [
    ...new Set([...ownerIds, ...(firstTurnId ? [firstTurnId] : [])]),
  ];
  const memberIds = [...new Set([user.id, ...taskMemberIds])];
  const members = taskMemberIds.some((id) => id !== user.id)
    ? await taskAssigneeProfiles(db, projectId, taskMemberIds)
    : new Map([[user.id, user]]);
  const owners = ownerIds.flatMap((id) => {
    const member = members.get(id);
    return member ? [member] : [];
  });
  const owner = owners[0];
  if (
    !owner ||
    owners.length !== ownerIds.length ||
    (firstTurnId && !members.has(firstTurnId))
  )
    throw new InvalidTaskAssigneeError();
  const recipient =
    firstTurnId && input.status !== 'shipped'
      ? members.get(firstTurnId)
      : undefined;
  const positionRow = await db
    .prepare(
      'SELECT COALESCE(MAX(position), -1) + 1 AS position FROM tasks WHERE project_id = ? AND status = ? AND archived_at IS NULL',
    )
    .bind(projectId, input.status)
    .first<{ position: number }>();
  const task: TaskRecord = {
    id: crypto.randomUUID(),
    title: input.title,
    workType:
      input.workType ?? (input.relation?.kind === 'fixes' ? 'bug' : 'task'),
    priority: input.priority ?? null,
    relations:
      target && input.relation
        ? [{ kind: input.relation.kind, id: target.id }]
        : [],
    note: input.note || '刚刚创建，补充一点上下文吧',
    tag: '产品',
    due: input.due || undefined,
    owner,
    owners,
    status: input.status,
    position: Number(positionRow?.position ?? 0),
    updatedAt: now,
    attachments: [],
    acceptanceCriteria: [],
  };
  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO tasks
        (id, project_id, task_number, title, note, tag, owner_id, owner_login, owner_name, owner_avatar_url, due, status, position, created_at, updated_at, created_by,work_type,priority)
       SELECT ?, ?, ${NEXT_TASK_NUMBER_SQL}, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,?,?
       WHERE (SELECT COUNT(*) FROM project_members
         WHERE project_id = ? AND user_id IN (SELECT value FROM json_each(?))) = ?
         AND (? IS NULL OR NOT EXISTS(SELECT 1 FROM task_events WHERE project_id=? AND dedupe_key=?))
         AND (? IS NULL OR EXISTS(SELECT 1 FROM tasks WHERE id=? AND project_id=? AND archived_at IS NULL))`,
      )
      .bind(
        task.id,
        projectId,
        projectId,
        task.title,
        task.note,
        task.tag,
        owner.id,
        owner.login,
        owner.name,
        owner.avatarUrl,
        task.due ?? null,
        task.status,
        task.position,
        now,
        now,
        user.id,
        task.workType,
        task.priority,
        projectId,
        JSON.stringify(memberIds),
        memberIds.length,
        dedupeKey,
        projectId,
        dedupeKey,
        target?.id ?? null,
        target?.id ?? null,
        projectId,
      ),
    ...ownerIds.map((id, index) =>
      db
        .prepare(`INSERT INTO task_assignees (project_id, task_id, user_id, position, created_at)
        SELECT project_id, tasks.id, ?, ?, ? FROM tasks WHERE tasks.id = ? AND project_id = ?`)
        .bind(id, index, now, task.id, projectId),
    ),
    db
      .prepare(`UPDATE projects SET updated_at = ? WHERE id = ?
      AND EXISTS (SELECT 1 FROM tasks WHERE id = ? AND project_id = ?)`)
      .bind(now, projectId, task.id, projectId),
  ];
  if (activityActor) {
    const { prepareTaskActivityStatement } =
      await import('@/lib/task-activity');
    statements.push(
      prepareTaskActivityStatement(
        db,
        {
          projectId,
          taskId: task.id,
          source: 'user',
          kind: 'task.created',
          ...activityActor,
          summary: `${activityActor.actorName} 创建了任务`,
          dedupeKey,
          metadata: { status: input.status, requestHash },
          createdAt: now,
        },
        { onlyIfTaskUpdatedAt: now },
      ),
    );
  }
  if (target && input.relation) {
    const { createLinkStatements } = await import('@/lib/task-relations');
    statements.push(
      ...createLinkStatements(
        projectId,
        task.id,
        target,
        input.relation.kind,
        assignmentActor ?? (await import('@/lib/turns')).userCollabActor(user),
      ),
    );
  }
  const turnIndex = statements.length;
  const initialTurn = recipient
    ? (await import('@/lib/task-initial-turn')).prepareTaskInitialTurn(db, {
        projectId,
        taskId: task.id,
        title: task.title,
        recipient,
        actor:
          assignmentActor ??
          (await import('@/lib/turns')).userCollabActor(user),
        assigneeRevision: null,
        now,
      })
    : null;
  if (initialTurn) statements.push(...initialTurn.statements);
  statements.push(
    db.prepare('SELECT task_number FROM tasks WHERE id = ?').bind(task.id),
  );
  const results = await db.batch<{ task_number: number }>(statements);
  if (!results[0]?.meta.changes) {
    const winner = await replay();
    if (winner) return winner;
    if (target)
      throw new TaskSubmissionError(
        409,
        'relation_conflict',
        '关联目标或项目成员已变化，请刷新',
      );
    throw new InvalidTaskAssigneeError();
  }
  const turn =
    initialTurn && results[turnIndex]?.meta.changes
      ? initialTurn.turn
      : undefined;
  if (turn && initialTurn?.notify) {
    const { dispatchTaskEventNotifications } =
      await import('@/lib/task-submissions');
    await dispatchTaskEventNotifications();
  }
  return { ...task, number: results.at(-1)?.results[0]?.task_number, turn };
}

export class TaskRevisionConflictError extends Error {
  readonly currentUpdatedAt: number;

  constructor(currentUpdatedAt: number) {
    super('Task was changed by another user or agent');
    this.name = 'TaskRevisionConflictError';
    this.currentUpdatedAt = currentUpdatedAt;
  }
}

export class TaskClaimConflictError extends Error {
  constructor() {
    super('Task is actively claimed by another Agent Token');
    this.name = 'TaskClaimConflictError';
  }
}

export class TaskHierarchyError extends Error {
  constructor() {
    super('Nested tasks cannot be split');
    this.name = 'TaskHierarchyError';
  }
}

export class AcceptanceCriterionRevisionConflictError extends Error {
  readonly currentUpdatedAt: number;
  readonly currentTaskUpdatedAt: number;

  constructor(currentUpdatedAt: number, currentTaskUpdatedAt: number) {
    super('Acceptance criterion was changed by another user');
    this.name = 'AcceptanceCriterionRevisionConflictError';
    this.currentUpdatedAt = currentUpdatedAt;
    this.currentTaskUpdatedAt = currentTaskUpdatedAt;
  }
}

export class AcceptanceCriteriaLimitError extends Error {
  constructor() {
    super('A task can have at most 20 acceptance criteria');
    this.name = 'AcceptanceCriteriaLimitError';
  }
}

function prepareAcceptanceRead(
  db: D1Database,
  projectId: string,
  taskId: string,
) {
  return db
    .prepare(
      'SELECT id, task_id, body, completed, position, created_at, updated_at, verifier, workflow, requires_screenshot, evidence, verified_by FROM task_acceptance_items WHERE task_id = ? AND project_id = ? ORDER BY position, created_at, id',
    )
    .bind(taskId, projectId);
}

function acceptanceWriteResult(
  result: D1Result<TaskAcceptanceCriterionRow>,
  taskUpdatedAt: number,
) {
  return {
    acceptanceCriteria: result.results.map(mapAcceptanceCriterion),
    taskUpdatedAt,
  };
}

async function diagnoseAcceptanceConflict(
  projectId: string,
  taskId: string,
  criterionId?: string,
): Promise<null> {
  const db = database();
  const task = await db
    .prepare(
      'SELECT updated_at FROM tasks WHERE id = ? AND project_id = ? AND archived_at IS NULL',
    )
    .bind(taskId, projectId)
    .first<{ updated_at: number }>();
  if (!task) return null;
  if (criterionId) {
    const item = await db
      .prepare(
        'SELECT updated_at FROM task_acceptance_items WHERE id = ? AND task_id = ? AND project_id = ?',
      )
      .bind(criterionId, taskId, projectId)
      .first<{ updated_at: number }>();
    if (item)
      throw new AcceptanceCriterionRevisionConflictError(
        Number(item.updated_at),
        Number(task.updated_at),
      );
  }
  throw new TaskRevisionConflictError(Number(task.updated_at));
}

async function pendingCriterionReview(
  db: D1Database,
  projectId: string,
  taskId: string,
) {
  return db
    .prepare(
      "SELECT acceptor_user_id FROM task_submissions WHERE project_id = ? AND task_id = ? AND status = 'pending'",
    )
    .bind(projectId, taskId)
    .first<{ acceptor_user_id: string }>();
}

// Agents may maintain the acceptance items agents wrote, but not weaken or
// remove the ones a member wrote: created_by is a user id for members and a
// token id for agents.
async function criterionWrittenByMember(
  db: D1Database,
  createdBy: string | null | undefined,
) {
  if (!createdBy) return false;
  return Boolean(
    await db
      .prepare('SELECT 1 FROM users WHERE id = ?')
      .bind(createdBy)
      .first(),
  );
}

function criterionMaintainerRequired() {
  return new CriterionVerificationError(
    403,
    'requires_human_criterion_editor',
    '人工或 CI 验收条件须由成员维护，CI 工作流须由项目负责人确认',
  );
}

async function requireCriterionWorkflowOwner(
  projectId: string,
  actor: TaskActivityActor,
) {
  if (
    (actor.source ?? 'user') !== 'user' ||
    (await getProjectRole(projectId, actor.actorId)) !== 'owner'
  )
    throw criterionMaintainerRequired();
}

function criterionContractLocked() {
  return new CriterionVerificationError(
    409,
    'acceptance_contract_locked',
    '请先退回验收，再修改验收条件',
  );
}

export async function createAcceptanceCriterion(
  projectId: string,
  taskId: string,
  body: string,
  expectedTaskUpdatedAt: number,
  actor: TaskActivityActor,
  configuration?: CriterionConfiguration,
) {
  await ensureSchema();
  const db = database();
  if (configuration && (await pendingCriterionReview(db, projectId, taskId)))
    throw criterionContractLocked();
  if (configuration?.verifier === 'ci')
    await requireCriterionWorkflowOwner(projectId, actor);
  const id = crypto.randomUUID();
  const now = Math.max(Date.now(), expectedTaskUpdatedAt + 1);
  const position = await db
    .prepare(
      'SELECT COALESCE(MAX(position), -1) + 1 AS position FROM task_acceptance_items WHERE project_id = ? AND task_id = ?',
    )
    .bind(projectId, taskId)
    .first<{ position: number }>();
  const { prepareTaskActivityStatement } = await import('@/lib/task-activity');
  const results = await db.batch<TaskAcceptanceCriterionRow>([
    db
      .prepare(
        `INSERT INTO task_acceptance_items
         (id, project_id, task_id, body, completed, position, created_by, created_at, updated_at, verifier, workflow, requires_screenshot)
         SELECT ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?
         WHERE EXISTS (
           SELECT 1 FROM tasks
           WHERE id = ? AND project_id = ? AND archived_at IS NULL AND updated_at = ?
         ) AND (
           SELECT COUNT(*) FROM task_acceptance_items WHERE project_id = ? AND task_id = ?
         ) < 20`,
      )
      .bind(
        id,
        projectId,
        taskId,
        body,
        Number(position?.position ?? 0),
        actor.actorId,
        now,
        now,
        configuration?.verifier ?? null,
        configuration?.workflow ?? null,
        configuration?.screenshot ? 1 : 0,
        taskId,
        projectId,
        expectedTaskUpdatedAt,
        projectId,
        taskId,
      ),
    db
      .prepare(
        `UPDATE tasks SET updated_at = ?
         WHERE id = ? AND project_id = ? AND archived_at IS NULL AND updated_at = ?
           AND EXISTS (SELECT 1 FROM task_acceptance_items WHERE id = ? AND task_id = ? AND project_id = ?)`,
      )
      .bind(
        now,
        taskId,
        projectId,
        expectedTaskUpdatedAt,
        id,
        taskId,
        projectId,
      ),
    db
      .prepare(
        `UPDATE projects SET updated_at = ? WHERE id = ? AND EXISTS (
           SELECT 1 FROM tasks WHERE id = ? AND project_id = ? AND updated_at = ?
         )`,
      )
      .bind(now, projectId, taskId, projectId, now),
    prepareTaskActivityStatement(
      db,
      {
        projectId,
        taskId,
        kind: 'acceptance.created',
        ...actor,
        source: actor.source ?? 'user',
        summary: `${actor.summaryName ?? actor.actorName} 添加了验收条件`,
        body,
        createdAt: now,
      },
      { onlyIfTaskUpdatedAt: now },
    ),
    prepareAcceptanceRead(db, projectId, taskId),
  ]);
  if (Number(results[0]?.meta.changes ?? 0) === 0) {
    const task = await db
      .prepare(
        'SELECT updated_at FROM tasks WHERE id = ? AND project_id = ? AND archived_at IS NULL',
      )
      .bind(taskId, projectId)
      .first<{ updated_at: number }>();
    if (!task) return null;
    if (Number(task.updated_at) !== expectedTaskUpdatedAt)
      throw new TaskRevisionConflictError(Number(task.updated_at));
    const count = await db
      .prepare(
        'SELECT COUNT(*) AS count FROM task_acceptance_items WHERE project_id = ? AND task_id = ?',
      )
      .bind(projectId, taskId)
      .first<{ count: number }>();
    if (Number(count?.count ?? 0) >= 20)
      throw new AcceptanceCriteriaLimitError();
    return null;
  }
  return acceptanceWriteResult(results.at(-1)!, now);
}

/**
 * Evidence may reference attachments of this card only. A check that requires
 * a screenshot needs at least one image among them.
 */
async function checkCriterionScreenshots(
  db: D1Database,
  projectId: string,
  taskId: string,
  evidence: string,
  required: boolean,
) {
  const ids = attachmentReferences([evidence]);
  const rows = ids.length
    ? (
        await db
          .prepare(
            `SELECT id, content_type FROM task_attachments WHERE project_id = ? AND task_id = ? AND id IN (${ids.map(() => '?').join(', ')})`,
          )
          .bind(projectId, taskId, ...ids)
          .all<{ id: string; content_type: string }>()
      ).results
    : [];
  if (rows.length !== ids.length)
    throw new CriterionVerificationError(
      400,
      'unknown_attachment',
      '证据引用了不在这张卡上的附件，请重新上传截图',
    );
  const images = rows.filter((row) => row.content_type.startsWith('image/'));
  if (images.length > MAX_CRITERION_SCREENSHOTS)
    throw new CriterionVerificationError(
      400,
      'too_many_screenshots',
      `每个验收项最多 ${MAX_CRITERION_SCREENSHOTS} 张截图`,
    );
  if (required && !images.length)
    throw new CriterionVerificationError(
      400,
      'screenshot_required',
      '这个验收项需要截图，请先添加截图',
    );
  return ids;
}

export async function updateAcceptanceCriterion(
  projectId: string,
  taskId: string,
  input: {
    id: string;
    body?: string;
    completed?: boolean;
    configuration?: CriterionConfiguration;
    evidence?: string;
    expectedUpdatedAt: number;
    expectedTaskUpdatedAt: number;
  },
  actor: TaskActivityActor,
) {
  await ensureSchema();
  const db = database();
  const current = await db
    .prepare(
      'SELECT body, completed, verifier, workflow, requires_screenshot, evidence, verified_by, created_by FROM task_acceptance_items WHERE id = ? AND task_id = ? AND project_id = ?',
    )
    .bind(input.id, taskId, projectId)
    .first<
      Pick<
        TaskAcceptanceCriterionRow,
        | 'body'
        | 'completed'
        | 'verifier'
        | 'workflow'
        | 'requires_screenshot'
        | 'evidence'
        | 'verified_by'
        | 'created_by'
      >
    >();
  if (!current) return null;
  const now = Math.max(
    Date.now(),
    input.expectedUpdatedAt + 1,
    input.expectedTaskUpdatedAt + 1,
  );
  const nextBody = input.body ?? current.body;
  const verifier = input.configuration?.verifier ?? current.verifier;
  const workflow = input.configuration
    ? (input.configuration.workflow ?? null)
    : current.workflow;
  const requiresScreenshot = input.configuration
    ? Boolean(input.configuration.screenshot)
    : Boolean(current.requires_screenshot);
  const contractChanged =
    nextBody !== current.body ||
    verifier !== current.verifier ||
    workflow !== current.workflow ||
    requiresScreenshot !== Boolean(current.requires_screenshot);
  const pending = await pendingCriterionReview(db, projectId, taskId);
  if (pending && contractChanged) throw criterionContractLocked();
  if (contractChanged) {
    if (
      actor.source === 'agent' &&
      (current.verifier === 'human' ||
        current.verifier === 'ci' ||
        (await criterionWrittenByMember(db, current.created_by)))
    )
      throw criterionMaintainerRequired();
    if (verifier === 'ci' || current.verifier === 'ci')
      await requireCriterionWorkflowOwner(projectId, actor);
  }
  const checking =
    input.completed !== undefined || input.evidence !== undefined;
  if (checking && verifier) {
    const source = actor.source ?? 'user';
    if (
      verifier === 'ci' ||
      (verifier === 'human' ? source !== 'user' : source !== 'agent')
    )
      throw new CriterionVerificationError(
        403,
        'wrong_criterion_verifier',
        '该验收项需要指定的验证人',
      );
    if (
      verifier === 'human' &&
      pending &&
      !(await getProjectRole(projectId, actor.actorId))
    )
      throw new CriterionVerificationError(
        403,
        'requires_designated_acceptor',
        '请由当前项目成员验证',
      );
    if (
      input.evidence !== undefined &&
      input.completed !== true &&
      (contractChanged || !current.completed)
    )
      throw new CriterionVerificationError(
        400,
        'criterion_check_required',
        '记录证据时请同时通过此验收项',
      );
    if (
      (input.completed === true || Boolean(current.completed)) &&
      input.completed !== false &&
      !(input.evidence ?? (!contractChanged && current.evidence))
    )
      throw new CriterionVerificationError(
        400,
        'criterion_evidence_required',
        '请填写此验收项的验证证据',
      );
  }
  const checkedIds =
    checking && verifier === 'human' && input.evidence !== undefined
      ? await checkCriterionScreenshots(
          db,
          projectId,
          taskId,
          input.evidence,
          requiresScreenshot,
        )
      : [];
  const nextCompleted =
    input.completed ??
    (!contractChanged || !verifier ? Boolean(current.completed) : false);
  const evidence = nextCompleted
    ? (input.evidence ?? (contractChanged ? null : current.evidence))
    : null;
  const verifiedBy =
    nextCompleted && verifier
      ? checking
        ? actor.actorId
        : current.verified_by
      : null;
  const completionChanged = Boolean(current.completed) !== nextCompleted;
  const { prepareTaskActivityStatement } = await import('@/lib/task-activity');
  const results = await db.batch<TaskAcceptanceCriterionRow>([
    db
      .prepare(
        `UPDATE task_acceptance_items SET body = ?, completed = ?, updated_at = ?, verifier = ?, workflow = ?, requires_screenshot = ?, evidence = ?, verified_by = ?,
         ci_head_sha = CASE WHEN ? THEN NULL ELSE ci_head_sha END,
         ci_repository_id = CASE WHEN ? THEN NULL ELSE ci_repository_id END,
         ci_updated_at = CASE WHEN ? THEN NULL ELSE ci_updated_at END
         WHERE id = ? AND task_id = ? AND project_id = ? AND updated_at = ?
           AND EXISTS (
             SELECT 1 FROM tasks
             WHERE id = ? AND project_id = ? AND archived_at IS NULL AND updated_at = ?
           )
           ${
             checkedIds.length
               ? `AND (SELECT count(*) FROM task_attachments a
              WHERE a.task_id = task_acceptance_items.task_id AND a.project_id = task_acceptance_items.project_id
              AND a.id IN (SELECT value FROM json_each(?))) = ?`
               : ''
           }
           ${checking && verifier === 'human' ? 'AND EXISTS (SELECT 1 FROM project_members WHERE project_id = ? AND user_id = ?)' : ''}`,
      )
      .bind(
        nextBody,
        nextCompleted ? 1 : 0,
        now,
        verifier,
        workflow,
        requiresScreenshot ? 1 : 0,
        evidence,
        verifiedBy,
        Number(contractChanged),
        Number(contractChanged),
        Number(contractChanged),
        input.id,
        taskId,
        projectId,
        input.expectedUpdatedAt,
        taskId,
        projectId,
        input.expectedTaskUpdatedAt,
        ...(checkedIds.length
          ? [JSON.stringify(checkedIds), checkedIds.length]
          : []),
        ...(checking && verifier === 'human' ? [projectId, actor.actorId] : []),
      ),
    db
      .prepare(
        `UPDATE tasks SET updated_at = ?
         WHERE id = ? AND project_id = ? AND archived_at IS NULL AND updated_at = ?
           AND EXISTS (
             SELECT 1 FROM task_acceptance_items
             WHERE id = ? AND task_id = ? AND project_id = ? AND updated_at = ?
           )`,
      )
      .bind(
        now,
        taskId,
        projectId,
        input.expectedTaskUpdatedAt,
        input.id,
        taskId,
        projectId,
        now,
      ),
    db
      .prepare(
        `UPDATE projects SET updated_at = ? WHERE id = ? AND EXISTS (
           SELECT 1 FROM tasks WHERE id = ? AND project_id = ? AND updated_at = ?
         )`,
      )
      .bind(now, projectId, taskId, projectId, now),
    prepareTaskActivityStatement(
      db,
      {
        projectId,
        taskId,
        kind: completionChanged
          ? nextCompleted
            ? 'acceptance.completed'
            : 'acceptance.reopened'
          : 'acceptance.updated',
        ...actor,
        source: actor.source ?? 'user',
        summary: completionChanged
          ? `${actor.summaryName ?? actor.actorName} ${nextCompleted ? '完成' : '重新打开'}了验收条件`
          : `${actor.summaryName ?? actor.actorName} 修改了验收条件`,
        body: nextBody,
        ...(verifier
          ? {
              metadata: {
                criterionId: input.id,
                verifier,
                evidence,
                ...(requiresScreenshot !== Boolean(current.requires_screenshot)
                  ? { screenshotRequired: requiresScreenshot }
                  : {}),
              },
            }
          : {}),
        createdAt: now,
      },
      { onlyIfTaskUpdatedAt: now },
    ),
    prepareAcceptanceRead(db, projectId, taskId),
  ]);
  if (Number(results[0]?.meta.changes ?? 0) === 0)
    return diagnoseAcceptanceConflict(projectId, taskId, input.id);
  return acceptanceWriteResult(results.at(-1)!, now);
}

export async function deleteAcceptanceCriterion(
  projectId: string,
  taskId: string,
  input: {
    id: string;
    expectedUpdatedAt: number;
    expectedTaskUpdatedAt: number;
  },
  actor: TaskActivityActor,
) {
  await ensureSchema();
  const db = database();
  const current = await db
    .prepare(
      'SELECT body, verifier, created_by FROM task_acceptance_items WHERE id = ? AND task_id = ? AND project_id = ?',
    )
    .bind(input.id, taskId, projectId)
    .first<
      Pick<TaskAcceptanceCriterionRow, 'body' | 'verifier' | 'created_by'>
    >();
  if (!current) return null;
  if (await pendingCriterionReview(db, projectId, taskId))
    throw criterionContractLocked();
  if (
    actor.source === 'agent' &&
    (current.verifier === 'human' ||
      (await criterionWrittenByMember(db, current.created_by)))
  )
    throw criterionMaintainerRequired();
  if (current.verifier === 'ci')
    await requireCriterionWorkflowOwner(projectId, actor);
  const now = Math.max(
    Date.now(),
    input.expectedUpdatedAt + 1,
    input.expectedTaskUpdatedAt + 1,
  );
  const { prepareTaskActivityStatement } = await import('@/lib/task-activity');
  const results = await db.batch<TaskAcceptanceCriterionRow>([
    db
      .prepare(
        `UPDATE tasks SET updated_at = ?
         WHERE id = ? AND project_id = ? AND archived_at IS NULL AND updated_at = ?
           AND EXISTS (
             SELECT 1 FROM task_acceptance_items
             WHERE id = ? AND task_id = ? AND project_id = ? AND updated_at = ?
           )`,
      )
      .bind(
        now,
        taskId,
        projectId,
        input.expectedTaskUpdatedAt,
        input.id,
        taskId,
        projectId,
        input.expectedUpdatedAt,
      ),
    db
      .prepare(
        `DELETE FROM task_acceptance_items
         WHERE id = ? AND task_id = ? AND project_id = ? AND updated_at = ?
           AND EXISTS (
             SELECT 1 FROM tasks WHERE id = ? AND project_id = ? AND updated_at = ?
           )`,
      )
      .bind(
        input.id,
        taskId,
        projectId,
        input.expectedUpdatedAt,
        taskId,
        projectId,
        now,
      ),
    db
      .prepare(
        `UPDATE projects SET updated_at = ? WHERE id = ? AND EXISTS (
           SELECT 1 FROM tasks WHERE id = ? AND project_id = ? AND updated_at = ?
         )`,
      )
      .bind(now, projectId, taskId, projectId, now),
    prepareTaskActivityStatement(
      db,
      {
        projectId,
        taskId,
        kind: 'acceptance.deleted',
        ...actor,
        source: actor.source ?? 'user',
        summary: `${actor.summaryName ?? actor.actorName} 删除了验收条件`,
        body: current.body,
        createdAt: now,
      },
      { onlyIfTaskUpdatedAt: now },
    ),
    prepareAcceptanceRead(db, projectId, taskId),
  ]);
  if (Number(results[0]?.meta.changes ?? 0) === 0)
    return diagnoseAcceptanceConflict(projectId, taskId, input.id);
  return acceptanceWriteResult(results.at(-1)!, now);
}

export async function splitTask(
  user: AuthUser,
  projectId: string,
  input: {
    parentTaskId: string;
    expectedUpdatedAt: number;
    titles?: string[];
    children?: SplitChildInput[];
  },
  activityActor?: TaskActivityActor & { source?: 'user' | 'agent' },
): Promise<{
  tasks: TaskRecord[];
  parentUpdatedAt: number;
  parent: TaskRecord | null;
} | null> {
  await ensureSchema();
  const db = database();
  const parsedChildren = parseSplitPlan(input);
  if (!parsedChildren)
    throw new TaskSubmissionError(
      400,
      'invalid_subtasks',
      'Invalid split plan',
    );
  const parent = await db
    .prepare(
      `SELECT id, title, tag, owner_id, owner_login, owner_name, owner_avatar_url, due, updated_at, parent_task_id, status, reviewer_id, (SELECT acceptor_user_id FROM task_submissions WHERE task_id = tasks.id AND status = 'pending') AS acceptor_id
       FROM tasks WHERE id = ? AND project_id = ? AND archived_at IS NULL`,
    )
    .bind(input.parentTaskId, projectId)
    .first<{
      id: string;
      title: string;
      tag: TaskTag;
      owner_id: string;
      owner_login: string;
      owner_name: string;
      owner_avatar_url: string | null;
      due: string | null;
      updated_at: number;
      parent_task_id: string | null;
      status: string;
      reviewer_id: string | null;
      acceptor_id: string | null;
    }>();
  if (!parent) return null;
  if (parent.parent_task_id) throw new TaskHierarchyError();
  if (parent.status === 'shipped')
    throw new TaskSubmissionError(
      409,
      'already_accepted',
      '已验收卡片不能拆分',
    );
  if (Number(parent.updated_at) !== input.expectedUpdatedAt)
    throw new TaskRevisionConflictError(Number(parent.updated_at));

  let defaultReviewer: string | undefined;
  for (const id of [
    parent.acceptor_id,
    parent.reviewer_id,
    parent.owner_id,
    user.id,
  ]) {
    if (id && (await getProjectRole(projectId, id))) {
      defaultReviewer = id;
      break;
    }
  }
  const children = parsedChildren.map((child) => ({
    ...child,
    reviewerId: child.reviewerId ?? defaultReviewer ?? parent.owner_id,
  }));
  const allocation = await prepareSplitAllocation(
    db,
    projectId,
    input.parentTaskId,
    children,
    activityActor,
    user.id,
  );
  const positionRow = await db
    .prepare(
      "SELECT COALESCE(MAX(position), -1) + 1 AS position FROM tasks WHERE project_id = ? AND status = 'ideas' AND archived_at IS NULL",
    )
    .bind(projectId)
    .first<{ position: number }>();
  const firstPosition = Number(positionRow?.position ?? 0);
  const now = Math.max(Date.now(), Number(parent.updated_at) + 1);
  const taskIds = children.map(() => crypto.randomUUID());
  // A legacy owner can have left the project. Give that child's first turn
  // to the member splitting it so the child still has someone to act.
  const statements: D1PreparedStatement[] = children.map((child, index) =>
    db
      .prepare(
        `INSERT INTO tasks
         (id, project_id, task_number, title, note, tag, owner_id, owner_login, owner_name, owner_avatar_url, due, status, position, created_at, updated_at, created_by, parent_task_id, reviewer_id,
          turn_kind, turn_user_id, turn_reason, turn_since)
         SELECT ?, project_id,
                (SELECT last_task_number + 1 FROM projects WHERE id = tasks.project_id),
                ?, ?, tag, owner_id, owner_login, owner_name, owner_avatar_url, due, 'ideas', ?, ?, ?, ?, id, ?,
                'member', COALESCE((SELECT pm.user_id FROM project_members pm
                  WHERE pm.project_id = tasks.project_id AND pm.user_id = tasks.owner_id), ?),
                'developing', ?
         FROM tasks
         WHERE id = ? AND project_id = ? AND archived_at IS NULL AND parent_task_id IS NULL AND status <> 'shipped' AND updated_at = ?
           AND EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id = tasks.project_id AND pm.user_id = ?)
           AND ${index === 0 ? allocation.guard : 'EXISTS (SELECT 1 FROM tasks child WHERE child.id = ?)'} `,
      )
      .bind(
        taskIds[index],
        child.title,
        child.note,
        firstPosition + index,
        now,
        now,
        user.id,
        child.reviewerId,
        user.id,
        now,
        input.parentTaskId,
        projectId,
        input.expectedUpdatedAt,
        user.id,
        ...(index === 0 ? allocation.values : [taskIds[0]]),
      ),
  );
  for (const taskId of taskIds) {
    statements.push(
      db
        .prepare(
          `INSERT INTO task_assignees (project_id, task_id, user_id, position, created_at)
           SELECT project_id, ?, user_id, position, ? FROM task_assignees
           WHERE task_id = ? AND project_id = ?
             AND EXISTS (SELECT 1 FROM tasks WHERE id = ? AND project_id = ? AND updated_at = ?)`,
        )
        .bind(
          taskId,
          now,
          input.parentTaskId,
          projectId,
          taskId,
          projectId,
          now,
        ),
      db
        .prepare(
          `INSERT INTO task_assignees (project_id, task_id, user_id, position, created_at)
           SELECT project_id, ?, owner_id, 0, ? FROM tasks
           WHERE id = ? AND project_id = ?
             AND NOT EXISTS (SELECT 1 FROM task_assignees WHERE task_id = ? AND project_id = ?)
             AND EXISTS (SELECT 1 FROM tasks WHERE id = ? AND project_id = ? AND updated_at = ?)`,
        )
        .bind(
          taskId,
          now,
          input.parentTaskId,
          projectId,
          input.parentTaskId,
          projectId,
          taskId,
          projectId,
          now,
        ),
    );
  }
  for (const [index, child] of children.entries())
    statements.push(...allocation.statements(child, taskIds[index], now));
  const createdGuard = 'EXISTS (SELECT 1 FROM tasks child WHERE child.id = ?)';
  const parentUpdateIndex = statements.length;
  statements.push(
    db
      .prepare(
        `UPDATE tasks SET updated_at = ? WHERE id = ? AND project_id = ? AND archived_at IS NULL AND parent_task_id IS NULL AND updated_at = ? AND ${createdGuard}`,
      )
      .bind(
        now,
        input.parentTaskId,
        projectId,
        input.expectedUpdatedAt,
        taskIds[0],
      ),
    db
      .prepare(
        `UPDATE projects SET updated_at = ? WHERE id = ? AND EXISTS (
           SELECT 1 FROM tasks WHERE id = ? AND project_id = ? AND updated_at = ?
         ) AND EXISTS (SELECT 1 FROM tasks child WHERE child.id = ?)`,
      )
      .bind(now, projectId, input.parentTaskId, projectId, now, taskIds[0]),
  );
  statements.push(
    db
      .prepare(
        `UPDATE task_submissions SET snapshot = json_set(COALESCE(snapshot, '{}'), '$.split', ?) WHERE task_id = ? AND project_id = ? AND status = 'pending' AND ${createdGuard}`,
      )
      .bind(`split:${taskIds[0]}`, input.parentTaskId, projectId, taskIds[0]),
  );
  if (activityActor) {
    const { source = 'user', ...actor } = activityActor;
    const { prepareTaskActivityStatement } =
      await import('@/lib/task-activity');
    statements.splice(
      parentUpdateIndex + 1,
      0,
      prepareTaskActivityStatement(
        db,
        {
          projectId,
          taskId: input.parentTaskId,
          source,
          kind: 'task.split',
          ...actor,
          summary: `${activityActor.actorName} 将任务拆分为 ${children.length} 个子任务`,
          metadata: {
            count: children.length,
            children: allocation.audit.map((child, i) => ({
              ...child,
              taskId: taskIds[i],
            })),
            requiresResubmission: Boolean(parent.acceptor_id),
          },
          createdAt: now,
        },
        { onlyIfPreviousStatementChanged: true },
      ),
    );
    statements.push(
      ...taskIds.map((taskId, index) =>
        prepareTaskActivityStatement(
          db,
          {
            projectId,
            taskId,
            source,
            kind: 'task.created',
            ...actor,
            summary: `${activityActor.actorName} 从「${parent.title}」拆分了子任务`,
            metadata: {
              parentTaskId: input.parentTaskId,
              allocation: allocation.audit[index],
            },
            createdAt: now,
          },
          { onlyIfTaskUpdatedAt: now },
        ),
      ),
    );
  }
  const results = await db.batch(statements);
  if (Number(results[parentUpdateIndex]?.meta.changes ?? 0) === 0) {
    const current = await db
      .prepare('SELECT updated_at FROM tasks WHERE id = ? AND project_id = ?')
      .bind(input.parentTaskId, projectId)
      .first<{ updated_at: number }>();
    if (current)
      throw new TaskRevisionConflictError(Number(current.updated_at));
    return null;
  }

  const activeTasks = await listTasks(projectId);
  const createdById = new Map(activeTasks.map((task) => [task.id, task]));
  return {
    tasks: taskIds.flatMap((taskId) => {
      const task = createdById.get(taskId);
      return task ? [task] : [];
    }),
    parentUpdatedAt: now,
    parent: createdById.get(input.parentTaskId) ?? null,
  };
}

export async function updateTask(
  projectId: string,
  input: {
    id: string;
    title: string;
    note: string;
    tag: TaskTag;
    ownerId: string;
    ownerIds?: string[];
    due?: string;
    status: ColumnId;
    expectedUpdatedAt: number;
    agentTokenId?: string;
    requireSubmission?: boolean;
    expectedSubmissionId?: string;
    /** Accept a stale delivery as this exact current version. */
    acceptCurrentVersion?: string;
    approval?: TaskApprovalDetails;
    requireCompleteChecklist?: boolean;
    assignmentActor?: CollabActor;
    activity?: {
      actor: TaskActivityActor;
      editSessionId?: string;
    };
  },
): Promise<TaskRecord | null> {
  await ensureSchema();
  const db = database();
  const existing = await db
    .prepare(
      `SELECT title, note, tag, owner_id, due, status, position, updated_at
       FROM tasks WHERE id = ? AND project_id = ? AND archived_at IS NULL`,
    )
    .bind(input.id, projectId)
    .first<{
      title: string;
      note: string;
      tag: TaskTag;
      owner_id: string;
      due: string | null;
      status: ColumnId;
      position: number;
      updated_at: number;
    }>();
  if (!existing) return null;
  const {
    finalizeTaskReview,
    prepareTaskReview,
    refreshStatements,
    statusReviewGuard,
    TaskSubmissionError,
  } = await import('@/lib/task-submissions');
  if (
    (input.agentTokenId || input.activity?.actor.source === 'agent') &&
    input.status !== existing.status &&
    (existing.status === 'shipped' || input.status === 'shipped') &&
    !(
      input.status === 'shipped' &&
      input.requireSubmission &&
      input.expectedSubmissionId &&
      input.activity?.actor.source === 'agent'
    )
  )
    throw new TaskSubmissionError(
      403,
      'requires_human_acceptance',
      '请通过明确的验收命令完成卡片；重开已完成卡片仍需人工操作',
    );
  if (input.status === 'ideas' && existing.status === 'building') {
    const pending = await db
      .prepare(
        `SELECT ${pendingSubmissionSql} AS pending FROM tasks WHERE id = ? AND project_id = ?`,
      )
      .bind(input.id, projectId)
      .first<{ pending: number }>();
    if (pending?.pending) throw submissionPendingError();
  }
  const review =
    input.status === 'shipped' && existing.status !== 'shipped'
      ? await prepareTaskReview(
          db,
          projectId,
          input.id,
          input.activity?.actor,
          'approve',
          input.requireSubmission,
          input.expectedSubmissionId,
          input.acceptCurrentVersion,
        )
      : null;
  if (input.requireSubmission && !review)
    throw new TaskSubmissionError(
      409,
      'no_pending_submission',
      '卡片没有待验收的提交',
    );
  if (!review && input.requireCompleteChecklist) {
    const incomplete = await db
      .prepare(
        `SELECT 1 FROM task_acceptance_items c WHERE task_id = ? AND project_id = ? AND ${criterionIncompleteSql} LIMIT 1`,
      )
      .bind(input.id, projectId)
      .first();
    if (incomplete)
      throw new TaskSubmissionError(
        409,
        'acceptance_incomplete',
        '请先完成开发和全部验收项',
      );
  }
  const guard = statusReviewGuard(input.status, review);
  const requestedOwnerIds = input.ownerIds ?? [input.ownerId];
  if (
    requestedOwnerIds.length < 1 ||
    requestedOwnerIds.length > 3 ||
    new Set(requestedOwnerIds).size !== requestedOwnerIds.length
  )
    return null;
  const memberPlaceholders = requestedOwnerIds.map(() => '?').join(', ');
  const ownerById = await taskAssigneeProfiles(
    db,
    projectId,
    requestedOwnerIds,
  );
  const owners = requestedOwnerIds.flatMap((ownerId) => {
    const owner = ownerById.get(ownerId);
    return owner ? [owner] : [];
  });
  if (owners.length !== requestedOwnerIds.length) return null;
  const owner = owners[0]!;
  const existingAssignees = await db
    .prepare(
      'SELECT user_id FROM task_assignees WHERE task_id = ? AND project_id = ? ORDER BY position, created_at, user_id',
    )
    .bind(input.id, projectId)
    .all<{ user_id: string }>();
  const existingOwnerIds = existingAssignees.results.length
    ? existingAssignees.results.map((assignee) => assignee.user_id)
    : [existing.owner_id];

  let position = Number(existing.position);
  if (existing.status !== input.status) {
    const target = await db
      .prepare(
        'SELECT COALESCE(MAX(position), -1) + 1 AS position FROM tasks WHERE project_id = ? AND status = ? AND archived_at IS NULL',
      )
      .bind(projectId, input.status)
      .first<{ position: number }>();
    position = Number(target?.position ?? 0);
  }
  const now = Math.max(Date.now(), Number(existing.updated_at) + 1);
  const assigneeRevision = crypto.randomUUID();
  const agentTokenId = input.agentTokenId ?? null;
  const updateStatement = db
    .prepare(
      `UPDATE tasks SET title = ?, note = ?, tag = ?, owner_id = ?, owner_login = ?, owner_name = ?, owner_avatar_url = ?, due = ?, status = ?, position = ?, updated_at = ?, assignee_revision = ?
     WHERE id = ? AND project_id = ? AND updated_at = ? AND archived_at IS NULL
       AND ${guard.sql}
       AND (? = 0 OR NOT EXISTS (SELECT 1 FROM task_acceptance_items c WHERE c.task_id = tasks.id AND ${criterionIncompleteSql}))
       AND (SELECT COUNT(*) FROM project_members WHERE project_id = ? AND user_id IN (${memberPlaceholders})) = ?
       AND (? IS NULL OR NOT EXISTS (
         SELECT 1 FROM task_agent_claims
         WHERE task_id = ? AND project_id = ? AND lease_expires_at > ? AND token_id != ?
       ))`,
    )
    .bind(
      input.title,
      input.note,
      input.tag,
      owner.id,
      owner.login,
      owner.name,
      owner.avatarUrl,
      input.due || null,
      input.status,
      position,
      now,
      assigneeRevision,
      input.id,
      projectId,
      input.expectedUpdatedAt,
      ...guard.values,
      input.requireCompleteChecklist ? 1 : 0,
      projectId,
      ...requestedOwnerIds,
      requestedOwnerIds.length,
      agentTokenId,
      input.id,
      projectId,
      Date.now(),
      agentTokenId,
    );
  const refresh = review ? refreshStatements(db, review) : null;
  const statements: D1PreparedStatement[] = [
    ...(refresh ? [refresh.before] : []),
    updateStatement,
    ...(review
      ? finalizeTaskReview(db, review, now, { approval: input.approval })
      : []),
    db
      .prepare(
        `DELETE FROM task_assignees WHERE task_id = ? AND project_id = ?
         AND EXISTS (SELECT 1 FROM tasks WHERE id = ? AND project_id = ? AND assignee_revision = ?)`,
      )
      .bind(input.id, projectId, input.id, projectId, assigneeRevision),
    ...requestedOwnerIds.map((ownerId, index) =>
      db
        .prepare(
          `INSERT INTO task_assignees (project_id, task_id, user_id, position, created_at)
           SELECT ?, ?, ?, ?, ?
           WHERE EXISTS (SELECT 1 FROM tasks WHERE id = ? AND project_id = ? AND assignee_revision = ?)
             AND EXISTS (SELECT 1 FROM project_members WHERE project_id = ? AND user_id = ?)`,
        )
        .bind(
          projectId,
          input.id,
          ownerId,
          index,
          now,
          input.id,
          projectId,
          assigneeRevision,
          projectId,
          ownerId,
        ),
    ),
    db
      .prepare(
        `UPDATE projects SET updated_at = ? WHERE id = ? AND EXISTS (
           SELECT 1 FROM tasks WHERE id = ? AND project_id = ? AND assignee_revision = ?
         )`,
      )
      .bind(now, projectId, input.id, projectId, assigneeRevision),
  ];
  if (input.activity) {
    const changedFields = [
      existing.title !== input.title ? 'title' : null,
      existing.note !== input.note ? 'note' : null,
      existing.tag !== input.tag ? 'tag' : null,
      existingOwnerIds.join('\0') !== requestedOwnerIds.join('\0')
        ? 'owners'
        : null,
      (existing.due ?? '') !== (input.due ?? '') ? 'due' : null,
      existing.status !== input.status ? 'status' : null,
    ].filter((field): field is string => Boolean(field));
    if (changedFields.length > 0) {
      const { prepareTaskActivityStatement } =
        await import('@/lib/task-activity');
      statements.push(
        prepareTaskActivityStatement(
          db,
          {
            projectId,
            taskId: input.id,
            source: 'user',
            kind: 'task.updated',
            ...input.activity.actor,
            summary: `${input.activity.actor.actorName} 修改了任务`,
            metadata: { fields: changedFields },
            dedupeKey: input.activity.editSessionId
              ? `edit:${input.id}:${input.activity.actor.actorId}:${input.activity.editSessionId}`
              : null,
            createdAt: now,
          },
          {
            onlyIfTaskUpdatedAt: now,
            onlyIfTaskAssigneeRevision: assigneeRevision,
          },
        ),
      );
    }
  }
  const turnIndex = statements.length;
  const initialTurn =
    input.assignmentActor &&
    existing.owner_id !== owner.id &&
    input.status !== 'shipped'
      ? (await import('@/lib/task-initial-turn')).prepareTaskInitialTurn(db, {
          projectId,
          taskId: input.id,
          title: input.title,
          recipient: owner,
          actor: input.assignmentActor,
          assigneeRevision,
          now,
        })
      : null;
  if (initialTurn) statements.push(...initialTurn.statements);
  if (refresh) statements.push(refresh.after);
  // Keep the returned task revision and its editable fields on the same write.
  statements.push(
    db
      .prepare(
        `SELECT t.id, t.task_number, t.title, t.note, t.tag, t.owner_id, t.owner_login, t.owner_name, t.owner_avatar_url, t.due, t.status, t.position, t.updated_at, t.archived_at, t.archive_reason, t.parent_task_id, t.reviewer_id, (SELECT json_group_array(value) FROM (SELECT value FROM task_delivery_evidence WHERE task_id = t.id ORDER BY value)) AS delivery_evidence_json,
           ${TURN_ROW_COLUMNS}, ${AGENT_OWNER_COLUMNS}, ${submissionColumn}, ${blockedByColumn}, ${briefColumns}, ${relationColumns}
         FROM tasks t ${TURN_ROW_JOINS} ${AGENT_OWNER_JOINS} WHERE t.id = ? AND t.project_id = ? AND t.assignee_revision = ?`,
      )
      .bind(input.id, projectId, assigneeRevision),
  );
  const results = await db.batch<TaskRow>(statements);
  const updateIndex = refresh ? 1 : 0;
  if (Number(results[updateIndex]?.meta.changes ?? 0) === 0) {
    // The delivery changed again after the reviewer looked at it.
    if (refresh && Number(results[0]?.meta.changes ?? 0) === 0)
      throw new TaskSubmissionError(
        409,
        'submission_stale',
        '交付刚刚又有变化，请查看最新内容后再验收',
      );
    const current = await db
      .prepare('SELECT updated_at FROM tasks WHERE id = ? AND project_id = ?')
      .bind(input.id, projectId)
      .first<{ updated_at: number }>();
    if (!current) return null;
    if (agentTokenId) {
      const blockingClaim = await db
        .prepare(
          'SELECT 1 AS found FROM task_agent_claims WHERE task_id = ? AND project_id = ? AND lease_expires_at > ? AND token_id != ? LIMIT 1',
        )
        .bind(input.id, projectId, Date.now(), agentTokenId)
        .first<{ found: number }>();
      if (blockingClaim) throw new TaskClaimConflictError();
    }
    throw new TaskRevisionConflictError(Number(current.updated_at));
  }
  if (initialTurn?.notify && results[turnIndex]?.meta.changes) {
    const { dispatchTaskEventNotifications } =
      await import('@/lib/task-submissions');
    await dispatchTaskEventNotifications();
  }
  const updated = results.at(-1)?.results[0];
  if (!updated) return null;
  return hydrateTask(db, projectId, updated, owners);
}

// Share the relationship loading and mapping used after a task update.
async function hydrateTask(
  db: D1Database,
  projectId: string,
  task: TaskRow,
  savedOwners?: AuthUser[],
): Promise<TaskRecord> {
  const [attachments, acceptanceCriteria, assignees, githubLinks, parent] =
    await Promise.all([
      db
        .prepare(
          `SELECT ${ATTACHMENT_COLUMNS} FROM task_attachments a WHERE a.task_id = ? AND a.project_id = ? ORDER BY a.created_at ASC`,
        )
        .bind(task.id, projectId)
        .all<TaskAttachmentRow>(),
      prepareAcceptanceRead(
        db,
        projectId,
        task.id,
      ).all<TaskAcceptanceCriterionRow>(),
      savedOwners
        ? null
        : db
            .prepare(
              `SELECT ta.task_id, ta.user_id, u.login, u.name, u.avatar_url, ta.position
       FROM task_assignees ta JOIN users u ON u.id = ta.user_id
       WHERE ta.task_id = ? AND ta.project_id = ?
       ORDER BY ta.position, ta.created_at, ta.user_id`,
            )
            .bind(task.id, projectId)
            .all<TaskAssigneeRow>(),
      db
        .prepare(
          `SELECT gtl.task_id, gr.full_name, gtl.kind, gtl.item_number, gtl.url, gtl.title, gtl.state, gtl.ci_status, gtl.head_sha, ${linkedGitHubRoleColumns}, ${linkedReleaseColumns}
     FROM github_task_links gtl JOIN github_repositories gr ON gr.id = gtl.repository_id WHERE gtl.task_id = ? AND gtl.project_id = ?
     ORDER BY (gtl.kind = 'pull_request') DESC, gtl.updated_at DESC, gtl.repository_id, gtl.item_number`,
        )
        .bind(task.id, projectId)
        .all<TaskGitHubLinkRow>(),
      task.parent_task_id
        ? db
            .prepare(
              'SELECT id, title, archived_at FROM tasks WHERE id = ? AND project_id = ?',
            )
            .bind(task.parent_task_id, projectId)
            .first<ParentTaskRow>()
        : null,
    ]);
  return mapTask(
    task,
    attachments.results.map(mapAttachment),
    acceptanceCriteria.results.map(mapAcceptanceCriterion),
    savedOwners ?? assignees?.results.map(mapTaskAssignee),
    githubLinks.results.length
      ? githubLinks.results.map(mapTaskGitHubLink)
      : undefined,
    undefined,
    parent ?? undefined,
  );
}

export async function taskBelongsToProject(
  taskId: string,
  projectId: string,
): Promise<boolean> {
  await ensureSchema();
  const row = await database()
    .prepare(
      'SELECT 1 AS found FROM tasks WHERE id = ? AND project_id = ? AND archived_at IS NULL',
    )
    .bind(taskId, projectId)
    .first<{ found: number }>();
  return Boolean(row?.found);
}

export async function countTaskAttachments(
  taskId: string,
  projectId: string,
): Promise<number> {
  await ensureSchema();
  const row = await database()
    .prepare(
      "SELECT COUNT(*) AS count FROM task_attachments WHERE task_id = ? AND project_id = ? AND purpose = 'file'",
    )
    .bind(taskId, projectId)
    .first<{ count: number }>();
  return Number(row?.count ?? 0);
}

/** Total bytes of every report version on a card. */
export async function taskReportBytes(
  taskId: string,
  projectId: string,
): Promise<number> {
  await ensureSchema();
  const row = await database()
    .prepare(
      "SELECT COALESCE(SUM(size), 0) AS bytes FROM task_attachments WHERE task_id = ? AND project_id = ? AND purpose = 'report'",
    )
    .bind(taskId, projectId)
    .first<{ bytes: number }>();
  return Number(row?.bytes ?? 0);
}

/** Files only; reports have their own byte budget. */
export const MAX_ATTACHMENTS_PER_TASK = 10;
/** Every report version on a card counts toward this budget. */
export const MAX_REPORT_BYTES_PER_TASK = 50 * 1024 * 1024;

export async function listTaskAttachments(
  taskId: string,
  projectId: string,
): Promise<StoredTaskAttachment[]> {
  await ensureSchema();
  const result = await database()
    .prepare(
      `SELECT ${ATTACHMENT_COLUMNS} FROM task_attachments a WHERE a.task_id = ? AND a.project_id = ? ORDER BY a.created_at ASC, a.id ASC`,
    )
    .bind(taskId, projectId)
    .all<TaskAttachmentRow>();
  return result.results.map(mapAttachment);
}

export async function createTaskAttachment(input: {
  projectId: string;
  taskId: string;
  objectKey: string;
  fileName: string;
  contentType: string;
  size: number;
  createdBy: string;
  purpose?: AttachmentPurpose;
}): Promise<TaskAttachmentRecord | null> {
  await ensureSchema();
  const db = database();
  const id = crypto.randomUUID();
  const createdAt = Date.now();
  const purpose = input.purpose ?? 'file';
  const quota =
    purpose === 'report'
      ? `(SELECT COALESCE(SUM(size), 0) FROM task_attachments WHERE task_id = ? AND project_id = ? AND purpose = 'report') + ? <= ?`
      : `(SELECT COUNT(*) FROM task_attachments WHERE task_id = ? AND project_id = ? AND purpose = 'file') < ?`;
  const result = await db
    .prepare(
      `INSERT INTO task_attachments (id, project_id, task_id, object_key, file_name, content_type, size, created_by, created_at, purpose)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
     WHERE ${quota}`,
    )
    .bind(
      id,
      input.projectId,
      input.taskId,
      input.objectKey,
      input.fileName,
      input.contentType,
      input.size,
      input.createdBy,
      createdAt,
      purpose,
      input.taskId,
      input.projectId,
      ...(purpose === 'report'
        ? [input.size, MAX_REPORT_BYTES_PER_TASK]
        : [MAX_ATTACHMENTS_PER_TASK]),
    )
    .run();
  if (Number(result.meta.changes ?? 0) === 0) return null;
  await db
    .prepare('UPDATE projects SET updated_at = ? WHERE id = ?')
    .bind(createdAt, input.projectId)
    .run();
  const stored = await getTaskAttachment(id);
  return stored
    ? publicAttachment(stored)
    : {
        id,
        name: input.fileName,
        contentType: input.contentType,
        size: input.size,
        createdAt,
        url: `/api/attachments?id=${encodeURIComponent(id)}`,
        purpose,
      };
}

export async function getTaskAttachment(
  id: string,
): Promise<StoredTaskAttachment | null> {
  await ensureSchema();
  const row = await database()
    .prepare(
      `SELECT ${ATTACHMENT_COLUMNS} FROM task_attachments a WHERE a.id = ?`,
    )
    .bind(id)
    .first<TaskAttachmentRow>();
  return row ? mapAttachment(row) : null;
}

export async function deleteTaskAttachment(
  id: string,
  projectId: string,
  miniUpload?: { userId: string; taskId: string },
): Promise<StoredTaskAttachment | null> {
  await ensureSchema();
  const db = database();
  const attachment = await getTaskAttachment(id);
  if (!attachment || attachment.projectId !== projectId) return null;
  const now = Date.now();
  // The check write verifies its attachment ids in the same statement.
  // Whichever operation commits first, the other cannot leave a dangling check.
  const [removed] = await db.batch([
    db
      .prepare(`DELETE FROM task_attachments AS a WHERE a.id = ? AND a.project_id = ?
      ${
        miniUpload
          ? `AND a.task_id=? AND a.created_by=? AND a.purpose='report'
       AND a.object_key LIKE 'mini/%' AND a.created_at >= ?
       AND EXISTS(SELECT 1 FROM project_members WHERE project_id=a.project_id AND user_id=a.created_by)`
          : ''
      }
      AND NOT EXISTS(SELECT 1 FROM task_acceptance_items c
        WHERE c.task_id=a.task_id AND c.project_id=a.project_id AND c.completed=1
        AND ${referencesAttachmentSql})`)
      .bind(
        id,
        projectId,
        ...(miniUpload
          ? [miniUpload.taskId, miniUpload.userId, now - 15 * 60_000]
          : []),
      ),
    db
      .prepare(
        'UPDATE projects SET updated_at = ? WHERE id = ? AND changes() > 0',
      )
      .bind(now, projectId),
  ]);
  if (!removed.meta.changes)
    throw new TaskSubmissionError(
      409,
      'attachment_in_use',
      '附件已被验收项引用或不可删除，请先检查相关验收项。',
    );
  return attachment;
}

export async function setTaskArchived(
  projectId: string,
  taskId: string,
  archived: boolean,
  expectedUpdatedAt: number,
  actor?: TaskActivityActor,
  requestedReason?: ArchiveReason,
): Promise<TaskRecord | null> {
  await ensureSchema();
  const db = database();
  const byAgent = actor?.source === 'agent';
  if (byAgent) {
    // Agents may drop work they decide is not needed, where the project lets
    // agents decide; restoring and archiving accepted work stay human.
    const { agentsMayDecide, getProjectAutonomy } =
      await import('@/lib/project-autonomy');
    if (!archived || !agentsMayDecide(await getProjectAutonomy(projectId, db)))
      throw new TaskArchiveError(
        403,
        'requires_human_archive',
        '请由项目成员在网页确认归档',
      );
    if (requestedReason !== 'cancelled' && requestedReason !== 'duplicate')
      throw new TaskArchiveError(
        400,
        'archive_reason_required',
        'Agent 归档时请选择 cancelled 或 duplicate',
      );
  }
  const previous = await db
    .prepare(
      'SELECT status, updated_at, archived_at, archive_reason FROM tasks WHERE id = ? AND project_id = ?',
    )
    .bind(taskId, projectId)
    .first<{
      status: ColumnId;
      updated_at: number;
      archived_at: number | null;
      archive_reason: StoredArchiveReason | null;
    }>();
  if (!previous) return null;
  if (
    previous.updated_at !== expectedUpdatedAt ||
    archived === (previous.archived_at !== null)
  )
    throw new TaskRevisionConflictError(previous.updated_at);

  const reason = archived
    ? (requestedReason ??
      (previous.status === 'shipped' ? 'accepted' : undefined))
    : (previous.archive_reason ?? 'unknown');
  if (!reason)
    throw new TaskArchiveError(
      400,
      'archive_reason_required',
      '请选择归档原因',
    );
  if (archived && reason === 'accepted' && previous.status !== 'shipped')
    throw new TaskArchiveError(
      409,
      'archive_requires_acceptance',
      '请先通过验收，或选择其他归档原因',
    );
  if (byAgent && previous.status === 'shipped')
    throw new TaskArchiveError(
      403,
      'requires_human_archive',
      '已上线的卡片请由项目成员归档',
    );

  const now = Math.max(Date.now(), expectedUpdatedAt + 1);
  const actorId = actor?.actorId ?? null;
  const updateStatement = db
    .prepare(
      `UPDATE tasks SET archived_at = ?, archive_reason = ?, updated_at = ?
     WHERE id = ? AND project_id = ? AND updated_at = ? AND status = ? AND archived_at IS ?
       AND (? IS NULL
         OR (? = 1 AND ${agentActiveSql('?', 'tasks.project_id')} AND NOT ${pendingSubmissionSql})
         OR (? = 0 AND EXISTS (
           SELECT 1 FROM project_members WHERE project_id = tasks.project_id AND user_id = ?
         )))`,
    )
    .bind(
      archived ? now : null,
      archived ? reason : null,
      now,
      taskId,
      projectId,
      expectedUpdatedAt,
      previous.status,
      previous.archived_at,
      actorId,
      byAgent ? 1 : 0,
      actorId,
      Date.now(),
      byAgent ? 1 : 0,
      actorId,
    );

  const statements: D1PreparedStatement[] = [updateStatement];
  if (actor) {
    const { prepareTaskActivityStatement } =
      await import('@/lib/task-activity');
    statements.push(
      prepareTaskActivityStatement(
        db,
        {
          ...actor,
          projectId,
          taskId,
          source: byAgent ? 'agent' : 'user',
          kind: archived ? 'task.archived' : 'task.restored',
          summary: `${actor.actorName}${archived ? '归档' : '恢复'}了任务`,
          metadata: { reason },
          createdAt: now,
        },
        { onlyIfPreviousStatementChanged: true },
      ),
    );
  }
  statements.push(
    db
      .prepare(
        'UPDATE projects SET updated_at = MAX(updated_at, ?) WHERE id = ? AND changes() > 0',
      )
      .bind(now, projectId),
  );
  if (archived) {
    statements.push(
      db
        .prepare(
          'DELETE FROM task_agent_claims WHERE task_id = ? AND project_id = ? AND changes() > 0',
        )
        .bind(taskId, projectId),
    );
  }

  const [result] = await db.batch(statements);
  if (!result?.meta.changes) {
    const current = await db
      .prepare('SELECT updated_at FROM tasks WHERE id = ? AND project_id = ?')
      .bind(taskId, projectId)
      .first<{ updated_at: number }>();
    if (current)
      throw new TaskRevisionConflictError(Number(current.updated_at));
    return null;
  }
  return getTaskById(projectId, taskId, archived);
}

export async function permanentlyDeleteArchivedTask(
  projectId: string,
  taskId: string,
  expectedUpdatedAt: number,
): Promise<string[] | null> {
  await ensureSchema();
  const db = database();
  const task = await db
    .prepare(
      'SELECT updated_at FROM tasks WHERE id = ? AND project_id = ? AND archived_at IS NOT NULL',
    )
    .bind(taskId, projectId)
    .first<{ updated_at: number }>();
  if (!task) return null;
  if (Number(task.updated_at) !== expectedUpdatedAt) {
    throw new TaskRevisionConflictError(Number(task.updated_at));
  }
  const attachments = await db
    .prepare(
      'SELECT object_key FROM task_attachments WHERE task_id = ? AND project_id = ?',
    )
    .bind(taskId, projectId)
    .all<{ object_key: string }>();
  const childRevision = await db
    .prepare(
      'SELECT COALESCE(MAX(updated_at), 0) AS updated_at FROM tasks WHERE project_id = ? AND parent_task_id = ?',
    )
    .bind(projectId, taskId)
    .first<{ updated_at: number }>();
  const now = Math.max(Date.now(), Number(childRevision?.updated_at ?? 0) + 1);
  const guard =
    'EXISTS (SELECT 1 FROM tasks WHERE id = ? AND project_id = ? AND archived_at IS NOT NULL AND updated_at = ?)';
  const results = await db.batch([
    db
      .prepare(
        `UPDATE tasks SET parent_task_id = NULL, updated_at = ?
         WHERE project_id = ? AND parent_task_id = ? AND ${guard}`,
      )
      .bind(now, projectId, taskId, taskId, projectId, expectedUpdatedAt),
    db
      .prepare(
        `DELETE FROM task_agent_updates WHERE task_id = ? AND project_id = ? AND ${guard}`,
      )
      .bind(taskId, projectId, taskId, projectId, expectedUpdatedAt),
    db
      .prepare(
        `DELETE FROM task_agent_claims WHERE task_id = ? AND project_id = ? AND ${guard}`,
      )
      .bind(taskId, projectId, taskId, projectId, expectedUpdatedAt),
    db
      .prepare(
        `DELETE FROM task_events WHERE task_id = ? AND project_id = ? AND ${guard}`,
      )
      .bind(taskId, projectId, taskId, projectId, expectedUpdatedAt),
    db
      .prepare(
        `DELETE FROM github_issue_imports WHERE task_id = ? AND project_id = ? AND ${guard}`,
      )
      .bind(taskId, projectId, taskId, projectId, expectedUpdatedAt),
    db
      .prepare(
        `DELETE FROM github_issue_publications WHERE task_id = ? AND project_id = ? AND ${guard}`,
      )
      .bind(taskId, projectId, taskId, projectId, expectedUpdatedAt),
    db
      .prepare(
        `DELETE FROM github_task_links WHERE task_id = ? AND project_id = ? AND ${guard}`,
      )
      .bind(taskId, projectId, taskId, projectId, expectedUpdatedAt),
    db
      .prepare(
        `DELETE FROM task_attachments WHERE task_id = ? AND project_id = ? AND ${guard}`,
      )
      .bind(taskId, projectId, taskId, projectId, expectedUpdatedAt),
    db
      .prepare(
        `DELETE FROM task_acceptance_items WHERE task_id = ? AND project_id = ? AND ${guard}`,
      )
      .bind(taskId, projectId, taskId, projectId, expectedUpdatedAt),
    db
      .prepare(
        `DELETE FROM task_assignees WHERE task_id = ? AND project_id = ? AND ${guard}`,
      )
      .bind(taskId, projectId, taskId, projectId, expectedUpdatedAt),
    db
      .prepare(`UPDATE projects SET updated_at = ? WHERE id = ? AND ${guard}`)
      .bind(now, projectId, taskId, projectId, expectedUpdatedAt),
    db
      .prepare(
        'DELETE FROM tasks WHERE id = ? AND project_id = ? AND archived_at IS NOT NULL AND updated_at = ?',
      )
      .bind(taskId, projectId, expectedUpdatedAt),
  ]);
  if (Number(results.at(-1)?.meta.changes ?? 0) === 0) {
    const current = await db
      .prepare('SELECT updated_at FROM tasks WHERE id = ? AND project_id = ?')
      .bind(taskId, projectId)
      .first<{ updated_at: number }>();
    if (current)
      throw new TaskRevisionConflictError(Number(current.updated_at));
    return null;
  }
  return attachments.results.map((attachment) => attachment.object_key);
}

export async function reorderTasks(
  projectId: string,
  items: {
    id: string;
    status: ColumnId;
    position: number;
    updatedAt?: number;
  }[],
  activity?: {
    movedTaskId?: string;
    actor: TaskActivityActor;
    requireClientRevision?: boolean;
  },
): Promise<{ id: string; updatedAt: number } | null> {
  await ensureSchema();
  const db = database();
  const { finalizeTaskReview, prepareTaskReview, statusReviewGuard } =
    await import('@/lib/task-submissions');
  const movedId =
    activity?.movedTaskId ?? (items.length === 1 ? items[0].id : undefined);
  const moved = items.find((item) => item.id === movedId);
  const previous = moved
    ? await db
        .prepare(`SELECT status, updated_at, ${pendingSubmissionSql} AS pending
        FROM tasks WHERE id = ? AND project_id = ? AND archived_at IS NULL`)
        .bind(moved.id, projectId)
        .first<{ status: ColumnId; updated_at: number; pending: number }>()
    : null;

  if (activity?.movedTaskId && (!moved || !previous))
    throw new TaskRevisionConflictError(previous?.updated_at ?? Date.now());
  const statements: D1PreparedStatement[] = [];
  let transition:
    | { id: string; revision: number; eventId: string | null }
    | undefined;
  if (moved && previous && moved.status !== previous.status) {
    if (
      activity?.requireClientRevision &&
      moved.updatedAt !== previous.updated_at
    )
      throw new TaskRevisionConflictError(previous.updated_at);
    if (previous.pending && moved.status === 'ideas')
      throw submissionPendingError();
    const review =
      moved.status === 'shipped'
        ? await prepareTaskReview(
            db,
            projectId,
            moved.id,
            activity?.actor,
            'approve',
          )
        : null;
    const guard = statusReviewGuard(moved.status, review);
    const revision = Math.max(Date.now(), previous.updated_at + 1);
    const eventId =
      activity?.movedTaskId === moved.id ? crypto.randomUUID() : null;
    transition = { id: moved.id, revision, eventId };
    statements.push(
      db
        .prepare(`UPDATE tasks SET status = ?, position = ?, updated_at = ?
      WHERE id = ? AND project_id = ? AND archived_at IS NULL AND updated_at = ? AND ${guard.sql}`)
        .bind(
          moved.status,
          moved.position,
          revision,
          moved.id,
          projectId,
          previous.updated_at,
          ...guard.values,
        ),
    );
    if (eventId && activity) {
      const { prepareTaskActivityStatement } =
        await import('@/lib/task-activity');
      statements.push(
        prepareTaskActivityStatement(
          db,
          {
            id: eventId,
            projectId,
            taskId: moved.id,
            source: 'user',
            kind: 'task.moved',
            ...activity.actor,
            summary: `${activity.actor.actorName} 移动了任务`,
            metadata: { from: previous.status, to: moved.status },
            createdAt: revision,
          },
          { onlyIfPreviousStatementChanged: true },
        ),
      );
    }
    if (review) statements.push(...finalizeTaskReview(db, review, revision));
  }

  // Neighboring cards keep their server-side column and revision. Stale rows are skipped.
  const neighbors = items.filter((item) => item.id !== transition?.id);
  if (neighbors.length) {
    statements.push(
      db
        .prepare(`WITH ordering AS (
      SELECT json_extract(value, '$.id') AS id, json_extract(value, '$.status') AS status,
        json_extract(value, '$.position') AS position, json_extract(value, '$.updatedAt') AS revision
      FROM json_each(?)
    )
    UPDATE tasks SET position = ordering.position
    FROM ordering
    WHERE tasks.id = ordering.id AND tasks.project_id = ? AND tasks.archived_at IS NULL
      AND tasks.status = ordering.status AND (ordering.revision IS NULL OR tasks.updated_at = ordering.revision)
      AND (? IS NULL OR EXISTS (SELECT 1 FROM task_events WHERE id = ?))`)
        .bind(
          JSON.stringify(neighbors),
          projectId,
          transition?.eventId ?? null,
          transition?.eventId ?? null,
        ),
    );
  }
  statements.push(
    db
      .prepare(
        'UPDATE projects SET updated_at = MAX(updated_at, ?) WHERE id = ?',
      )
      .bind(transition?.revision ?? Date.now(), projectId),
  );
  const results = await db.batch(statements);
  if (transition && !results[0]?.meta.changes) {
    const current = await db
      .prepare('SELECT updated_at FROM tasks WHERE id = ? AND project_id = ?')
      .bind(transition.id, projectId)
      .first<{ updated_at: number }>();
    throw new TaskRevisionConflictError(
      current?.updated_at ?? transition.revision,
    );
  }
  return transition
    ? { id: transition.id, updatedAt: transition.revision }
    : null;
}
