CREATE TABLE comment (
  id uuid NOT NULL,
  project_id uuid NOT NULL,
  item_id uuid NOT NULL,
  parent_id uuid,
  author_id uuid NOT NULL,
  body text NOT NULL,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamptz(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  edited_at timestamptz(6),
  removed_at timestamptz(6),
  removed_by uuid,
  removal_reason text,
  CONSTRAINT comment_pkey PRIMARY KEY (id),
  CONSTRAINT comment_project_id_id_key UNIQUE (project_id, id),
  CONSTRAINT comment_project_id_item_id_fkey
    FOREIGN KEY (project_id, item_id)
    REFERENCES work_item(project_id, id) ON DELETE CASCADE,
  CONSTRAINT comment_project_id_parent_id_fkey
    FOREIGN KEY (project_id, parent_id)
    REFERENCES comment(project_id, id) ON DELETE RESTRICT,
  CONSTRAINT comment_author_id_fkey
    FOREIGN KEY (author_id) REFERENCES principal(id) ON DELETE RESTRICT,
  CONSTRAINT comment_removed_by_fkey
    FOREIGN KEY (removed_by) REFERENCES principal(id) ON DELETE RESTRICT,
  CONSTRAINT comment_version_check CHECK (version > 0),
  CONSTRAINT comment_body_size_check CHECK (octet_length(body) <= 65536),
  CONSTRAINT comment_live_body_check CHECK (
    (removed_at IS NULL AND octet_length(body) > 0)
    OR (removed_at IS NOT NULL AND body = '')
  ),
  CONSTRAINT comment_moderation_check CHECK (
    (removed_at IS NULL AND removed_by IS NULL AND removal_reason IS NULL)
    OR (
      removed_at IS NOT NULL AND removed_by IS NOT NULL
      AND removal_reason IS NOT NULL AND char_length(removal_reason) BETWEEN 1 AND 2000
    )
  )
);

CREATE INDEX comment_project_id_item_id_created_at_id_idx
  ON comment(project_id, item_id, created_at, id);
CREATE INDEX comment_project_id_parent_id_idx ON comment(project_id, parent_id);

CREATE TABLE comment_revision (
  project_id uuid NOT NULL,
  comment_id uuid NOT NULL,
  version integer NOT NULL,
  author_id uuid NOT NULL,
  body text NOT NULL,
  created_at timestamptz(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT comment_revision_pkey PRIMARY KEY (comment_id, version),
  CONSTRAINT comment_revision_project_id_comment_id_fkey
    FOREIGN KEY (project_id, comment_id)
    REFERENCES comment(project_id, id) ON DELETE CASCADE,
  CONSTRAINT comment_revision_author_id_fkey
    FOREIGN KEY (author_id) REFERENCES principal(id) ON DELETE RESTRICT,
  CONSTRAINT comment_revision_version_check CHECK (version > 0),
  CONSTRAINT comment_revision_body_size_check CHECK (octet_length(body) <= 65536)
);

CREATE INDEX comment_revision_project_id_comment_id_version_idx
  ON comment_revision(project_id, comment_id, version);

CREATE TABLE comment_mention (
  project_id uuid NOT NULL,
  comment_id uuid NOT NULL,
  principal_id uuid NOT NULL,
  CONSTRAINT comment_mention_pkey PRIMARY KEY (comment_id, principal_id),
  CONSTRAINT comment_mention_project_id_comment_id_fkey
    FOREIGN KEY (project_id, comment_id)
    REFERENCES comment(project_id, id) ON DELETE CASCADE,
  CONSTRAINT comment_mention_principal_id_fkey
    FOREIGN KEY (principal_id) REFERENCES principal(id) ON DELETE RESTRICT
);

CREATE INDEX comment_mention_project_id_principal_id_idx
  ON comment_mention(project_id, principal_id);
