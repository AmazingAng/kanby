// c is a checklist item and a an attachment of the same card. Match the
// UUID token boundaries used by attachmentReferences, including mixed case.
export const referencesAttachmentSql = `(' ' || lower(c.evidence) || ' ') GLOB
 ('*[^a-z0-9_]attachment:' || a.id || '[^a-z0-9_]*')`;

// Also reject a legacy checked item whose only required image was removed.
export const criterionIncompleteSql = `(c.completed = 0 OR
 (c.requires_screenshot = 1 AND NOT EXISTS (
   SELECT 1 FROM task_attachments a
   WHERE a.project_id=c.project_id AND a.task_id=c.task_id
     AND a.content_type LIKE 'image/%' AND ${referencesAttachmentSql}
 )))`;
