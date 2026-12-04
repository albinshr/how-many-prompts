CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, name_lc TEXT, total INTEGER NOT NULL DEFAULT 0, owner_user TEXT, updated_at INTEGER NOT NULL);
CREATE INDEX projects_name_lc ON projects(name_lc);
CREATE TABLE counts (project TEXT NOT NULL, day TEXT NOT NULL, agent TEXT NOT NULL, user TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (project, day, agent, user));
CREATE TABLE seen (turn_id TEXT PRIMARY KEY) WITHOUT ROWID;
CREATE TABLE tokens (hash TEXT PRIMARY KEY, user TEXT NOT NULL, checked_at INTEGER NOT NULL);
CREATE TABLE access (user TEXT NOT NULL, project TEXT NOT NULL, ok INTEGER NOT NULL, checked_at INTEGER NOT NULL, PRIMARY KEY (user, project));
