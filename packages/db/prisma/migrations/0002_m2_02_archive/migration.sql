CREATE TABLE archive_batch (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES project(id) ON DELETE RESTRICT,
  root_item_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('subtree', 'promotion')),
  reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 2000),
  actor_id uuid NOT NULL REFERENCES principal(id) ON DELETE RESTRICT,
  correlation_id uuid NOT NULL,
  created_at timestamptz(6) NOT NULL DEFAULT now(),
  restored_at timestamptz(6),
  restored_by uuid REFERENCES principal(id) ON DELETE RESTRICT,
  restore_correlation_id uuid,
  FOREIGN KEY (project_id, root_item_id) REFERENCES work_item(project_id, id) ON DELETE RESTRICT,
  CHECK (
    (restored_at IS NULL AND restored_by IS NULL AND restore_correlation_id IS NULL)
    OR
    (restored_at IS NOT NULL AND restored_by IS NOT NULL AND restore_correlation_id IS NOT NULL)
  )
);
CREATE INDEX archive_batch_project_root_idx ON archive_batch(project_id, root_item_id);

CREATE TABLE archive_batch_item (
  batch_id uuid NOT NULL REFERENCES archive_batch(id) ON DELETE CASCADE,
  project_id uuid NOT NULL,
  item_id uuid NOT NULL,
  was_archived boolean NOT NULL,
  original_parent_id uuid,
  original_sort_order integer NOT NULL,
  PRIMARY KEY (batch_id, item_id),
  FOREIGN KEY (project_id, item_id) REFERENCES work_item(project_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (project_id, original_parent_id) REFERENCES work_item(project_id, id) ON DELETE RESTRICT
);
CREATE INDEX archive_batch_item_project_item_idx ON archive_batch_item(project_id, item_id);
