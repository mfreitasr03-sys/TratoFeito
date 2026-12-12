-- B1 / fundação RLS (019): as 5 tabelas de projetos e agentes, com policies e FORCE ROW LEVEL
-- SECURITY dentro da própria migration (P-A2 nº 9; desenho aprovado no B-2, D1–D8).
--
-- Escopo desta migration: DDL + papéis + grants + policies. Nenhuma rota, serviço ou seed toca
-- estas tabelas (exposição é F-5/G-C). Aplicação em homologação exige A-HOM; em produção, A-PROD.
--
-- Papéis (Adendo de Precisão §2.8): criados aqui se ausentes (em CI/dev o executor é o
-- superusuário do banco descartável); se já existirem provisionados pelo ambiente, os atributos
-- privilegiados são recusados. Senha/login de runtime são provisionados pelo ambiente
-- (DATABASE_URL_APP é segredo do provedor, nunca commitada); esta migration não define senha.
-- Quem executa como trf_migrator (não-superusuário) precisa dos papéis pré-provisionados e de
-- CREATE no banco para a extensão pgcrypto (trusted), ou da extensão pré-criada (achado do F-0).
--
-- Policy fail-closed com NULLIF (achado do F-0): sem contexto, current_setting devolve NULL
-- (sessão nova) ou '' (conexão reutilizada do pool após SET LOCAL); os dois casos viram NULL e
-- nenhuma linha é visível/gravável — zero uniforme, sem erro 22P02.
SET LOCAL lock_timeout = '5s';

-- Papéis de fundação: dono/migrador e runtime, ambos sem privilégio de bypass.
DO $$
DECLARE
  r record;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'trf_migrator') THEN
    CREATE ROLE trf_migrator LOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'trf_app') THEN
    CREATE ROLE trf_app LOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS;
  END IF;
  FOR r IN
    SELECT rolname, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication
    FROM pg_roles WHERE rolname IN ('trf_migrator', 'trf_app')
  LOOP
    IF r.rolsuper OR r.rolbypassrls OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication THEN
      RAISE EXCEPTION 'papel % já existe com atributo privilegiado; fundação recusada', r.rolname;
    END IF;
  END LOOP;
END
$$;

-- SHA-256 do fingerprint (B-2 D1/D2): incondicional, sem fallback.
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ---------------------------------------------------------------------------
-- Funções de validação (CHECKs) e de trigger. Dono: trf_migrator (transferido abaixo).
-- ---------------------------------------------------------------------------

-- features canônicas: elementos normalizados (lower/btrim, não vazios), sem duplicatas e
-- ordenados de forma crescente (B-2 D3, mantido o CHECK de ordenação).
CREATE FUNCTION validate_features_normalized(p_features text[])
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public
AS $$
DECLARE
  v_prev text;
  v_elem text;
BEGIN
  IF p_features IS NULL THEN
    RETURN false;
  END IF;
  FOREACH v_elem IN ARRAY p_features LOOP
    IF v_elem IS NULL OR v_elem = '' OR v_elem <> lower(btrim(v_elem)) THEN
      RETURN false;
    END IF;
    IF v_prev IS NOT NULL AND NOT (v_prev < v_elem) THEN
      RETURN false;
    END IF;
    v_prev := v_elem;
  END LOOP;
  RETURN true;
END
$$;

-- tools: array JSON de nomes de ferramenta (estrutura no banco; pertinência ao catálogo
-- AGENT_TOOLS é validação da API em F-5). tools [] é permitido (B-2 D6).
CREATE FUNCTION validate_agent_tools(p_tools jsonb)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public
AS $$
DECLARE
  v_elem jsonb;
  v_seen text[] := '{}';
BEGIN
  IF p_tools IS NULL OR jsonb_typeof(p_tools) <> 'array' THEN
    RETURN false;
  END IF;
  FOR v_elem IN SELECT value FROM jsonb_array_elements(p_tools) LOOP
    IF jsonb_typeof(v_elem) <> 'string'
       OR (v_elem #>> '{}') !~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]+)*$'
       OR (v_elem #>> '{}') = ANY (v_seen) THEN
      RETURN false;
    END IF;
    v_seen := v_seen || (v_elem #>> '{}');
  END LOOP;
  RETURN true;
END
$$;

-- plan declarado (nº 22): referência, não payload. 1..10 passos (plano vazio NÃO permitido),
-- seq exatamente 1..N consecutivo, cada passo só com {seq, tool, input_ref} e input_ref no
-- formato target:<uuid> ou project:<uuid>. Sem dados de entrada, PII, resultados ou credenciais.
CREATE FUNCTION validate_agent_request_plan(p_plan jsonb)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public
AS $$
DECLARE
  v_len integer;
  v_i integer;
  v_step jsonb;
BEGIN
  IF p_plan IS NULL OR jsonb_typeof(p_plan) <> 'array' THEN
    RETURN false;
  END IF;
  v_len := jsonb_array_length(p_plan);
  IF v_len < 1 OR v_len > 10 THEN
    RETURN false;
  END IF;
  FOR v_i IN 0 .. v_len - 1 LOOP
    v_step := p_plan -> v_i;
    IF jsonb_typeof(v_step) <> 'object'
       OR (SELECT count(*) FROM jsonb_object_keys(v_step)) <> 3
       OR NOT (v_step ?& ARRAY['seq', 'tool', 'input_ref']) THEN
      RETURN false;
    END IF;
    IF jsonb_typeof(v_step -> 'seq') <> 'number'
       OR (v_step ->> 'seq') !~ '^[0-9]+$'
       OR (v_step ->> 'seq')::integer <> v_i + 1 THEN
      RETURN false;
    END IF;
    IF jsonb_typeof(v_step -> 'tool') <> 'string'
       OR (v_step ->> 'tool') !~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]+)*$' THEN
      RETURN false;
    END IF;
    IF jsonb_typeof(v_step -> 'input_ref') <> 'string'
       OR (v_step ->> 'input_ref') !~ '^(target|project):[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' THEN
      RETURN false;
    END IF;
  END LOOP;
  RETURN true;
END
$$;

-- target_snapshot (nº 25 / B-2 D5): o banco garante presença, estrutura e imutabilidade;
-- a coerência (todos os alvos do projeto, SELECT único + trava do projeto) é do serviço (F-5).
-- Cada elemento: target_id, name, enabled + as 16 colunas de filtro, e nada além disso.
CREATE FUNCTION validate_target_snapshot(p_snapshot jsonb)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public
AS $$
DECLARE
  v_elem jsonb;
  v_field text;
BEGIN
  IF p_snapshot IS NULL OR jsonb_typeof(p_snapshot) <> 'array' THEN
    RETURN false;
  END IF;
  FOR v_elem IN SELECT value FROM jsonb_array_elements(p_snapshot) LOOP
    IF jsonb_typeof(v_elem) <> 'object'
       OR (SELECT count(*) FROM jsonb_object_keys(v_elem)) <> 19
       OR NOT (v_elem ?& ARRAY['target_id', 'name', 'enabled',
             'category', 'brand_key', 'model_key', 'version_key',
             'model_year_min', 'model_year_max', 'price_min_cents', 'price_max_cents',
             'mileage_min', 'mileage_max', 'fuel', 'transmission', 'state', 'city',
             'seller_type', 'features']) THEN
      RETURN false;
    END IF;
    IF jsonb_typeof(v_elem -> 'target_id') <> 'string'
       OR (v_elem ->> 'target_id') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
       OR jsonb_typeof(v_elem -> 'name') <> 'string'
       OR btrim(v_elem ->> 'name') = ''
       OR jsonb_typeof(v_elem -> 'enabled') <> 'boolean'
       OR jsonb_typeof(v_elem -> 'brand_key') <> 'string'
       OR btrim(v_elem ->> 'brand_key') = ''
       OR jsonb_typeof(v_elem -> 'model_key') <> 'string'
       OR btrim(v_elem ->> 'model_key') = '' THEN
      RETURN false;
    END IF;
    FOREACH v_field IN ARRAY ARRAY['category', 'version_key', 'fuel', 'transmission',
                                   'state', 'city', 'seller_type'] LOOP
      IF jsonb_typeof(v_elem -> v_field) NOT IN ('string', 'null') THEN
        RETURN false;
      END IF;
    END LOOP;
    FOREACH v_field IN ARRAY ARRAY['model_year_min', 'model_year_max', 'price_min_cents',
                                   'price_max_cents', 'mileage_min', 'mileage_max'] LOOP
      IF jsonb_typeof(v_elem -> v_field) = 'number' THEN
        IF (v_elem ->> v_field) !~ '^-?[0-9]+$' THEN
          RETURN false;
        END IF;
      ELSIF jsonb_typeof(v_elem -> v_field) <> 'null' THEN
        RETURN false;
      END IF;
    END LOOP;
    IF jsonb_typeof(v_elem -> 'features') <> 'array'
       OR EXISTS (SELECT 1 FROM jsonb_array_elements(v_elem -> 'features') AS f
                  WHERE jsonb_typeof(f.value) <> 'string') THEN
      RETURN false;
    END IF;
  END LOOP;
  RETURN true;
END
$$;

-- Campo canônico do fingerprint: NULL vira 'N'; valor vira '<octet_length>:<valor>'
-- (prefixo de comprimento, injetivo — B-2 D1).
CREATE FUNCTION tenant_canonical_field(p_value text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $$
  SELECT CASE WHEN p_value IS NULL THEN 'N'
              ELSE octet_length(p_value)::text || ':' || p_value END
$$;

-- ---------------------------------------------------------------------------
-- Tabelas (todas com store_id NOT NULL; FKs compostas carregam o tenant).
-- ---------------------------------------------------------------------------

CREATE TABLE projects (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id    uuid NOT NULL REFERENCES stores (id) ON DELETE RESTRICT,
  name        text NOT NULL CHECK (btrim(name) <> ''),
  description text,
  status      text NOT NULL DEFAULT 'draft'
              CHECK (status IN ('draft', 'active', 'paused', 'archived')),
  created_by  uuid NOT NULL REFERENCES users (id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (store_id, id)
);
CREATE INDEX projects_store_idx ON projects (store_id, created_at DESC);
CREATE INDEX projects_status_idx ON projects (store_id, status);

CREATE TABLE project_targets (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id        uuid NOT NULL,
  project_id      uuid NOT NULL,
  created_by      uuid NOT NULL REFERENCES users (id),
  name            text NOT NULL CHECK (btrim(name) <> ''),
  -- 16 colunas de filtro (regra C). brand_key/model_key obrigatórias; demais NULL = sem restrição.
  category        text CHECK (category IN ('car', 'motorcycle')),
  brand_key       text NOT NULL CHECK (brand_key <> '' AND brand_key = lower(btrim(brand_key))),
  model_key       text NOT NULL CHECK (model_key <> '' AND model_key = lower(btrim(model_key))),
  brand           text CHECK (brand IS NULL OR btrim(brand) <> ''),
  model           text CHECK (model IS NULL OR btrim(model) <> ''),
  version_key     text CHECK (version_key IS NULL
                              OR (version_key <> '' AND version_key = lower(btrim(version_key)))),
  model_year_min  integer,
  model_year_max  integer,
  price_min_cents bigint CHECK (price_min_cents IS NULL OR price_min_cents >= 0),
  price_max_cents bigint CHECK (price_max_cents IS NULL OR price_max_cents >= 0),
  mileage_min     integer CHECK (mileage_min IS NULL OR mileage_min >= 0),
  mileage_max     integer CHECK (mileage_max IS NULL OR mileage_max >= 0),
  fuel            text CHECK (fuel IN ('gasoline', 'ethanol', 'flex', 'diesel', 'electric', 'hybrid')),
  transmission    text CHECK (transmission IN ('manual', 'automatic', 'cvt', 'automated')),
  state           text CHECK (state IS NULL OR state ~ '^[A-Z]{2}$'),
  city            text CHECK (city IS NULL OR (city <> '' AND city = lower(btrim(city)))),
  seller_type     text CHECK (seller_type IN ('dealer', 'private', 'unknown')),
  features        text[] NOT NULL DEFAULT '{}' CHECK (validate_features_normalized(features)),
  enabled         boolean NOT NULL DEFAULT true,
  extra           jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(extra) = 'object'),
  -- Recalculado pelo trigger em toda escrita; o valor fornecido pelo cliente é sobrescrito.
  fingerprint     text NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (model_year_min IS NULL OR model_year_max IS NULL OR model_year_min <= model_year_max),
  CHECK (price_min_cents IS NULL OR price_max_cents IS NULL OR price_min_cents <= price_max_cents),
  CHECK (mileage_min IS NULL OR mileage_max IS NULL OR mileage_min <= mileage_max),
  FOREIGN KEY (store_id, project_id) REFERENCES projects (store_id, id) ON DELETE RESTRICT,
  UNIQUE (project_id, fingerprint)
);
CREATE INDEX project_targets_project_idx ON project_targets (project_id, created_at DESC);
CREATE INDEX project_targets_store_idx ON project_targets (store_id, project_id);
CREATE INDEX project_targets_enabled_idx ON project_targets (project_id) WHERE enabled;
CREATE INDEX project_targets_segment_idx ON project_targets (store_id, category, brand_key, model_key);

CREATE TABLE project_agents (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id   uuid NOT NULL,
  project_id uuid NOT NULL,
  type       text NOT NULL DEFAULT 'research' CHECK (type = 'research'),
  status     text NOT NULL DEFAULT 'draft'
             CHECK (status IN ('draft', 'active', 'paused', 'archived')),
  objective  text NOT NULL CHECK (btrim(objective) <> ''),
  tools      jsonb NOT NULL DEFAULT '[]' CHECK (validate_agent_tools(tools)),
  limits     jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(limits) = 'object'),
  created_by uuid NOT NULL REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (store_id, project_id) REFERENCES projects (store_id, id) ON DELETE RESTRICT,
  UNIQUE (store_id, project_id, id)
);
CREATE INDEX project_agents_project_idx ON project_agents (project_id, status);
CREATE INDEX project_agents_store_idx ON project_agents (store_id, project_id);

CREATE TABLE agent_requests (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id        uuid NOT NULL,
  project_id      uuid NOT NULL,
  agent_id        uuid NOT NULL,
  status          text NOT NULL DEFAULT 'requested'
                  CHECK (status IN ('requested', 'recorded', 'withdrawn', 'rejected')),
  trigger         text NOT NULL DEFAULT 'manual' CHECK (trigger = 'manual'),
  plan            jsonb NOT NULL CHECK (validate_agent_request_plan(plan)),
  target_snapshot jsonb NOT NULL CHECK (validate_target_snapshot(target_snapshot)),
  idempotency_key text NOT NULL CHECK (btrim(idempotency_key) <> ''),
  requested_by    uuid NOT NULL REFERENCES users (id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (store_id, project_id, agent_id)
    REFERENCES project_agents (store_id, project_id, id) ON DELETE RESTRICT,
  UNIQUE (store_id, idempotency_key),
  UNIQUE (store_id, project_id, agent_id, id)
);
CREATE INDEX agent_requests_agent_idx ON agent_requests (agent_id, created_at DESC);
CREATE INDEX agent_requests_store_idx ON agent_requests (store_id, project_id);
CREATE INDEX agent_requests_status_idx ON agent_requests (store_id, status);

CREATE TABLE agent_annotations (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id   uuid NOT NULL,
  project_id uuid NOT NULL,
  agent_id   uuid NOT NULL,
  request_id uuid NOT NULL,
  kind       text NOT NULL CHECK (kind IN ('note', 'reference')),
  source     text NOT NULL DEFAULT 'manual' CHECK (source = 'manual'),
  payload    jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(payload) = 'object'),
  created_by uuid NOT NULL REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (store_id, project_id, agent_id, request_id)
    REFERENCES agent_requests (store_id, project_id, agent_id, id) ON DELETE RESTRICT
);
CREATE INDEX agent_annotations_request_idx ON agent_annotations (request_id, created_at);
CREATE INDEX agent_annotations_store_idx ON agent_annotations (store_id, project_id);

-- ---------------------------------------------------------------------------
-- Triggers
-- ---------------------------------------------------------------------------

-- Fingerprint SHA-256 sobre as 16 colunas de filtro canonicalizadas (B-2 D1, Alt B).
-- A identidade do alvo (store/project/criador) é imutável depois da criação.
CREATE FUNCTION project_targets_fingerprint()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_features text;
  v_canonical text;
BEGIN
  IF TG_OP = 'UPDATE'
     AND (NEW.id, NEW.store_id, NEW.project_id, NEW.created_by, NEW.created_at)
         IS DISTINCT FROM (OLD.id, OLD.store_id, OLD.project_id, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'identidade do alvo é imutável' USING ERRCODE = '23514';
  END IF;
  SELECT 'A' || count(*)::text || ':' ||
         coalesce(string_agg(octet_length(e)::text || ':' || e, '' ORDER BY ord), '')
    INTO v_features
    FROM unnest(NEW.features) WITH ORDINALITY AS f(e, ord);
  v_canonical :=
       tenant_canonical_field(NEW.category)
    || tenant_canonical_field(NEW.brand_key)
    || tenant_canonical_field(NEW.model_key)
    || tenant_canonical_field(NEW.version_key)
    || tenant_canonical_field(NEW.model_year_min::text)
    || tenant_canonical_field(NEW.model_year_max::text)
    || tenant_canonical_field(NEW.price_min_cents::text)
    || tenant_canonical_field(NEW.price_max_cents::text)
    || tenant_canonical_field(NEW.mileage_min::text)
    || tenant_canonical_field(NEW.mileage_max::text)
    || tenant_canonical_field(NEW.fuel)
    || tenant_canonical_field(NEW.transmission)
    || tenant_canonical_field(NEW.state)
    || tenant_canonical_field(NEW.city)
    || tenant_canonical_field(NEW.seller_type)
    || tenant_canonical_field(v_features);
  NEW.fingerprint := encode(digest(convert_to(v_canonical, 'UTF8'), 'sha256'), 'hex');
  RETURN NEW;
END
$$;
CREATE TRIGGER project_targets_fingerprint
  BEFORE INSERT OR UPDATE ON project_targets
  FOR EACH ROW EXECUTE FUNCTION project_targets_fingerprint();

-- Pedido: identidade, plan e snapshot imutáveis; transições de status fechadas
-- (requested -> recorded | withdrawn; recorded -> withdrawn; rejected só nasce na criação).
CREATE FUNCTION agent_requests_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF (NEW.id, NEW.store_id, NEW.project_id, NEW.agent_id, NEW.trigger,
      NEW.idempotency_key, NEW.requested_by, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.store_id, OLD.project_id, OLD.agent_id, OLD.trigger,
      OLD.idempotency_key, OLD.requested_by, OLD.created_at) THEN
    RAISE EXCEPTION 'identidade do pedido é imutável' USING ERRCODE = '23514';
  END IF;
  IF NEW.plan IS DISTINCT FROM OLD.plan
     OR NEW.target_snapshot IS DISTINCT FROM OLD.target_snapshot THEN
    RAISE EXCEPTION 'plan e target_snapshot são imutáveis após a criação' USING ERRCODE = '23514';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status
     AND NOT ((OLD.status = 'requested' AND NEW.status IN ('recorded', 'withdrawn'))
              OR (OLD.status = 'recorded' AND NEW.status = 'withdrawn')) THEN
    RAISE EXCEPTION 'transição de status inválida: % -> %', OLD.status, NEW.status
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER agent_requests_guard
  BEFORE UPDATE ON agent_requests
  FOR EACH ROW EXECUTE FUNCTION agent_requests_guard();

-- Append-only incondicional das anotações (Q4): barra UPDATE/DELETE/TRUNCATE inclusive do dono.
CREATE FUNCTION agent_annotations_immutable()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  RAISE EXCEPTION 'agent_annotations é append-only: % proibido', TG_OP USING ERRCODE = '42501';
END
$$;
CREATE TRIGGER agent_annotations_no_update_delete
  BEFORE UPDATE OR DELETE ON agent_annotations
  FOR EACH ROW EXECUTE FUNCTION agent_annotations_immutable();
CREATE TRIGGER agent_annotations_no_truncate
  BEFORE TRUNCATE ON agent_annotations
  FOR EACH STATEMENT EXECUTE FUNCTION agent_annotations_immutable();

-- Backstop de criação de anotação (B-2 D4): ordem global de travas projeto -> agente -> pedido;
-- só pedidos requested/recorded aceitam anotação. Roda sob o papel chamador (RLS aplicável):
-- pai invisível no contexto é recusado, nunca silenciosamente aceito.
CREATE FUNCTION agent_annotations_backstop()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_status text;
BEGIN
  PERFORM 1 FROM projects
   WHERE store_id = NEW.store_id AND id = NEW.project_id
   FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'projeto da anotação não visível no contexto' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM project_agents
   WHERE store_id = NEW.store_id AND project_id = NEW.project_id AND id = NEW.agent_id
   FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'agente da anotação não visível no contexto' USING ERRCODE = '42501';
  END IF;
  SELECT status INTO v_status FROM agent_requests
   WHERE store_id = NEW.store_id AND project_id = NEW.project_id
     AND agent_id = NEW.agent_id AND id = NEW.request_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'pedido da anotação não visível no contexto' USING ERRCODE = '42501';
  END IF;
  IF v_status NOT IN ('requested', 'recorded') THEN
    RAISE EXCEPTION 'pedido % não aceita anotações', v_status USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER agent_annotations_backstop
  BEFORE INSERT ON agent_annotations
  FOR EACH ROW EXECUTE FUNCTION agent_annotations_backstop();

-- ---------------------------------------------------------------------------
-- RLS + FORCE + policy fail-closed por tabela, dentro da 019 (P-A2 nº 9).
-- Sem cláusula TO: a policy vale para todo papel, inclusive o dono sob FORCE
-- (superusuário e BYPASSRLS desviam por definição — nenhum papel da fundação os tem).
-- ---------------------------------------------------------------------------
ALTER TABLE projects ENABLE ROW LEVEL SECURITY;
ALTER TABLE projects FORCE ROW LEVEL SECURITY;
CREATE POLICY projects_tenant_isolation ON projects
  USING (store_id = NULLIF(current_setting('app.current_store_id', true), '')::uuid)
  WITH CHECK (store_id = NULLIF(current_setting('app.current_store_id', true), '')::uuid);

ALTER TABLE project_targets ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_targets FORCE ROW LEVEL SECURITY;
CREATE POLICY project_targets_tenant_isolation ON project_targets
  USING (store_id = NULLIF(current_setting('app.current_store_id', true), '')::uuid)
  WITH CHECK (store_id = NULLIF(current_setting('app.current_store_id', true), '')::uuid);

ALTER TABLE project_agents ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_agents FORCE ROW LEVEL SECURITY;
CREATE POLICY project_agents_tenant_isolation ON project_agents
  USING (store_id = NULLIF(current_setting('app.current_store_id', true), '')::uuid)
  WITH CHECK (store_id = NULLIF(current_setting('app.current_store_id', true), '')::uuid);

ALTER TABLE agent_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY agent_requests_tenant_isolation ON agent_requests
  USING (store_id = NULLIF(current_setting('app.current_store_id', true), '')::uuid)
  WITH CHECK (store_id = NULLIF(current_setting('app.current_store_id', true), '')::uuid);

ALTER TABLE agent_annotations ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_annotations FORCE ROW LEVEL SECURITY;
CREATE POLICY agent_annotations_tenant_isolation ON agent_annotations
  USING (store_id = NULLIF(current_setting('app.current_store_id', true), '')::uuid)
  WITH CHECK (store_id = NULLIF(current_setting('app.current_store_id', true), '')::uuid);

-- ---------------------------------------------------------------------------
-- Propriedade e privilégios. Tabelas e funções pertencem a trf_migrator, nunca a trf_app (Q4).
-- ---------------------------------------------------------------------------
ALTER TABLE projects OWNER TO trf_migrator;
ALTER TABLE project_targets OWNER TO trf_migrator;
ALTER TABLE project_agents OWNER TO trf_migrator;
ALTER TABLE agent_requests OWNER TO trf_migrator;
ALTER TABLE agent_annotations OWNER TO trf_migrator;
ALTER FUNCTION validate_features_normalized(text[]) OWNER TO trf_migrator;
ALTER FUNCTION validate_agent_tools(jsonb) OWNER TO trf_migrator;
ALTER FUNCTION validate_agent_request_plan(jsonb) OWNER TO trf_migrator;
ALTER FUNCTION validate_target_snapshot(jsonb) OWNER TO trf_migrator;
ALTER FUNCTION tenant_canonical_field(text) OWNER TO trf_migrator;
ALTER FUNCTION project_targets_fingerprint() OWNER TO trf_migrator;
ALTER FUNCTION agent_requests_guard() OWNER TO trf_migrator;
ALTER FUNCTION agent_annotations_immutable() OWNER TO trf_migrator;
ALTER FUNCTION agent_annotations_backstop() OWNER TO trf_migrator;

-- Runtime sem DDL: no PG14 o PUBLIC tem CREATE no schema public por padrão; revogar fecha a
-- porta para todo papel não-dono (o dono do schema e o migrador mantêm o que precisam).
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO trf_app;
-- USAGE explícito também para o dono: um schema public recriado (DROP/CREATE) não concede
-- USAGE a PUBLIC no PG15+, e sem USAGE nem o dono enxerga as próprias tabelas.
GRANT USAGE, CREATE ON SCHEMA public TO trf_migrator;

REVOKE ALL ON projects, project_targets, project_agents, agent_requests, agent_annotations FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON projects TO trf_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON project_targets TO trf_app;
GRANT SELECT, INSERT, UPDATE ON project_agents TO trf_app;
GRANT SELECT, INSERT, UPDATE ON agent_requests TO trf_app;
GRANT SELECT, INSERT ON agent_annotations TO trf_app;

-- Auditoria das rotas B1 escreve pelo client de withTenant; leitura admin segue no pool legado.
REVOKE SELECT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON audit_events FROM trf_app;
GRANT INSERT ON audit_events TO trf_app;

-- Sem leitura admin das 5 tabelas em B1 (nº 29) e sem acesso do worker: se os papéis existirem
-- no ambiente, nenhum privilégio sobre as 5 tabelas fica com eles.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'trf_worker') THEN
    REVOKE ALL ON projects, project_targets, project_agents, agent_requests, agent_annotations FROM trf_worker;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'trf_admin') THEN
    REVOKE ALL ON projects, project_targets, project_agents, agent_requests, agent_annotations FROM trf_admin;
  END IF;
END
$$;
