-- C2 (nº 38): família de sessão para detecção de reuso de refresh com revogação em cadeia.
-- Cada login/registro cria uma família; a rotação emite o sucessor na mesma família e
-- aponta replaced_by para ele, distinguindo "rotacionado" de "revogado" (logout/senha).
-- Sessões existentes viram famílias de um só elemento (family_id = id).
SET LOCAL lock_timeout = '5s';

ALTER TABLE sessions ADD COLUMN family_id uuid;
UPDATE sessions SET family_id = id WHERE family_id IS NULL;
ALTER TABLE sessions ALTER COLUMN family_id SET DEFAULT gen_random_uuid();
ALTER TABLE sessions ALTER COLUMN family_id SET NOT NULL;
ALTER TABLE sessions ADD COLUMN replaced_by uuid REFERENCES sessions(id) ON DELETE SET NULL;
CREATE INDEX sessions_family_idx ON sessions (family_id);
