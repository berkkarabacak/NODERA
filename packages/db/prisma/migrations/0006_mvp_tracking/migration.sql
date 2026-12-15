ALTER TABLE work_item
  ADD COLUMN start_date date,
  ADD COLUMN due_date date,
  ADD COLUMN assignee_id uuid REFERENCES principal(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD COLUMN claimed_by_id uuid REFERENCES principal(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD COLUMN claim_expires_at timestamptz(6),
  ADD COLUMN result_body text,
  ADD COLUMN result_by_id uuid REFERENCES principal(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD COLUMN result_at timestamptz(6),
  ADD CONSTRAINT item_dates_ordered CHECK (start_date <= due_date),
  ADD CONSTRAINT item_claim_complete CHECK ((claimed_by_id IS NULL) = (claim_expires_at IS NULL)),
  ADD CONSTRAINT item_result_complete CHECK (num_nonnulls(result_by_id, result_body, result_at) IN (0, 3));

CREATE INDEX work_item_project_id_assignee_id_idx ON work_item(project_id, assignee_id);
CREATE INDEX work_item_project_id_claimed_by_id_idx ON work_item(project_id, claimed_by_id);

CREATE TABLE dependency (
  project_id uuid NOT NULL,
  predecessor_id uuid NOT NULL,
  successor_id uuid NOT NULL,
  PRIMARY KEY (project_id, predecessor_id, successor_id),
  CHECK (predecessor_id <> successor_id),
  FOREIGN KEY (project_id, predecessor_id) REFERENCES work_item(project_id, id) ON DELETE CASCADE ON UPDATE CASCADE,
  FOREIGN KEY (project_id, successor_id) REFERENCES work_item(project_id, id) ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX dependency_project_id_successor_id_idx ON dependency(project_id, successor_id);
