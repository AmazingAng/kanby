import { criterionIncompleteSql } from '@/lib/acceptance-sql';
// Bind the latest requirement change as well as the current flag: removing
// a requirement must never restore an old, unversioned approval. Ordinary
// human checks without such a change keep their historical null evidence slot.
// r is either the stored stage request or a one-row candidate plan. Missing
// selected records remain NULL entries, so unlink/delete invalidates approval.
export const stageSnapshotSql = `json_object(
  'checks', json((SELECT json_group_array(json_array(selected.value, c.body,
    CASE WHEN c.requires_screenshot = 1 THEN 'human:screenshot' ELSE c.verifier END, c.workflow,
    CASE WHEN c.verifier IN ('agent','ci') THEN c.completed END,
    CASE WHEN c.verifier IN ('agent','ci') THEN c.evidence
      WHEN c.verifier='human' THEN (
        SELECT e.id FROM task_events e
        WHERE e.task_id=c.task_id AND e.project_id=c.project_id
          AND e.kind IN ('acceptance.updated','acceptance.completed','acceptance.reopened')
          AND json_extract(e.metadata,'$.criterionId')=c.id
          AND json_type(e.metadata,'$.screenshotRequired') IS NOT NULL
        ORDER BY e.created_at DESC LIMIT 1)
    END))
    FROM (SELECT value FROM json_each(r.plan, '$.acceptanceIds') ORDER BY value) selected
    LEFT JOIN task_acceptance_items c ON c.id = selected.value AND c.task_id = r.task_id AND c.project_id = r.project_id)),
  'prs', json((SELECT json_group_array(json_array(selected.value, l.head_sha))
    FROM (SELECT value FROM json_each(r.plan, '$.pullRequests') ORDER BY value) selected
    LEFT JOIN github_task_links l ON l.url = selected.value AND l.task_id = r.task_id AND l.project_id = r.project_id AND l.kind = 'pull_request'))
)`;
export const stageInputsExistSql = `NOT EXISTS (
  SELECT 1 FROM json_each(r.plan, '$.acceptanceIds') chosen WHERE NOT EXISTS (
    SELECT 1 FROM task_acceptance_items c WHERE c.id = chosen.value AND c.task_id = r.task_id AND c.project_id = r.project_id))
  AND NOT EXISTS (SELECT 1 FROM json_each(r.plan, '$.pullRequests') chosen WHERE NOT EXISTS (
    SELECT 1 FROM github_task_links l WHERE l.url = chosen.value AND l.task_id = r.task_id AND l.project_id = r.project_id AND l.kind = 'pull_request' AND l.head_sha IS NOT NULL AND l.head_sha <> '' AND l.state IN ('open','merged')))`;
export const stageChecksCompleteSql = `NOT EXISTS (SELECT 1 FROM task_acceptance_items c
 WHERE c.task_id = r.task_id AND c.id IN (SELECT value FROM json_each(r.plan, '$.acceptanceIds'))
 AND (${criterionIncompleteSql} OR (c.verifier IN ('agent','ci') AND (c.evidence IS NULL OR c.evidence = ''))))`;
export const stageCompleteSql = `NOT EXISTS (SELECT 1 FROM task_stage_reviews r WHERE r.task_id = tasks.id AND r.project_id = tasks.project_id
 AND json_extract(r.plan, '$.required') = 1 AND (r.status <> 'accepted' OR r.snapshot <> (${stageSnapshotSql}) OR NOT (${stageInputsExistSql}) OR NOT (${stageChecksCompleteSql})))`;
