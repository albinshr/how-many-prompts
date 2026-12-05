ALTER TABLE seen ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0;
UPDATE seen SET created_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000 WHERE created_at = 0;
CREATE INDEX seen_created_at ON seen(created_at);
CREATE INDEX tokens_checked_at ON tokens(checked_at);
CREATE INDEX access_checked_at ON access(checked_at);
