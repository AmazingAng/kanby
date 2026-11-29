ALTER TABLE github_automation_settings RENAME COLUMN completion_status TO legacy_completion_status;
--> statement-breakpoint
ALTER TABLE github_automation_settings ADD COLUMN completion_status TEXT DEFAULT 'submit';
--> statement-breakpoint
UPDATE github_automation_settings
SET completion_status = CASE legacy_completion_status WHEN 'shipped' THEN 'submit' ELSE legacy_completion_status END,
    pull_request_open_status = CASE pull_request_open_status WHEN 'shipped' THEN 'building' ELSE pull_request_open_status END;
--> statement-breakpoint
ALTER TABLE github_automation_settings DROP COLUMN legacy_completion_status;
--> statement-breakpoint
ALTER TABLE github_task_links ADD COLUMN issue_updated_at INTEGER;
