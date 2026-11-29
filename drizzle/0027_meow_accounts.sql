CREATE TABLE `meow_accounts` (
 `user_id` text PRIMARY KEY NOT NULL REFERENCES `users`(`id`) ON DELETE CASCADE,
 `connection_id` text NOT NULL,
 `pending_id` text,
 `key_enc` text,
 `key_hint` text NOT NULL DEFAULT '',
 `server_url` text NOT NULL,
 `last_error` text,
 `updated_at` integer NOT NULL
);
