-- Marks a note copy that carries a file that the layout added, such as message.txt.
-- An edit posts such a copy again.
ALTER TABLE note_mirror_posts ADD COLUMN IF NOT EXISTS layout_files boolean NOT NULL DEFAULT false;
