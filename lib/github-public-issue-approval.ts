import { database } from '@/lib/db';
import {
  dispatchGitHubIssue,
  githubIssueDraft,
  type GitHubIssueDraft,
} from '@/lib/github-issue-publications';

type DraftTask = {
  task_id: string;
  title: string;
  task_number: number | null;
  slug: string | null;
};

async function issueTask(projectId: string, taskId: string) {
  return database()
    .prepare(`SELECT t.id AS task_id,t.title,t.task_number,p.slug
    FROM tasks t JOIN projects p ON p.id=t.project_id
    WHERE t.project_id=? AND t.id=? AND t.archived_at IS NULL AND t.status<>'shipped'`)
    .bind(projectId, taskId)
    .first<DraftTask>();
}

const routableRepository = `FROM github_project_repositories s
  JOIN github_repositories gr ON gr.id=s.repository_id AND gr.active=1
  JOIN github_project_installations i ON i.project_id=s.project_id AND i.installation_id=gr.installation_id
  JOIN github_agent_issue_routing r ON r.project_id=s.project_id`;

export async function publicIssuePreview(
  projectId: string,
  taskId: string,
  origin: string,
) {
  const [task, repositories] = await Promise.all([
    issueTask(projectId, taskId),
    database()
      .prepare(
        `SELECT gr.id,gr.full_name AS name,gr.private ${routableRepository} WHERE s.project_id=? ORDER BY gr.full_name LIMIT 500`,
      )
      .bind(projectId)
      .all<{ id: string; name: string; private: number }>(),
  ]);
  return (
    task && {
      ...githubIssueDraft(task, origin),
      repositories: repositories.results.map((repo) => ({
        ...repo,
        private: repo.private === 1,
      })),
    }
  );
}

export async function approvePublicIssue(
  input: GitHubIssueDraft & {
    projectId: string;
    taskId: string;
    userId: string;
    repository: string;
    repositoryId: string;
    origin: string;
  },
) {
  const { projectId, taskId, userId, repository, repositoryId, origin } = input;
  const task = await issueTask(projectId, taskId);
  if (!task) return false;
  const draft = githubIssueDraft(task, origin);
  if (draft.title !== input.title || draft.cardUrl !== input.cardUrl)
    return false;
  const now = Date.now();
  const db = database();
  const result = await db
    .prepare(`INSERT INTO github_issue_publications
    (task_id,project_id,repository_id,marker,created_at,next_attempt_at,approved_by,approved_title,approved_card_url,approved_at)
    SELECT t.id,t.project_id,gr.id,?,?,?,m.user_id,?,?,?
    ${routableRepository}
    JOIN project_members m ON m.project_id=s.project_id AND m.user_id=? AND m.role='owner'
    JOIN tasks t ON t.project_id=s.project_id AND t.id=?
    JOIN projects p ON p.id=t.project_id
    WHERE s.project_id=? AND gr.id=? AND gr.full_name=? COLLATE NOCASE
      AND t.archived_at IS NULL AND t.status<>'shipped' AND t.title=? AND t.task_number IS ? AND p.slug IS ?
      AND NOT EXISTS (SELECT 1 FROM github_task_links l WHERE l.task_id=t.id AND l.project_id=t.project_id AND l.kind='issue')
    ON CONFLICT(task_id) DO UPDATE SET repository_id=excluded.repository_id,status='pending',
      next_attempt_at=excluded.next_attempt_at,error=NULL,approved_by=excluded.approved_by,
      approved_title=excluded.approved_title,approved_card_url=excluded.approved_card_url,approved_at=excluded.approved_at
    WHERE github_issue_publications.status IN ('pending','blocked') AND (
      github_issue_publications.repository_id=excluded.repository_id OR
      (github_issue_publications.route_token_id IS NULL AND github_issue_publications.approved_by IS NULL))`)
    .bind(
      crypto.randomUUID(),
      now,
      now,
      draft.title,
      draft.cardUrl,
      now,
      userId,
      taskId,
      projectId,
      repositoryId,
      repository,
      task.title,
      task.task_number,
      task.slug,
    )
    .run();
  if (!result.meta.changes) return false;
  await dispatchGitHubIssue(projectId, taskId);
  return true;
}
