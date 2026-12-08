CREATE TABLE counts_new (
  project TEXT NOT NULL,
  day TEXT NOT NULL,
  agent TEXT NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (project, day, agent)
);
INSERT INTO counts_new(project,day,agent,n)
SELECT project,day,agent,SUM(n) FROM counts GROUP BY project,day,agent;
DROP TABLE counts;
ALTER TABLE counts_new RENAME TO counts;
CREATE INDEX counts_day ON counts(day);
DROP TABLE IF EXISTS users;
