-- Radar de Mercado: telemetria de frescor e qualidade da amostragem (S0). Camada EXCLUSIVAMENTE observacional e aditiva:
-- só CREATE TABLE. Nenhuma tabela existente é alterada e nenhum indicador lê estas tabelas.
-- Reversível: 012_market_telemetry.down.sql.

-- Uma linha por execução de coleta. Gravada AO FINAL da coleta, fora da transação da ingestão, e nunca é pré-requisito dela:
-- se a gravação falhar, a coleta continua válida e simplesmente fica sem métricas. Campos que não puderam ser medidos ficam NULOS.
-- ON DELETE CASCADE: a linha descreve a execução e não faz sentido sem ela. Execuções só somem junto com a fonte (que já leva os
-- anúncios consigo); nada no código apaga execuções avulsas. Verificado: uma fonte COM histórico não pode ser apagada, porque o CASCADE até as
-- execuções faz market_listing_changes.run_id virar NULL (UPDATE), recusado pelo gatilho append-only. O CASCADE só age em fonte que nunca coletou,
-- ou seja, sem evidência a perder. O mesmo vale para market_freshness_snapshots.
CREATE TABLE market_run_metrics (
  run_id                    uuid PRIMARY KEY REFERENCES market_ingestion_runs(id) ON DELETE CASCADE,
  -- full: percorrida até o fim por fonte de cobertura completa · sample: percorrida até o fim por fonte de amostragem
  -- incomplete: parou antes de esgotar a fonte (rate limit, limite de páginas, erro no meio) · unknown: terminou, mas o resultado não é confiável
  coverage                  text NOT NULL CHECK (coverage IN ('full','sample','incomplete','unknown')),
  observed_before           int,    -- anúncios observados da fonte ANTES da coleta (NULL se a contagem falhou)
  matched                   int,    -- anúncios já conhecidos reencontrados DISPONÍVEIS, sem contar repetição do mesmo external_id na execução
  reappeared_after_absence  int,    -- subconjunto de matched que estava "not_seen" antes
  created                   int,    -- anúncios novos
  duplicates_in_run         int,    -- repetições do mesmo external_id na mesma execução (ignoradas em matched)
  gap_buckets               jsonb,  -- {"counts":[16 contagens],"negative":n,"invalid":n}: intervalo desde o avistamento anterior, faixas log2 em horas
  pages                     int,    -- páginas percorridas
  ingest_interval_seconds   int,    -- intervalo agendado vigente (NULL para feed de arquivo, que não tem agendamento)
  finished_cleanly          boolean NOT NULL,  -- true só se a execução concluiu com sucesso E o coletor não degradou (contadores completos)
  scheme_version            int NOT NULL DEFAULT 1,
  created_at                timestamptz NOT NULL DEFAULT now()
);

-- Retrato diário por fonte (inclui fontes desabilitadas, que são as que envelhecem sem coleta). Idade = now() - last_seen_at, ou seja,
-- tempo desde a ÚLTIMA OBSERVAÇÃO PELO SISTEMA; não é a data de publicação nem de atualização do anúncio.
CREATE TABLE market_freshness_snapshots (
  snapshot_date            date NOT NULL,
  source_id                uuid NOT NULL REFERENCES market_sources(id) ON DELETE CASCADE,
  source_enabled           boolean NOT NULL,   -- estado da fonte no momento do retrato, para interpretar o histórico
  source_terms_status      text NOT NULL,
  stored                   int NOT NULL,       -- todos os anúncios guardados da fonte
  observed                 int NOT NULL,       -- só os atualmente observados (observed_status = 'observed')
  observed_without_timestamp int NOT NULL DEFAULT 0,  -- observados sem last_seen_at (0 por restrição do schema; explícito)
  observed_future_timestamp  int NOT NULL DEFAULT 0,  -- observados com last_seen_at no futuro (relógio); fora das faixas e dos percentis
  freshness_days_used      int NOT NULL,       -- parâmetro global freshnessDays vigente na captura
  within_freshness         int NOT NULL,       -- observados com idade <= freshnessDays
  outside_freshness        int NOT NULL,       -- observados com idade > freshnessDays
  age_buckets              jsonb,              -- 16 contagens (mesma escala log2 em horas); NULL se não há observados com timestamp válido
  age_hours_p25            double precision,   -- NULOS quando não há observados com timestamp válido
  age_hours_p50            double precision,
  age_hours_p75            double precision,
  age_hours_p90            double precision,
  age_hours_p95            double precision,
  age_hours_max            double precision,
  scheme_version           int NOT NULL DEFAULT 1,
  captured_at              timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (snapshot_date, source_id)
);
CREATE INDEX market_freshness_snapshots_source_idx ON market_freshness_snapshots (source_id, snapshot_date DESC);
