-- Trato Feito — schema inicial (PostgreSQL 14+)
-- Convenções: uuid como PK, timestamptz em UTC, valores monetários em centavos (bigint).

CREATE TABLE users (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email            text NOT NULL,
  password_hash    text NOT NULL,
  name             text NOT NULL,
  phone            text,
  avatar_url       text,
  city             text,
  state            text,
  is_platform_admin boolean NOT NULL DEFAULT false,
  status           text NOT NULL DEFAULT 'active' CHECK (status IN ('active','blocked')),
  lgpd_consent_at  timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  deleted_at       timestamptz
);
CREATE UNIQUE INDEX users_email_uq ON users (lower(email));

CREATE TABLE sessions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  refresh_hash text NOT NULL UNIQUE,
  user_agent   text,
  ip           text,
  expires_at   timestamptz NOT NULL,
  revoked_at   timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sessions_user_idx ON sessions (user_id);

CREATE TABLE buyer_profiles (
  user_id              uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  preferred_categories text[] NOT NULL DEFAULT '{}',
  preferred_brands     text[] NOT NULL DEFAULT '{}',
  price_min_cents      bigint,
  price_max_cents      bigint,
  updated_at           timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE companies (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name       text NOT NULL,
  legal_name text,
  cnpj       text,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE stores (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id  uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  name        text NOT NULL,
  slug        text NOT NULL UNIQUE,
  description text,
  phone       text,
  whatsapp    text,
  email       text,
  city        text,
  state       text,
  address     text,
  logo_url    text,
  status      text NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX stores_company_idx ON stores (company_id);

CREATE TABLE store_members (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id   uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role       text NOT NULL CHECK (role IN ('owner','manager','seller')),
  status     text NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (store_id, user_id)
);
CREATE INDEX store_members_user_idx ON store_members (user_id);

CREATE TABLE invitations (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id    uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  email       text NOT NULL,
  role        text NOT NULL CHECK (role IN ('manager','seller')),
  token_hash  text NOT NULL UNIQUE,
  invited_by  uuid NOT NULL REFERENCES users(id),
  expires_at  timestamptz NOT NULL,
  accepted_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- Planos e preços são dados (configuráveis pelo administrador), nunca constantes no código.
CREATE TABLE plans (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code                   text NOT NULL UNIQUE,
  name                   text NOT NULL,
  description            text,
  price_cents            bigint NOT NULL CHECK (price_cents >= 0),
  currency               text NOT NULL DEFAULT 'BRL',
  billing_interval       text NOT NULL DEFAULT 'month' CHECK (billing_interval IN ('month','year')),
  max_vehicles           int,
  max_members            int,
  max_photos_per_vehicle int,
  features               jsonb NOT NULL DEFAULT '[]',
  is_active              boolean NOT NULL DEFAULT true,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE subscriptions (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id             uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  plan_id              uuid NOT NULL REFERENCES plans(id),
  status               text NOT NULL CHECK (status IN ('trialing','active','past_due','canceled')),
  current_period_start timestamptz NOT NULL DEFAULT now(),
  current_period_end   timestamptz NOT NULL,
  cancel_at_period_end boolean NOT NULL DEFAULT false,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX subscriptions_one_live_per_store ON subscriptions (store_id) WHERE status <> 'canceled';

CREATE TABLE payments (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subscription_id uuid REFERENCES subscriptions(id) ON DELETE SET NULL,
  store_id        uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  amount_cents    bigint NOT NULL,
  currency        text NOT NULL DEFAULT 'BRL',
  status          text NOT NULL CHECK (status IN ('pending','paid','failed','refunded')),
  provider        text NOT NULL DEFAULT 'manual',
  provider_ref    text,
  paid_at         timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX payments_store_idx ON payments (store_id, created_at DESC);

CREATE TABLE vehicles (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id          uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  created_by        uuid REFERENCES users(id),
  category          text NOT NULL CHECK (category IN ('car','motorcycle')),
  brand             text NOT NULL,
  model             text NOT NULL,
  version           text,
  manufacture_year  int NOT NULL,
  model_year        int NOT NULL,
  mileage           int NOT NULL DEFAULT 0 CHECK (mileage >= 0),
  fuel              text NOT NULL CHECK (fuel IN ('gasoline','ethanol','flex','diesel','electric','hybrid')),
  transmission      text NOT NULL CHECK (transmission IN ('manual','automatic','cvt','automated')),
  engine            text,
  color             text,
  price_cents       bigint NOT NULL CHECK (price_cents > 0),
  description       text,
  features          text[] NOT NULL DEFAULT '{}',
  city              text,
  state             text,
  status            text NOT NULL DEFAULT 'draft'
                    CHECK (status IN ('draft','pending','published','reserved','sold','archived')),
  views_count       int NOT NULL DEFAULT 0,
  published_at      timestamptz,
  sold_at           timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX vehicles_store_idx ON vehicles (store_id, status);
CREATE INDEX vehicles_market_idx ON vehicles (status, category, brand, model);
CREATE INDEX vehicles_price_idx ON vehicles (price_cents);

CREATE TABLE vehicle_photos (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  vehicle_id  uuid NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE,
  url         text NOT NULL,
  storage_key text NOT NULL,
  position    int NOT NULL DEFAULT 0,
  is_primary  boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX vehicle_photos_vehicle_idx ON vehicle_photos (vehicle_id, position);

CREATE TABLE vehicle_events (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  vehicle_id uuid NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE,
  store_id   uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  actor_id   uuid REFERENCES users(id),
  type       text NOT NULL,
  data       jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX vehicle_events_vehicle_idx ON vehicle_events (vehicle_id, created_at DESC);

CREATE TABLE favorites (
  user_id              uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  vehicle_id           uuid NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE,
  price_at_favorite_cents bigint NOT NULL,
  created_at           timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, vehicle_id)
);

CREATE TABLE store_follows (
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  store_id      uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  -- LGPD: o comprador decide se a loja enxerga seu nome/contato
  share_profile boolean NOT NULL DEFAULT false,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, store_id)
);

CREATE TABLE interest_events (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type       text NOT NULL CHECK (type IN ('view','favorite','unfavorite','search','share','contact','chat','swipe_like','swipe_pass')),
  vehicle_id uuid REFERENCES vehicles(id) ON DELETE SET NULL,
  store_id   uuid REFERENCES stores(id) ON DELETE SET NULL,
  data       jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX interest_events_user_idx ON interest_events (user_id, created_at DESC);
CREATE INDEX interest_events_vehicle_idx ON interest_events (vehicle_id);

CREATE TABLE leads (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id         uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  vehicle_id       uuid REFERENCES vehicles(id) ON DELETE SET NULL,
  buyer_id         uuid REFERENCES users(id) ON DELETE SET NULL,
  name             text NOT NULL,
  phone            text,
  email            text,
  source           text NOT NULL CHECK (source IN ('feed','search','favorites','contact_request','chat','share','manual')),
  stage            text NOT NULL DEFAULT 'new'
                   CHECK (stage IN ('new','first_contact','in_service','negotiation','proposal_sent','won','lost')),
  assigned_to      uuid REFERENCES users(id) ON DELETE SET NULL,
  lost_reason      text,
  next_followup_at timestamptz,
  first_response_at timestamptz,
  stage_changed_at timestamptz NOT NULL DEFAULT now(),
  closed_at        timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX leads_store_stage_idx ON leads (store_id, stage);
CREATE UNIQUE INDEX leads_open_per_buyer_vehicle_uq
  ON leads (store_id, buyer_id, vehicle_id)
  WHERE buyer_id IS NOT NULL AND vehicle_id IS NOT NULL AND stage NOT IN ('won','lost');

CREATE TABLE lead_activities (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lead_id       uuid NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  store_id      uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  actor_id      uuid REFERENCES users(id) ON DELETE SET NULL,
  type          text NOT NULL CHECK (type IN ('created','note','stage_change','assignment','call','followup','message')),
  content       text,
  data          jsonb NOT NULL DEFAULT '{}',
  scheduled_for timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX lead_activities_lead_idx ON lead_activities (lead_id, created_at DESC);

CREATE TABLE conversations (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id        uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  buyer_id        uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  vehicle_id      uuid REFERENCES vehicles(id) ON DELETE SET NULL,
  lead_id         uuid REFERENCES leads(id) ON DELETE SET NULL,
  assigned_to     uuid REFERENCES users(id) ON DELETE SET NULL,
  status          text NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  last_message_at timestamptz NOT NULL DEFAULT now(),
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX conversations_uq
  ON conversations (store_id, buyer_id, COALESCE(vehicle_id, '00000000-0000-0000-0000-000000000000'::uuid));
CREATE INDEX conversations_buyer_idx ON conversations (buyer_id, last_message_at DESC);
CREATE INDEX conversations_store_idx ON conversations (store_id, last_message_at DESC);

CREATE TABLE messages (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  sender_id       uuid NOT NULL REFERENCES users(id),
  sender_side     text NOT NULL CHECK (sender_side IN ('buyer','store')),
  body            text NOT NULL,
  read_at         timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX messages_conversation_idx ON messages (conversation_id, created_at);

CREATE TABLE notifications (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  store_id   uuid REFERENCES stores(id) ON DELETE CASCADE,
  type       text NOT NULL,
  title      text NOT NULL,
  body       text,
  data       jsonb NOT NULL DEFAULT '{}',
  read_at    timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notifications_user_idx ON notifications (user_id, created_at DESC);

CREATE TABLE audit_events (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id    uuid REFERENCES users(id) ON DELETE SET NULL,
  store_id    uuid REFERENCES stores(id) ON DELETE SET NULL,
  action      text NOT NULL,
  entity_type text,
  entity_id   text,
  data        jsonb NOT NULL DEFAULT '{}',
  ip          text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_events_created_idx ON audit_events (created_at DESC);

CREATE TABLE reports (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reporter_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  vehicle_id      uuid REFERENCES vehicles(id) ON DELETE SET NULL,
  store_id        uuid REFERENCES stores(id) ON DELETE SET NULL,
  reason          text NOT NULL,
  details         text,
  status          text NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved','dismissed')),
  resolved_by     uuid REFERENCES users(id) ON DELETE SET NULL,
  resolution_note text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  resolved_at     timestamptz
);
