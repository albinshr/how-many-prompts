CREATE INDEX projects_all_time ON projects(total DESC, name_lc ASC)
WHERE name IS NOT NULL AND total > 0;
