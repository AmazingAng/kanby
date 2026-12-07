ALTER TABLE weixin_accounts ADD COLUMN last_inbound_at INTEGER;
--> statement-breakpoint
ALTER TABLE weixin_accounts ADD COLUMN reminded_inbound_at INTEGER;
--> statement-breakpoint
ALTER TABLE weixin_accounts ADD COLUMN poll_after INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE weixin_accounts ADD COLUMN poll_lease TEXT;
--> statement-breakpoint
CREATE INDEX idx_weixin_poll ON weixin_accounts(poll_after, user_id) WHERE status <> 'expired';
--> statement-breakpoint
CREATE TABLE weixin_bot_replies (
  user_id TEXT NOT NULL REFERENCES weixin_accounts(user_id) ON DELETE CASCADE,
  message_key TEXT NOT NULL,
  command TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  claimed_at INTEGER,
  PRIMARY KEY (user_id, message_key)
);
--> statement-breakpoint
CREATE INDEX idx_weixin_reply_expiry ON weixin_bot_replies(created_at);
