CREATE TABLE field_definition (
  id uuid NOT NULL,
  project_id uuid NOT NULL,
  name text NOT NULL,
  kind text NOT NULL,
  position integer NOT NULL DEFAULT 0,
  required_on_transition boolean NOT NULL DEFAULT false,
  created_at timestamptz(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamptz(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT field_definition_pkey PRIMARY KEY (id),
  CONSTRAINT field_definition_project_id_id_key UNIQUE (project_id, id),
  CONSTRAINT field_definition_project_id_name_key UNIQUE (project_id, name),
  CONSTRAINT field_definition_project_id_fkey
    FOREIGN KEY (project_id) REFERENCES project(id) ON DELETE RESTRICT,
  CONSTRAINT field_definition_kind_check CHECK (
    kind IN ('text', 'decimal', 'date', 'boolean', 'member', 'singleSelect')
  ),
  CONSTRAINT field_definition_name_check CHECK (char_length(name) BETWEEN 1 AND 120)
);

CREATE TABLE field_option (
  id uuid NOT NULL,
  project_id uuid NOT NULL,
  field_id uuid NOT NULL,
  label text NOT NULL,
  position integer NOT NULL DEFAULT 0,
  created_at timestamptz(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamptz(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT field_option_pkey PRIMARY KEY (id),
  CONSTRAINT field_option_field_id_id_key UNIQUE (field_id, id),
  CONSTRAINT field_option_project_id_field_id_label_key UNIQUE (project_id, field_id, label),
  CONSTRAINT field_option_project_id_field_id_fkey
    FOREIGN KEY (project_id, field_id)
    REFERENCES field_definition(project_id, id) ON DELETE RESTRICT,
  CONSTRAINT field_option_label_check CHECK (char_length(label) BETWEEN 1 AND 120)
);

CREATE INDEX field_option_project_id_idx ON field_option(project_id);

CREATE TABLE work_item_field_value (
  item_id uuid NOT NULL,
  field_id uuid NOT NULL,
  project_id uuid NOT NULL,
  text_value text,
  number_value numeric,
  date_value date,
  boolean_value boolean,
  member_id uuid,
  option_id uuid,
  CONSTRAINT work_item_field_value_pkey PRIMARY KEY (item_id, field_id),
  CONSTRAINT work_item_field_value_project_id_item_id_fkey
    FOREIGN KEY (project_id, item_id)
    REFERENCES work_item(project_id, id) ON DELETE CASCADE,
  CONSTRAINT work_item_field_value_project_id_field_id_fkey
    FOREIGN KEY (project_id, field_id)
    REFERENCES field_definition(project_id, id) ON DELETE RESTRICT,
  CONSTRAINT work_item_field_value_field_id_option_id_fkey
    FOREIGN KEY (field_id, option_id)
    REFERENCES field_option(field_id, id) ON DELETE RESTRICT,
  CONSTRAINT work_item_field_value_member_id_fkey
    FOREIGN KEY (member_id) REFERENCES principal(id) ON DELETE RESTRICT,
  CONSTRAINT work_item_field_value_one_typed_value_check CHECK (
    num_nonnulls(text_value, number_value, date_value, boolean_value, member_id, option_id) = 1
  ),
  CONSTRAINT work_item_field_value_text_length_check CHECK (
    text_value IS NULL OR char_length(text_value) <= 4000
  )
);

CREATE INDEX work_item_field_value_project_id_field_id_idx
  ON work_item_field_value(project_id, field_id);
CREATE INDEX work_item_field_value_member_id_idx
  ON work_item_field_value(member_id);
CREATE INDEX work_item_field_value_option_id_idx
  ON work_item_field_value(option_id);
