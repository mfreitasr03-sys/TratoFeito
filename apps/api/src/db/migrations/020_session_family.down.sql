-- Reversão da 020: remove a família de sessão. O comportamento volta à rotação simples
-- sem detecção de reuso (estado anterior ao C2); nenhuma sessão é apagada.
SET LOCAL lock_timeout = '5s';

DROP INDEX IF EXISTS sessions_family_idx;
ALTER TABLE sessions DROP COLUMN IF EXISTS replaced_by;
ALTER TABLE sessions DROP COLUMN IF EXISTS family_id;
