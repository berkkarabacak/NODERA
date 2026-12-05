ALTER TABLE workflow_status
  DROP CONSTRAINT IF EXISTS workflow_status_workflow_id_category_key;

ALTER TABLE workflow_status
  ADD CONSTRAINT workflow_status_workflow_id_id_key UNIQUE (workflow_id, id);

ALTER TABLE workflow
  ADD COLUMN entry_todo_status_id uuid,
  ADD COLUMN entry_active_status_id uuid,
  ADD COLUMN entry_review_status_id uuid,
  ADD COLUMN entry_done_status_id uuid,
  ADD COLUMN execution_enabled boolean NOT NULL DEFAULT false;

ALTER TABLE transition
  ADD COLUMN action text,
  ADD COLUMN allowed_roles text[] NOT NULL DEFAULT ARRAY['owner', 'admin', 'member', 'agent']::text[],
  ADD CONSTRAINT transition_action_check CHECK (
    action IS NULL OR action IN ('start', 'submit', 'accept', 'requestChanges', 'reopen')
  ),
  ADD CONSTRAINT transition_allowed_roles_check CHECK (
    cardinality(allowed_roles) > 0
    AND allowed_roles <@ ARRAY['owner', 'admin', 'member', 'agent']::text[]
  );

UPDATE workflow workflow_row
SET
  entry_todo_status_id = todo_status.id,
  entry_active_status_id = active_status.id,
  entry_review_status_id = review_status.id,
  entry_done_status_id = done_status.id
FROM
  workflow_status todo_status,
  workflow_status active_status,
  workflow_status review_status,
  workflow_status done_status
WHERE
  todo_status.workflow_id = workflow_row.id AND todo_status.category = 'todo'
  AND active_status.workflow_id = workflow_row.id AND active_status.category = 'active'
  AND review_status.workflow_id = workflow_row.id AND review_status.category = 'review'
  AND done_status.workflow_id = workflow_row.id AND done_status.category = 'done';

UPDATE transition transition_row
SET action = CASE
  WHEN from_status.category = 'todo' AND to_status.category = 'active' THEN 'start'
  WHEN from_status.category = 'active' AND to_status.category = 'review' THEN 'submit'
  WHEN from_status.category = 'review' AND to_status.category = 'active' THEN 'requestChanges'
  WHEN from_status.category = 'review' AND to_status.category = 'done' THEN 'accept'
  WHEN from_status.category = 'done' AND to_status.category = 'todo' THEN 'reopen'
  ELSE NULL
END
FROM workflow_status from_status, workflow_status to_status
WHERE
  transition_row.from_status_id = from_status.id
  AND transition_row.to_status_id = to_status.id;

ALTER TABLE workflow
  ADD CONSTRAINT workflow_entry_todo_fk
    FOREIGN KEY (id, entry_todo_status_id)
    REFERENCES workflow_status(workflow_id, id) ON DELETE RESTRICT,
  ADD CONSTRAINT workflow_entry_active_fk
    FOREIGN KEY (id, entry_active_status_id)
    REFERENCES workflow_status(workflow_id, id) ON DELETE RESTRICT,
  ADD CONSTRAINT workflow_entry_review_fk
    FOREIGN KEY (id, entry_review_status_id)
    REFERENCES workflow_status(workflow_id, id) ON DELETE RESTRICT,
  ADD CONSTRAINT workflow_entry_done_fk
    FOREIGN KEY (id, entry_done_status_id)
    REFERENCES workflow_status(workflow_id, id) ON DELETE RESTRICT;

ALTER TABLE transition
  ADD CONSTRAINT transition_workflow_from_status_fk
    FOREIGN KEY (workflow_id, from_status_id)
    REFERENCES workflow_status(workflow_id, id) ON DELETE CASCADE,
  ADD CONSTRAINT transition_workflow_to_status_fk
    FOREIGN KEY (workflow_id, to_status_id)
    REFERENCES workflow_status(workflow_id, id) ON DELETE CASCADE;

CREATE UNIQUE INDEX transition_one_system_action_per_source
  ON transition(workflow_id, from_status_id, action)
  WHERE action IS NOT NULL;
