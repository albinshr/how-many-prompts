CREATE TABLE projects_new (
  id TEXT PRIMARY KEY,
  name TEXT,
  name_lc TEXT,
  total INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
INSERT INTO projects_new(id,name,name_lc,total,updated_at)
SELECT id,name,name_lc,total,updated_at FROM projects;
DROP TABLE projects;
ALTER TABLE projects_new RENAME TO projects;
CREATE INDEX projects_name_lc ON projects(name_lc);
