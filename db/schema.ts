import {
  check,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';
import { desc, sql } from 'drizzle-orm';

export const users = sqliteTable(
  'users',
  {
    id: text('id').primaryKey(),
    login: text('login').notNull(),
    name: text('name').notNull(),
    avatarUrl: text('avatar_url'),
    // Browser sessions issued at or before this time (ms) are rejected.
    sessionsRevokedAt: integer('sessions_revoked_at'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [uniqueIndex('idx_users_login').on(table.login)],
);

/** Logged-out browser session ids, kept until the cookie would expire. */
export const sessionRevocations = sqliteTable(
  'session_revocations',
  {
    sid: text('sid').primaryKey(),
    userId: text('user_id').notNull(),
    expiresAt: integer('expires_at').notNull(),
  },
  (table) => [index('idx_session_revocations_expiry').on(table.expiresAt)],
);

export const projects = sqliteTable(
  'projects',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    slug: text('slug'),
    ownerId: text('owner_id'),
    // Highest KANBY-n ever issued; never decreases, so numbers are not reused.
    lastTaskNumber: integer('last_task_number').notNull().default(0),
    // supervised | peer | autonomous: what agents may decide without a human.
    autonomy: text('autonomy').notNull().default('peer'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [uniqueIndex('idx_projects_slug').on(table.slug)],
);

export const projectMembers = sqliteTable(
  'project_members',
  {
    projectId: text('project_id').notNull(),
    userId: text('user_id').notNull(),
    role: text('role').notNull().default('member'),
    createdAt: integer('created_at').notNull(),
  },
  (table) => [
    uniqueIndex('idx_project_members_project_user').on(
      table.projectId,
      table.userId,
    ),
    index('idx_project_members_user').on(table.userId, table.projectId),
  ],
);

export const projectInvitations = sqliteTable(
  'project_invitations',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id').notNull(),
    identity: text('identity').notNull(),
    // GitHub user id the login resolved to when invited (null for e-mail or
    // when GitHub was unreachable); binds the invitation to that account.
    githubUserId: text('github_user_id'),
    invitedBy: text('invited_by').notNull(),
    createdAt: integer('created_at').notNull(),
    acceptedAt: integer('accepted_at'),
  },
  (table) => [
    uniqueIndex('idx_project_invitations_project_identity').on(
      table.projectId,
      table.identity,
    ),
    index('idx_project_invitations_identity').on(
      table.identity,
      table.acceptedAt,
    ),
  ],
);

export const tasks = sqliteTable(
  'tasks',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id').notNull(),
    taskNumber: integer('task_number'),
    title: text('title').notNull(),
    note: text('note').notNull().default(''),
    tag: text('tag').notNull().default('产品'),
    ownerId: text('owner_id').notNull(),
    ownerLogin: text('owner_login').notNull(),
    ownerName: text('owner_name').notNull(),
    ownerAvatarUrl: text('owner_avatar_url'),
    due: text('due'),
    status: text('status').notNull().default('ideas'),
    position: integer('position').notNull().default(0),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    assigneeRevision: text('assignee_revision'),
    archivedAt: integer('archived_at'),
    archiveReason: text('archive_reason', {
      enum: ['accepted', 'cancelled', 'duplicate', 'unknown'],
    }),
    createdBy: text('created_by').notNull(),
    parentTaskId: text('parent_task_id'),
    workType: text('work_type', {
      enum: ['task', 'feature', 'bug', 'improvement'],
    })
      .notNull()
      .default('task'),
    priority: text('priority', { enum: ['P0', 'P1', 'P2', 'P3'] }),
    reviewerId: text('reviewer_id'),
    // Whose turn it is. Orthogonal to status and deliberately not part of
    // updated_at so a handoff never conflicts with an open editor.
    turnKind: text('turn_kind'),
    turnUserId: text('turn_user_id'),
    turnTokenId: text('turn_token_id'),
    turnReason: text('turn_reason'),
    turnNote: text('turn_note'),
    turnSince: integer('turn_since'),
    brief: text('brief'),
    briefUpdatedAt: integer('brief_updated_at'),
    briefUpdatedBy: text('brief_updated_by'),
    // The agent responsible for the card over time, unlike a claim's lease.
    agentId: text('agent_id'),
  },
  (table) => [
    index('idx_tasks_project_turn').on(
      table.projectId,
      table.turnUserId,
      table.turnSince,
    ),
    index('idx_tasks_project_status_position').on(
      table.projectId,
      table.status,
      table.position,
    ),
    index('idx_tasks_owner_id').on(table.ownerId),
    index('idx_tasks_project_agent').on(table.projectId, table.agentId),
    check(
      'task_archive_reason',
      sql`${table.archiveReason} IN ('accepted', 'cancelled', 'duplicate', 'unknown')`,
    ),
    index('idx_tasks_project_archived').on(table.projectId, table.archivedAt),
    index('idx_tasks_project_parent').on(table.projectId, table.parentTaskId),
    uniqueIndex('idx_tasks_project_number').on(
      table.projectId,
      table.taskNumber,
    ),
  ],
);

export const taskAttachments = sqliteTable(
  'task_attachments',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id').notNull(),
    taskId: text('task_id').notNull(),
    objectKey: text('object_key').notNull(),
    fileName: text('file_name').notNull(),
    contentType: text('content_type').notNull(),
    size: integer('size').notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (table) => [
    uniqueIndex('idx_task_attachments_object_key').on(table.objectKey),
    index('idx_task_attachments_delivery').on(table.taskId, table.id),
    index('idx_task_attachments_project_task').on(
      table.projectId,
      table.taskId,
      table.createdAt,
    ),
  ],
);

export const taskAcceptanceItems = sqliteTable(
  'task_acceptance_items',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id').notNull(),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    body: text('body').notNull(),
    completed: integer('completed').notNull().default(0),
    verifier: text('verifier', { enum: ['human', 'agent', 'ci'] }),
    workflow: text('workflow'),
    evidence: text('evidence'),
    verifiedBy: text('verified_by'),
    ciRepositoryId: text('ci_repository_id'),
    ciHeadSha: text('ci_head_sha'),
    ciUpdatedAt: integer('ci_updated_at'),
    position: integer('position').notNull().default(0),
    createdBy: text('created_by').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [
    index('idx_task_acceptance_project_task_position').on(
      table.projectId,
      table.taskId,
      table.position,
      table.createdAt,
    ),
  ],
);

export const taskAssignees = sqliteTable(
  'task_assignees',
  {
    projectId: text('project_id').notNull(),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull(),
    position: integer('position').notNull().default(0),
    createdAt: integer('created_at').notNull(),
  },
  (table) => [
    uniqueIndex('idx_task_assignees_task_user').on(table.taskId, table.userId),
    index('idx_task_assignees_project_task_position').on(
      table.projectId,
      table.taskId,
      table.position,
    ),
  ],
);

export const githubInstallations = sqliteTable(
  'github_installations',
  {
    id: text('id').primaryKey(),
    accountId: text('account_id').notNull(),
    accountLogin: text('account_login').notNull(),
    accountType: text('account_type').notNull(),
    repositorySelection: text('repository_selection').notNull(),
    htmlUrl: text('html_url'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [index('idx_github_installations_account').on(table.accountId)],
);

export const githubProjectInstallations = sqliteTable(
  'github_project_installations',
  {
    projectId: text('project_id').primaryKey(),
    installationId: text('installation_id').notNull(),
    connectedBy: text('connected_by').notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (table) => [
    index('idx_github_project_installations_installation').on(
      table.installationId,
    ),
  ],
);

export const githubRepositories = sqliteTable(
  'github_repositories',
  {
    id: text('id').primaryKey(),
    installationId: text('installation_id').notNull(),
    name: text('name').notNull(),
    fullName: text('full_name').notNull(),
    htmlUrl: text('html_url').notNull(),
    defaultBranch: text('default_branch').notNull(),
    private: integer('private').notNull().default(0),
    active: integer('active').notNull().default(1),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [
    index('idx_github_repositories_installation').on(table.installationId),
    uniqueIndex('idx_github_repositories_full_name').on(table.fullName),
  ],
);

export const githubProjectRepositories = sqliteTable(
  'github_project_repositories',
  {
    projectId: text('project_id').notNull(),
    repositoryId: text('repository_id').notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (table) => [
    uniqueIndex('idx_github_project_repositories_pair').on(
      table.projectId,
      table.repositoryId,
    ),
    index('idx_github_project_repositories_repository').on(
      table.repositoryId,
      table.projectId,
    ),
  ],
);

export const githubTaskLinks = sqliteTable(
  'github_task_links',
  {
    taskId: text('task_id').notNull(),
    projectId: text('project_id').notNull(),
    repositoryId: text('repository_id').notNull(),
    kind: text('kind').notNull(),
    itemNumber: integer('item_number').notNull(),
    branch: text('branch'),
    url: text('url').notNull(),
    title: text('title').notNull(),
    state: text('state').notNull(),
    ciStatus: text('ci_status'),
    headSha: text('head_sha'),
    headUpdatedAt: integer('head_updated_at'),
    issueUpdatedAt: integer('issue_updated_at'),
    deliveryRole: text('delivery_role', { enum: ['required', 'reference'] })
      .notNull()
      .default('required'),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.taskId, table.repositoryId, table.kind, table.itemNumber],
    }),
    check(
      'github_task_links_delivery_role',
      sql`delivery_role IN ('required', 'reference')`,
    ),
    index('idx_github_task_links_project').on(table.projectId, table.updatedAt),
    index('idx_github_task_links_item').on(
      table.repositoryId,
      table.kind,
      table.itemNumber,
    ),
  ],
);

export const taskSubmissions = sqliteTable(
  'task_submissions',
  {
    taskId: text('task_id')
      .primaryKey()
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    id: text('id').notNull(),
    submitterUserId: text('submitter_user_id').notNull(),
    submitterTokenId: text('submitter_token_id'),
    acceptorUserId: text('acceptor_user_id').notNull(),
    // Set when the delivery was submitted to an agent; acceptorUserId is then
    // that agent's sponsor.
    acceptorAgentId: text('acceptor_agent_id'),
    status: text('status').notNull(),
    snapshot: text('snapshot'),
    evidence: text('evidence').notNull().default('[]'),
    evidenceHash: text('evidence_hash'),
    submittedAt: integer('submitted_at').notNull(),
  },
  (table) => [
    check(
      'task_submissions_status',
      sql`${table.status} IN ('pending', 'accepted', 'returned')`,
    ),
    index('idx_task_submissions_pending').on(table.status, table.submittedAt),
  ],
);

export const taskDeliveryEvidence = sqliteTable(
  'task_delivery_evidence',
  {
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    value: text('value').notNull(),
  },
  (table) => [primaryKey({ columns: [table.taskId, table.value] })],
);

export const taskSubmissionOutbox = sqliteTable(
  'task_submission_outbox',
  {
    eventId: text('event_id').primaryKey().notNull(),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    payload: text('payload').notNull(),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: integer('next_attempt_at').notNull(),
  },
  (table) => [index('idx_task_submission_outbox_due').on(table.nextAttemptAt)],
);

export const githubDeliveryRepositories = sqliteTable(
  'github_delivery_repositories',
  {
    projectId: text('project_id').primaryKey().notNull(),
    repositoryId: text('repository_id').notNull(),
  },
);

export const githubDeliveryDefaultMerges = sqliteTable(
  'github_delivery_default_merges',
  {
    repositoryId: text('repository_id').notNull(),
    itemNumber: integer('item_number').notNull(),
    mergedAt: integer('merged_at').notNull(),
  },
  (table) => [primaryKey({ columns: [table.repositoryId, table.itemNumber] })],
);

export const githubIssueRepositories = sqliteTable(
  'github_issue_repositories',
  {
    projectId: text('project_id').primaryKey().notNull(),
    repositoryId: text('repository_id').notNull(),
  },
);

export const githubAgentIssueRouting = sqliteTable(
  'github_agent_issue_routing',
  {
    projectId: text('project_id').primaryKey().notNull(),
  },
);

export const githubIssuePublications = sqliteTable(
  'github_issue_publications',
  {
    taskId: text('task_id').primaryKey().notNull(),
    projectId: text('project_id').notNull(),
    repositoryId: text('repository_id').notNull(),
    marker: text('marker').notNull().unique(),
    status: text('status').notNull().default('pending'),
    createdAt: integer('created_at').notNull(),
    nextAttemptAt: integer('next_attempt_at').notNull(),
    issueNumber: integer('issue_number'),
    error: text('error'),
    routeTokenId: text('route_token_id'),
    approvedBy: text('approved_by'),
    approvedTitle: text('approved_title'),
    approvedCardUrl: text('approved_card_url'),
    approvedAt: integer('approved_at'),
  },
  (table) => [
    index('idx_github_issue_publications_due').on(
      table.status,
      table.nextAttemptAt,
    ),
    index('idx_github_issue_publications_item').on(
      table.projectId,
      table.repositoryId,
      table.issueNumber,
    ),
  ],
);

export const githubEvents = sqliteTable(
  'github_events',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id').notNull(),
    repositoryId: text('repository_id').notNull(),
    kind: text('kind').notNull(),
    action: text('action').notNull(),
    itemNumber: integer('item_number'),
    title: text('title').notNull(),
    summary: text('summary').notNull(),
    url: text('url'),
    actorLogin: text('actor_login').notNull(),
    actorAvatarUrl: text('actor_avatar_url'),
    createdAt: integer('created_at').notNull(),
  },
  (table) => [
    index('idx_github_events_project_created').on(
      table.projectId,
      table.createdAt,
    ),
  ],
);

export const githubAutomationSettings = sqliteTable(
  'github_automation_settings',
  {
    projectId: text('project_id').primaryKey(),
    issueTaskCreation: integer('issue_task_creation').notNull().default(1),
    autoLinkPullRequests: integer('auto_link_pull_requests')
      .notNull()
      .default(1),
    pullRequestOpenStatus: text('pull_request_open_status').default('building'),
    completionStatus: text('completion_status').default('submit'),
    showCiFailures: integer('show_ci_failures').notNull().default(1),
    updatedBy: text('updated_by').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [index('idx_github_automation_updated').on(table.updatedAt)],
);

export const githubIssueImports = sqliteTable(
  'github_issue_imports',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id').notNull(),
    repositoryId: text('repository_id').notNull(),
    itemNumber: integer('item_number').notNull(),
    taskId: text('task_id').notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (table) => [
    uniqueIndex('idx_github_issue_imports_item').on(
      table.projectId,
      table.repositoryId,
      table.itemNumber,
    ),
    uniqueIndex('idx_github_issue_imports_task').on(table.taskId),
  ],
);

export const githubDeliveries = sqliteTable(
  'github_deliveries',
  {
    id: text('id').primaryKey(),
    event: text('event').notNull(),
    receivedAt: integer('received_at').notNull(),
    processedAt: integer('processed_at'),
    payload: text('payload'),
    status: text('status').notNull().default('pending'),
    attemptCount: integer('attempt_count').notNull().default(0),
    lastError: text('last_error'),
    nextRetryAt: integer('next_retry_at'),
    leaseExpiresAt: integer('lease_expires_at'),
    updatedAt: integer('updated_at'),
    installationId: text('installation_id'),
    repositoryId: text('repository_id'),
  },
  (table) => [
    index('idx_github_deliveries_received').on(table.receivedAt),
    index('idx_github_deliveries_retry').on(table.status, table.nextRetryAt),
  ],
);

export const githubSyncRuns = sqliteTable(
  'github_sync_runs',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id').notNull(),
    kind: text('kind').notNull(),
    status: text('status').notNull(),
    itemCount: integer('item_count').notNull().default(0),
    error: text('error'),
    startedAt: integer('started_at').notNull(),
    finishedAt: integer('finished_at'),
  },
  (table) => [
    index('idx_github_sync_runs_project_started').on(
      table.projectId,
      table.startedAt,
    ),
  ],
);

export const githubRedeliveryAttempts = sqliteTable(
  'github_redelivery_attempts',
  {
    deliveryId: text('delivery_id').primaryKey(),
    guid: text('guid').notNull(),
    attemptedAt: integer('attempted_at').notNull(),
    attemptCount: integer('attempt_count').notNull().default(1),
  },
  (table) => [uniqueIndex('idx_github_redelivery_guid').on(table.guid)],
);

export const githubConnectionStates = sqliteTable(
  'github_connection_states',
  {
    state: text('state').primaryKey(),
    projectId: text('project_id').notNull(),
    userId: text('user_id').notNull(),
    expiresAt: integer('expires_at').notNull(),
  },
  (table) => [
    index('idx_github_connection_states_expires').on(table.expiresAt),
  ],
);

// An agent is a first-class actor in a project. Its id is what every
// turn_token_id, target_token_id, submitter_token_id and claim token_id
// column stores; tokens are only its credentials.
export const agents = sqliteTable(
  'agents',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id').notNull(),
    sponsorUserId: text('sponsor_user_id').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    status: text('status').notNull().default('active'),
    createdAt: integer('created_at').notNull(),
    lastSeenAt: integer('last_seen_at'),
    retiredAt: integer('retired_at'),
  },
  (table) => [
    index('idx_agents_project').on(table.projectId, table.status),
    index('idx_agents_sponsor').on(
      table.projectId,
      table.sponsorUserId,
      table.status,
    ),
    check(
      'agent_status',
      sql`${table.status} IN ('active', 'paused', 'retired')`,
    ),
  ],
);

export const agentTokens = sqliteTable(
  'agent_tokens',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id').notNull(),
    userId: text('user_id').notNull(),
    name: text('name').notNull(),
    tokenHash: text('token_hash').notNull(),
    tokenPrefix: text('token_prefix').notNull(),
    scopes: text('scopes').notNull().default('task:read,task:write'),
    expiresAt: integer('expires_at'),
    lastUsedAt: integer('last_used_at'),
    revokedAt: integer('revoked_at'),
    createdAt: integer('created_at').notNull(),
    // The agent this token authenticates as. Legacy tokens are their own agent.
    agentId: text('agent_id'),
  },
  (table) => [
    uniqueIndex('idx_agent_tokens_hash').on(table.tokenHash),
    index('idx_agent_tokens_agent').on(table.agentId, table.revokedAt),
    index('idx_agent_tokens_project_created').on(
      table.projectId,
      table.createdAt,
    ),
    index('idx_agent_tokens_user').on(table.userId, table.revokedAt),
  ],
);

export const taskAgentClaims = sqliteTable(
  'task_agent_claims',
  {
    taskId: text('task_id').primaryKey(),
    projectId: text('project_id').notNull(),
    tokenId: text('token_id').notNull(),
    agentName: text('agent_name').notNull(),
    leaseExpiresAt: integer('lease_expires_at').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [
    index('idx_task_agent_claims_project').on(
      table.projectId,
      table.leaseExpiresAt,
    ),
    index('idx_task_agent_claims_token').on(
      table.tokenId,
      table.leaseExpiresAt,
    ),
  ],
);

export const taskAgentUpdates = sqliteTable(
  'task_agent_updates',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id').notNull(),
    taskId: text('task_id').notNull(),
    tokenId: text('token_id').notNull(),
    kind: text('kind').notNull(),
    message: text('message').notNull(),
    metadata: text('metadata'),
    createdAt: integer('created_at').notNull(),
  },
  (table) => [
    index('idx_task_agent_updates_task').on(table.taskId, table.createdAt),
    index('idx_task_agent_updates_project').on(
      table.projectId,
      table.createdAt,
    ),
  ],
);

export const taskEvents = sqliteTable(
  'task_events',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id').notNull(),
    taskId: text('task_id').notNull(),
    source: text('source').notNull(),
    kind: text('kind').notNull(),
    actorId: text('actor_id'),
    actorName: text('actor_name').notNull(),
    actorLogin: text('actor_login'),
    actorAvatarUrl: text('actor_avatar_url'),
    summary: text('summary').notNull(),
    body: text('body'),
    metadata: text('metadata'),
    dedupeKey: text('dedupe_key'),
    eventVersion: integer('event_version').notNull().default(1),
    correlationId: text('correlation_id'),
    legacyAgentUpdateId: text('legacy_agent_update_id'),
    createdAt: integer('created_at').notNull(),
  },
  (table) => [
    uniqueIndex('idx_task_events_agent_update').on(table.legacyAgentUpdateId),
    index('idx_task_events_task_created').on(table.taskId, table.createdAt),
    index('idx_task_events_project_created').on(
      table.projectId,
      table.createdAt,
    ),
    uniqueIndex('idx_task_events_project_dedupe').on(
      table.projectId,
      table.dedupeKey,
    ),
  ],
);

export const taskEventOutbox = sqliteTable(
  'task_event_outbox',
  {
    eventId: text('event_id')
      .primaryKey()
      .notNull()
      .references(() => taskEvents.id, { onDelete: 'cascade' }),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    payload: text('payload').notNull(),
    reviewGuard: integer('review_guard').notNull().default(0),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: integer('next_attempt_at').notNull(),
  },
  (table) => [
    index('idx_task_event_outbox_due').on(table.nextAttemptAt),
    check(
      'task_event_outbox_review_guard',
      sql`${table.reviewGuard} IN (0, 1)`,
    ),
  ],
);

export const taskEventReconciliation = sqliteTable(
  'task_event_reconciliation',
  {
    source: text('source').primaryKey().notNull(),
    cursor: integer('cursor').notNull().default(0),
  },
);

export const taskEventReconciliationLog = sqliteTable(
  'task_event_reconciliation_log',
  {
    sourceId: text('source_id').primaryKey().notNull(),
    disposition: text('disposition').notNull(),
  },
  (table) => [
    check(
      'task_event_reconciliation_disposition',
      sql`${table.disposition} IN ('existing', 'backfilled', 'coalesced', 'orphaned')`,
    ),
  ],
);

export const taskMentions = sqliteTable(
  'task_mentions',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id').notNull(),
    taskId: text('task_id').notNull(),
    eventId: text('event_id').notNull(),
    targetUserId: text('target_user_id').notNull(),
    targetTokenId: text('target_token_id'),
    targetKind: text('target_kind').notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: integer('created_at').notNull(),
    resolvedAt: integer('resolved_at'),
  },
  (table) => [
    index('idx_task_mentions_target').on(
      table.projectId,
      table.targetUserId,
      table.resolvedAt,
    ),
    index('idx_task_mentions_task').on(table.taskId, table.resolvedAt),
  ],
);

/** Card `taskId` waits for `blockerTaskId`; resolved once that card is done. */
export const taskDependencies = sqliteTable(
  'task_dependencies',
  {
    projectId: text('project_id').notNull(),
    taskId: text('task_id').notNull(),
    blockerTaskId: text('blocker_task_id').notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: integer('created_at').notNull(),
    resolvedAt: integer('resolved_at'),
  },
  (table) => [
    primaryKey({ columns: [table.taskId, table.blockerTaskId] }),
    index('idx_task_dependencies_blocker').on(table.blockerTaskId),
  ],
);

export const taskRelations = sqliteTable(
  'task_relations',
  {
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    targetId: text('target_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    kind: text('kind', { enum: ['fixes', 'related'] }).notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.taskId, t.targetId] }),
    index('idx_task_relations_target').on(t.targetId),
    uniqueIndex('idx_task_relations_pair').on(
      sql`min(${t.taskId},${t.targetId})`,
      sql`max(${t.taskId},${t.targetId})`,
    ),
    check('distinct_cards', sql`${t.taskId} <> ${t.targetId}`),
  ],
);
export const taskReadCursors = sqliteTable(
  'task_read_cursors',
  {
    taskId: text('task_id').notNull(),
    readerId: text('reader_id').notNull(),
    projectId: text('project_id').notNull(),
    readAt: integer('read_at').notNull(),
    // Id of the last delivered event, so (read_at, read_event_id) is a
    // stable cursor even when events share a timestamp.
    readEventId: text('read_event_id'),
  },
  (table) => [primaryKey({ columns: [table.taskId, table.readerId] })],
);

// Webhook URLs embed bot keys: they are stored here, never returned in full
// by any API and never logged.
export const notificationChannels = sqliteTable(
  'notification_channels',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id').notNull(),
    userId: text('user_id'),
    kind: text('kind').notNull(),
    webhookUrl: text('webhook_url').notNull(),
    secret: text('secret'),
    enabled: integer('enabled').notNull().default(1),
    createdBy: text('created_by').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [
    index('idx_notification_channels_project').on(
      table.projectId,
      table.userId,
    ),
  ],
);

export const notificationDeliveries = sqliteTable(
  'notification_deliveries',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id').notNull(),
    channelId: text('channel_id').notNull(),
    taskId: text('task_id'),
    eventKind: text('event_kind').notNull(),
    status: text('status').notNull(),
    error: text('error'),
    // Who the delivery was for: `user:<id>` or `channel:<id>` for a project
    // bot. Used to coalesce and cap notifications per recipient.
    recipientKey: text('recipient_key'),
    // Member who caused the notification; mention caps are per sender.
    senderKey: text('sender_key'),
    createdAt: integer('created_at').notNull(),
  },
  (table) => [
    index('idx_notification_deliveries_recipient').on(
      table.recipientKey,
      table.createdAt,
    ),
    index('idx_notification_deliveries_project').on(
      table.projectId,
      table.createdAt,
    ),
  ],
);

export const agentIdempotencyKeys = sqliteTable(
  'agent_idempotency_keys',
  {
    tokenId: text('token_id').notNull(),
    key: text('key').notNull(),
    operation: text('operation').notNull(),
    responseJson: text('response_json').notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (table) => [
    uniqueIndex('idx_agent_idempotency_token_key').on(table.tokenId, table.key),
    index('idx_agent_idempotency_created').on(table.createdAt),
  ],
);

export const createTasksTableSql = `
  CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY NOT NULL,
    project_id TEXT NOT NULL DEFAULT 'legacy',
    task_number INTEGER,
    title TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    tag TEXT NOT NULL DEFAULT '产品',
    owner_id TEXT NOT NULL,
    owner_login TEXT NOT NULL,
    owner_name TEXT NOT NULL,
    owner_avatar_url TEXT,
    due TEXT,
    status TEXT NOT NULL DEFAULT 'ideas',
    position INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    archived_at INTEGER,
    archive_reason TEXT CHECK (archive_reason IN ('accepted', 'cancelled', 'duplicate', 'unknown')),
    created_by TEXT NOT NULL,
    parent_task_id TEXT
  )
`;

export const createStatusPositionIndexSql = `
  CREATE INDEX IF NOT EXISTS idx_tasks_project_status_position
  ON tasks(project_id, status, position)
`;

export const createOwnerIndexSql = `
  CREATE INDEX IF NOT EXISTS idx_tasks_owner_id
  ON tasks(owner_id)
`;

export const createArchivedTasksIndexSql = `
  CREATE INDEX IF NOT EXISTS idx_tasks_project_archived
  ON tasks(project_id, archived_at)
`;

export const createParentTasksIndexSql = `
  CREATE INDEX IF NOT EXISTS idx_tasks_project_parent
  ON tasks(project_id, parent_task_id)
`;

export const createTaskNumberIndexSql = `
  CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_project_number
  ON tasks(project_id, task_number)
`;

export const createTaskAttachmentsTableSql = `
  CREATE TABLE IF NOT EXISTS task_attachments (
    id TEXT PRIMARY KEY NOT NULL,
    project_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    object_key TEXT NOT NULL UNIQUE,
    file_name TEXT NOT NULL,
    content_type TEXT NOT NULL,
    size INTEGER NOT NULL,
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )
`;

export const createTaskAttachmentIndexSql = `
  CREATE INDEX IF NOT EXISTS idx_task_attachments_project_task
  ON task_attachments(project_id, task_id, created_at)
`;

export const createUsersTableSql = `
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY NOT NULL,
    login TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    avatar_url TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )
`;

export const createProjectsTableSql = `
  CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    slug TEXT,
    owner_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )
`;

export const createProjectSlugIndexSql = `
  CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_slug
  ON projects(slug)
`;

export const createProjectMembersTableSql = `
  CREATE TABLE IF NOT EXISTS project_members (
    project_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'member',
    created_at INTEGER NOT NULL,
    PRIMARY KEY (project_id, user_id)
  )
`;

export const createProjectInvitationsTableSql = `
  CREATE TABLE IF NOT EXISTS project_invitations (
    id TEXT PRIMARY KEY NOT NULL,
    project_id TEXT NOT NULL,
    identity TEXT NOT NULL,
    invited_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    accepted_at INTEGER,
    UNIQUE (project_id, identity)
  )
`;

export const createProjectMemberIndexSql = `
  CREATE INDEX IF NOT EXISTS idx_project_members_user
  ON project_members(user_id, project_id)
`;

export const createProjectInvitationIndexSql = `
  CREATE INDEX IF NOT EXISTS idx_project_invitations_identity
  ON project_invitations(identity, accepted_at)
`;

export const createGitHubInstallationsTableSql = `
  CREATE TABLE IF NOT EXISTS github_installations (
    id TEXT PRIMARY KEY NOT NULL,
    account_id TEXT NOT NULL,
    account_login TEXT NOT NULL,
    account_type TEXT NOT NULL,
    repository_selection TEXT NOT NULL,
    html_url TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )
`;

export const createGitHubProjectInstallationsTableSql = `
  CREATE TABLE IF NOT EXISTS github_project_installations (
    project_id TEXT PRIMARY KEY NOT NULL,
    installation_id TEXT NOT NULL,
    connected_by TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )
`;

export const createGitHubRepositoriesTableSql = `
  CREATE TABLE IF NOT EXISTS github_repositories (
    id TEXT PRIMARY KEY NOT NULL,
    installation_id TEXT NOT NULL,
    name TEXT NOT NULL,
    full_name TEXT NOT NULL UNIQUE,
    html_url TEXT NOT NULL,
    default_branch TEXT NOT NULL,
    private INTEGER NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL
  )
`;

export const createGitHubProjectRepositoriesTableSql = `
  CREATE TABLE IF NOT EXISTS github_project_repositories (
    project_id TEXT NOT NULL,
    repository_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (project_id, repository_id)
  )
`;

export const createGitHubTaskLinksTableSql = `
  CREATE TABLE IF NOT EXISTS github_task_links (
    task_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    repository_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    item_number INTEGER NOT NULL,
    branch TEXT,
    url TEXT NOT NULL,
    title TEXT NOT NULL,
    state TEXT NOT NULL,
    ci_status TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (task_id, repository_id, kind, item_number)
  )
`;

export const createGitHubEventsTableSql = `
  CREATE TABLE IF NOT EXISTS github_events (
    id TEXT PRIMARY KEY NOT NULL,
    project_id TEXT NOT NULL,
    repository_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    action TEXT NOT NULL,
    item_number INTEGER,
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    url TEXT,
    actor_login TEXT NOT NULL,
    actor_avatar_url TEXT,
    created_at INTEGER NOT NULL
  )
`;

export const createGitHubAutomationSettingsTableSql = `
  CREATE TABLE IF NOT EXISTS github_automation_settings (
    project_id TEXT PRIMARY KEY NOT NULL,
    issue_task_creation INTEGER NOT NULL DEFAULT 1,
    auto_link_pull_requests INTEGER NOT NULL DEFAULT 1,
    pull_request_open_status TEXT DEFAULT 'building',
    completion_status TEXT DEFAULT 'submit',
    show_ci_failures INTEGER NOT NULL DEFAULT 1,
    updated_by TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )
`;

export const createGitHubIssueImportsTableSql = `
  CREATE TABLE IF NOT EXISTS github_issue_imports (
    id TEXT PRIMARY KEY NOT NULL,
    project_id TEXT NOT NULL,
    repository_id TEXT NOT NULL,
    item_number INTEGER NOT NULL,
    task_id TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (project_id, repository_id, item_number),
    UNIQUE (task_id)
  )
`;

export const createGitHubDeliveriesTableSql = `
  CREATE TABLE IF NOT EXISTS github_deliveries (
    id TEXT PRIMARY KEY NOT NULL,
    event TEXT NOT NULL,
    received_at INTEGER NOT NULL,
    processed_at INTEGER,
    payload TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    attempt_count INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    next_retry_at INTEGER,
    lease_expires_at INTEGER,
    updated_at INTEGER,
    installation_id TEXT,
    repository_id TEXT
  )
`;

export const createGitHubSyncRunsTableSql = `
  CREATE TABLE IF NOT EXISTS github_sync_runs (
    id TEXT PRIMARY KEY NOT NULL,
    project_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    status TEXT NOT NULL,
    item_count INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    started_at INTEGER NOT NULL,
    finished_at INTEGER
  )
`;

export const createGitHubRedeliveryAttemptsTableSql = `
  CREATE TABLE IF NOT EXISTS github_redelivery_attempts (
    delivery_id TEXT PRIMARY KEY NOT NULL,
    guid TEXT NOT NULL UNIQUE,
    attempted_at INTEGER NOT NULL
  )
`;

export const createGitHubConnectionStatesTableSql = `
  CREATE TABLE IF NOT EXISTS github_connection_states (
    state TEXT PRIMARY KEY NOT NULL,
    project_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  )
`;

export const createGitHubIndexesSql = [
  'CREATE INDEX IF NOT EXISTS idx_github_installations_account ON github_installations(account_id)',
  'CREATE INDEX IF NOT EXISTS idx_github_project_installations_installation ON github_project_installations(installation_id)',
  'CREATE INDEX IF NOT EXISTS idx_github_repositories_installation ON github_repositories(installation_id)',
  'CREATE UNIQUE INDEX IF NOT EXISTS idx_github_repositories_full_name ON github_repositories(full_name)',
  'CREATE INDEX IF NOT EXISTS idx_github_project_repositories_repository ON github_project_repositories(repository_id, project_id)',
  'CREATE INDEX IF NOT EXISTS idx_github_task_links_project ON github_task_links(project_id, updated_at)',
  'CREATE INDEX IF NOT EXISTS idx_github_task_links_item ON github_task_links(repository_id, kind, item_number)',
  'CREATE INDEX IF NOT EXISTS idx_github_events_project_created ON github_events(project_id, created_at)',
  'CREATE INDEX IF NOT EXISTS idx_github_automation_updated ON github_automation_settings(updated_at)',
  'CREATE INDEX IF NOT EXISTS idx_github_deliveries_received ON github_deliveries(received_at)',
  'CREATE INDEX IF NOT EXISTS idx_github_deliveries_retry ON github_deliveries(status, next_retry_at)',
  'CREATE INDEX IF NOT EXISTS idx_github_sync_runs_project_started ON github_sync_runs(project_id, started_at)',
  'CREATE INDEX IF NOT EXISTS idx_github_connection_states_expires ON github_connection_states(expires_at)',
] as const;

// Compact statistical history intentionally survives task deletion; it contains
// no task title, description, comments or credentials.
export const metricCoverage = sqliteTable('metric_coverage', {
  id: integer('id').primaryKey(),
  startedAt: integer('started_at').notNull(),
});
export const deliveryMetricCoverage = sqliteTable('delivery_metric_coverage', {
  metric: text('metric').primaryKey().notNull(),
  startedAt: integer('started_at').notNull(),
});
export const taskMetricEvents = sqliteTable(
  'task_metric_events',
  {
    sequence: integer('sequence').primaryKey({ autoIncrement: true }),
    projectId: text('project_id').notNull(),
    taskId: text('task_id').notNull(),
    occurredAt: integer('occurred_at').notNull(),
    kind: text('kind').notNull(),
    state: text('state').notNull(),
  },
  (table) => [
    index('idx_task_metrics_project_time').on(
      table.projectId,
      table.occurredAt,
      table.sequence,
    ),
    index('idx_task_metric_asof').on(
      table.projectId,
      table.taskId,
      table.occurredAt,
      table.sequence,
    ),
    index('idx_task_metric_cycle_state')
      .on(table.projectId, table.taskId, table.occurredAt, table.sequence)
      .where(
        sql`json_extract(${table.state},'$.status') IN ('building','shipped')`,
      ),
    index('idx_task_metric_nonbuilding')
      .on(table.projectId, table.taskId, table.occurredAt, table.sequence)
      .where(sql`json_extract(${table.state},'$.status') <> 'building'`),
    index('idx_task_metrics_task_sequence').on(
      table.projectId,
      table.taskId,
      table.sequence,
    ),
  ],
);
export const memberMetricEvents = sqliteTable(
  'member_metric_events',
  {
    sequence: integer('sequence').primaryKey({ autoIncrement: true }),
    projectId: text('project_id').notNull(),
    userId: text('user_id').notNull(),
    name: text('name').notNull(),
    occurredAt: integer('occurred_at').notNull(),
    active: integer('active').notNull(),
  },
  (table) => [
    index('idx_member_metric_asof').on(
      table.projectId,
      table.userId,
      table.occurredAt,
      table.sequence,
    ),
    index('idx_member_metrics_project_time').on(
      table.projectId,
      table.occurredAt,
      table.sequence,
    ),
  ],
);

export const interactionCollection = sqliteTable('interaction_collection', {
  id: integer('id').primaryKey(),
  startedAt: integer('started_at').notNull(),
});
export const interactionSessions = sqliteTable(
  'interaction_sessions',
  {
    id: text('id').primaryKey().notNull(),
    projectId: text('project_id').notNull(),
    userId: text('user_id').notNull(),
    userName: text('user_name').notNull(),
    tokenId: text('token_id').notNull(),
    agentName: text('agent_name').notNull(),
    client: text('client').notNull(),
    context: text('context'),
    taskId: text('task_id'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    endedAt: integer('ended_at'),
    revision: integer('revision').notNull(),
    lastEventId: text('last_event_id').notNull(),
    stateJson: text('state_json').notNull(),
    fingerprint: text('fingerprint').notNull(),
  },
  (table) => [
    index('idx_interaction_sessions_project').on(
      table.projectId,
      table.createdAt,
      table.id,
    ),
    index('idx_interaction_sessions_active_task')
      .on(table.projectId, table.taskId, desc(table.updatedAt), table.id)
      .where(sql`${table.endedAt} IS NULL AND ${table.taskId} IS NOT NULL`),
  ],
);
export const interactionEvents = sqliteTable(
  'interaction_events',
  {
    sessionId: text('session_id').notNull(),
    id: text('id').notNull(),
    sequence: integer('sequence').notNull(),
    createdAt: integer('created_at').notNull(),
    kind: text('kind').notNull(),
    actorId: text('actor_id').notNull(),
    provenance: text('provenance').notNull(),
    inputJson: text('input_json').notNull(),
    fingerprint: text('fingerprint').notNull(),
  },
  (table) => [
    uniqueIndex('idx_interaction_event_id').on(table.sessionId, table.id),
    uniqueIndex('idx_interaction_event_sequence').on(
      table.sessionId,
      table.sequence,
    ),
  ],
);

// Hosted WeChat (iLink) bindings. *_enc columns are AES-GCM sealed with the
// WEIXIN_CREDENTIAL_KEY Worker secret and bound to the member id.
export const weixinAccounts = sqliteTable(
  'weixin_accounts',
  {
    userId: text('user_id').primaryKey(),
    ilinkBotId: text('ilink_bot_id').notNull(),
    ilinkUserEnc: text('ilink_user_enc').notNull(),
    botTokenEnc: text('bot_token_enc').notNull(),
    contextTokenEnc: text('context_token_enc'),
    baseUrl: text('base_url').notNull(),
    updatesBuf: text('updates_buf'),
    status: text('status').notNull(),
    lastError: text('last_error'),
    activatedAt: integer('activated_at'),
    lastSyncedAt: integer('last_synced_at'),
    lastInboundAt: integer('last_inbound_at'),
    remindedInboundAt: integer('reminded_inbound_at'),
    missedNoticeAt: integer('missed_notice_at'),
    pollAfter: integer('poll_after').notNull().default(0),
    pollLease: text('poll_lease'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [
    index('idx_weixin_poll')
      .on(table.pollAfter, table.userId)
      .where(sql`${table.status} <> 'expired'`),
  ],
);
export const weixinBotReplies = sqliteTable(
  'weixin_bot_replies',
  {
    userId: text('user_id')
      .notNull()
      .references(() => weixinAccounts.userId, { onDelete: 'cascade' }),
    messageKey: text('message_key').notNull(),
    command: text('command').notNull(),
    createdAt: integer('created_at').notNull(),
    claimedAt: integer('claimed_at'),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.messageKey] }),
    index('idx_weixin_reply_expiry').on(table.createdAt),
  ],
);
export const weixinReportPreferences = sqliteTable(
  'weixin_report_preferences',
  {
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    daily: integer('daily', { mode: 'boolean' }).notNull(),
    weekly: integer('weekly', { mode: 'boolean' }).notNull(),
    retryAt: integer('retry_at').notNull().default(0),
    lastDay: text('last_day'),
    lastStatus: text('last_status', { enum: ['sending', 'sent', 'failed'] }),
  },
  (table) => [
    primaryKey({ columns: [table.projectId, table.userId] }),
    check('weixin_report_daily', sql`${table.daily} IN (0, 1)`),
    check('weixin_report_weekly', sql`${table.weekly} IN (0, 1)`),
    check(
      'weixin_report_status',
      sql`${table.lastStatus} IN ('sending', 'sent', 'failed')`,
    ),
  ],
);

export const weixinLogins = sqliteTable(
  'weixin_logins',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull(),
    qrcode: text('qrcode').notNull(),
    baseUrl: text('base_url').notNull(),
    expiresAt: integer('expires_at').notNull(),
  },
  (table) => [
    index('idx_weixin_logins_user').on(table.userId, table.expiresAt),
  ],
);

// Mini-program login identities are separate from iLink notification bindings.
export const miniIdentities = sqliteTable(
  'mini_identities',
  {
    id: text('id').primaryKey().notNull(),
    appId: text('app_id').notNull(),
    subjectHash: text('subject_hash').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: integer('created_at').notNull(),
  },
  (table) => [
    uniqueIndex('idx_mini_identity_subject').on(table.appId, table.subjectHash),
    uniqueIndex('idx_mini_identity_user').on(table.appId, table.userId),
  ],
);
export const miniPairs = sqliteTable(
  'mini_pairs',
  {
    codeHash: text('code_hash').primaryKey().notNull(),
    appId: text('app_id').notNull(),
    subjectHash: text('subject_hash').notNull(),
    expiresAt: integer('expires_at').notNull(),
  },
  (table) => [
    uniqueIndex('idx_mini_pair_subject').on(table.appId, table.subjectHash),
    index('idx_mini_pairs_expiry').on(table.expiresAt),
  ],
);
export const miniSessions = sqliteTable(
  'mini_sessions',
  {
    tokenHash: text('token_hash').primaryKey().notNull(),
    identityId: text('identity_id')
      .notNull()
      .references(() => miniIdentities.id, { onDelete: 'cascade' }),
    createdAt: integer('created_at').notNull(),
    expiresAt: integer('expires_at').notNull(),
  },
  (table) => [
    index('idx_mini_sessions_identity').on(table.identityId, table.createdAt),
    index('idx_mini_sessions_expiry').on(table.expiresAt),
  ],
);
export const miniLimits = sqliteTable(
  'mini_limits',
  {
    bucket: text('bucket').primaryKey().notNull(),
    attempts: integer('attempts').notNull(),
    expiresAt: integer('expires_at').notNull(),
  },
  (table) => [index('idx_mini_limits_expiry').on(table.expiresAt)],
);

// Meow owns delivery channels; Kanby stores only each member's encrypted sender key.
export const meowAccounts = sqliteTable('meow_accounts', {
  userId: text('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  connectionId: text('connection_id').notNull(),
  pendingId: text('pending_id'),
  keyEnc: text('key_enc'),
  keyHint: text('key_hint').notNull().default(''),
  serverUrl: text('server_url').notNull(),
  lastError: text('last_error'),
  updatedAt: integer('updated_at').notNull(),
});

export const taskStageReviews = sqliteTable(
  'task_stage_reviews',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    submitterKind: text('submitter_kind').notNull(),
    submitterId: text('submitter_id').notNull(),
    submitterUserId: text('submitter_user_id').notNull(),
    reviewerId: text('reviewer_id').notNull(),
    plan: text('plan').notNull(),
    initialPlan: text('initial_plan').notNull(),
    snapshot: text('snapshot').notNull(),
    status: text('status').notNull(),
    revision: integer('revision').notNull().default(1),
    submittedAt: integer('submitted_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    note: text('note'),
  },
  (table) => [
    index('idx_stage_review_inbox').on(
      table.projectId,
      table.reviewerId,
      table.status,
      table.submittedAt,
    ),
    index('idx_stage_review_task').on(table.taskId),
    check('stage_kind', sql`${table.submitterKind} IN ('human','agent')`),
    check(
      'stage_status',
      sql`${table.status} IN ('pending','accepted','returned')`,
    ),
    check('stage_plan', sql`json_valid(${table.plan})`),
  ],
);

// A question an agent asks a person on a card; answering returns the turn.
export const taskDecisions = sqliteTable(
  'task_decisions',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    askerAgentId: text('asker_agent_id').notNull(),
    targetUserId: text('target_user_id').notNull(),
    question: text('question').notNull(),
    options: text('options').notNull().default('[]'),
    status: text('status').notNull().default('open'),
    answer: text('answer'),
    answeredBy: text('answered_by'),
    createdAt: integer('created_at').notNull(),
    answeredAt: integer('answered_at'),
  },
  (table) => [
    index('idx_task_decisions_target').on(
      table.projectId,
      table.targetUserId,
      table.status,
    ),
    index('idx_task_decisions_task').on(table.taskId, table.status),
    check(
      'decision_status',
      sql`${table.status} IN ('open', 'answered', 'cancelled')`,
    ),
    check('decision_options', sql`json_valid(${table.options})`),
  ],
);
