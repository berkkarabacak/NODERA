CREATE TABLE workspace (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  created_at timestamptz(6) NOT NULL DEFAULT now()
);

CREATE TABLE project (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspace(id) ON DELETE RESTRICT,
  key text NOT NULL CHECK (key ~ '^[A-Z][A-Z0-9]{1,9}$'),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  time_zone text NOT NULL DEFAULT 'UTC',
  next_item_number integer NOT NULL DEFAULT 1 CHECK (next_item_number > 0),
  next_event_sequence bigint NOT NULL DEFAULT 1 CHECK (next_event_sequence > 0),
  archived_at timestamptz(6),
  created_at timestamptz(6) NOT NULL DEFAULT now(),
  updated_at timestamptz(6) NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, key),
  UNIQUE (workspace_id, id)
);

CREATE TABLE principal (
  id uuid PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('human', 'agent')),
  display_name text NOT NULL,
  issuer text NOT NULL,
  subject text NOT NULL,
  revoked_at timestamptz(6),
  created_at timestamptz(6) NOT NULL DEFAULT now(),
  UNIQUE (issuer, subject)
);

CREATE TABLE membership (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspace(id) ON DELETE RESTRICT,
  project_id uuid REFERENCES project(id) ON DELETE CASCADE,
  principal_id uuid NOT NULL REFERENCES principal(id) ON DELETE RESTRICT,
  role text NOT NULL CHECK (role IN ('owner', 'admin', 'member', 'viewer', 'agent')),
  scopes text[] NOT NULL DEFAULT '{}',
  created_at timestamptz(6) NOT NULL DEFAULT now(),
  UNIQUE NULLS NOT DISTINCT (project_id, principal_id),
  FOREIGN KEY (workspace_id, project_id) REFERENCES project(workspace_id, id) ON DELETE CASCADE,
  CHECK ((role = 'owner' AND project_id IS NULL) OR (role <> 'owner' AND project_id IS NOT NULL))
);

CREATE INDEX membership_principal_project_idx ON membership(principal_id, project_id);

CREATE TABLE workflow (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES project(id) ON DELETE RESTRICT,
  name text NOT NULL,
  is_default boolean NOT NULL DEFAULT false,
  UNIQUE (project_id, name)
);
CREATE UNIQUE INDEX one_default_workflow ON workflow(project_id) WHERE is_default;

CREATE TABLE workflow_status (
  id uuid PRIMARY KEY,
  workflow_id uuid NOT NULL REFERENCES workflow(id) ON DELETE RESTRICT,
  name text NOT NULL,
  category text NOT NULL CHECK (category IN ('todo', 'active', 'review', 'done')),
  position integer NOT NULL,
  UNIQUE (workflow_id, name),
  UNIQUE (workflow_id, category)
);

CREATE TABLE transition (
  id uuid PRIMARY KEY,
  workflow_id uuid NOT NULL,
  from_status_id uuid NOT NULL REFERENCES workflow_status(id) ON DELETE CASCADE,
  to_status_id uuid NOT NULL REFERENCES workflow_status(id) ON DELETE CASCADE,
  UNIQUE (from_status_id, to_status_id)
);
CREATE INDEX transition_workflow_idx ON transition(workflow_id);

CREATE TABLE work_item (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES project(id) ON DELETE RESTRICT,
  number integer NOT NULL CHECK (number > 0),
  parent_id uuid,
  sort_order integer NOT NULL,
  title text NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 240),
  description text NOT NULL DEFAULT '',
  workflow_id uuid NOT NULL REFERENCES workflow(id) ON DELETE RESTRICT,
  status_id uuid NOT NULL REFERENCES workflow_status(id) ON DELETE RESTRICT,
  priority text NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by uuid NOT NULL REFERENCES principal(id) ON DELETE RESTRICT,
  updated_by uuid NOT NULL REFERENCES principal(id) ON DELETE RESTRICT,
  created_at timestamptz(6) NOT NULL DEFAULT now(),
  updated_at timestamptz(6) NOT NULL DEFAULT now(),
  archived_at timestamptz(6),
  UNIQUE (project_id, id),
  UNIQUE (project_id, number),
  FOREIGN KEY (project_id, parent_id) REFERENCES work_item(project_id, id) ON DELETE RESTRICT,
  CHECK (parent_id IS NULL OR parent_id <> id)
);
CREATE INDEX work_item_tree_idx ON work_item(project_id, parent_id, sort_order, id);
CREATE INDEX work_item_status_idx ON work_item(project_id, status_id);

CREATE TABLE command_receipt (
  project_id uuid NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  principal_id uuid NOT NULL REFERENCES principal(id) ON DELETE RESTRICT,
  command text NOT NULL,
  key uuid NOT NULL,
  fingerprint text NOT NULL,
  result jsonb NOT NULL,
  correlation_id uuid NOT NULL,
  created_at timestamptz(6) NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, principal_id, command, key)
);
CREATE INDEX command_receipt_created_idx ON command_receipt(created_at);

CREATE TABLE audit_event (
  project_id uuid NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  sequence bigint NOT NULL,
  actor_id uuid NOT NULL REFERENCES principal(id) ON DELETE RESTRICT,
  operation text NOT NULL,
  item_id uuid,
  correlation_id uuid NOT NULL,
  data jsonb NOT NULL,
  created_at timestamptz(6) NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, sequence)
);
CREATE INDEX audit_event_item_idx ON audit_event(project_id, item_id, sequence);
