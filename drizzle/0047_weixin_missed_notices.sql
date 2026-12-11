-- Notifications WeChat could not deliver are summarised once the member
-- messages the bot again. Start from each member's latest message so only
-- failures after it are summarised.
ALTER TABLE weixin_accounts ADD COLUMN missed_notice_at INTEGER;
--> statement-breakpoint
UPDATE weixin_accounts SET missed_notice_at = last_inbound_at;
