CREATE TABLE project_agent_totals (
  project TEXT NOT NULL,
  agent TEXT NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (project, agent)
);

INSERT INTO project_agent_totals(project, agent, n)
SELECT project, agent, SUM(n) FROM counts GROUP BY project, agent;

CREATE TRIGGER counts_rollup_insert AFTER INSERT ON counts
BEGIN
  INSERT INTO project_agent_totals(project, agent, n) VALUES (NEW.project, NEW.agent, NEW.n)
  ON CONFLICT(project, agent) DO UPDATE SET n = n + excluded.n;
END;

CREATE TRIGGER counts_rollup_update AFTER UPDATE ON counts
BEGIN
  UPDATE project_agent_totals SET n = n - OLD.n
  WHERE project = OLD.project AND agent = OLD.agent
    AND (OLD.project != NEW.project OR OLD.agent != NEW.agent);
  INSERT INTO project_agent_totals(project, agent, n)
  VALUES (NEW.project, NEW.agent, NEW.n - CASE WHEN OLD.project = NEW.project AND OLD.agent = NEW.agent THEN OLD.n ELSE 0 END)
  ON CONFLICT(project, agent) DO UPDATE SET n = n + excluded.n;
END;

CREATE TRIGGER counts_rollup_delete AFTER DELETE ON counts
BEGIN
  UPDATE project_agent_totals SET n = n - OLD.n WHERE project = OLD.project AND agent = OLD.agent;
END;
