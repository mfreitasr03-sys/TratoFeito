-- Down da 019 (fundação RLS do B1): remove as 5 tabelas e as funções da fundação.
-- DESTRUTIVO: apaga projetos, alvos, agentes, pedidos e anotações. Antes dele: reverter o
-- código que usa as tabelas (F-5 em diante) e EXPORTAR as 5 tabelas, ver DEPLOYMENT ("Reverter").
-- Não há reimportação.
--
-- Papéis (trf_migrator/trf_app), a extensão pgcrypto e a revogação de CREATE no schema public
-- NÃO são revertidos: papéis são globais ao cluster e podem sustentar credenciais do ambiente;
-- a extensão pode ser usada por outros objetos; reabrir CREATE para PUBLIC reabriria DDL para
-- todo papel. O grant de INSERT em audit_events para trf_app é removido com a fundação.
SET LOCAL lock_timeout = '5s';

REVOKE INSERT ON audit_events FROM trf_app;

DROP TABLE agent_annotations;
DROP TABLE agent_requests;
DROP TABLE project_agents;
DROP TABLE project_targets;
DROP TABLE projects;

DROP FUNCTION agent_annotations_backstop();
DROP FUNCTION agent_annotations_immutable();
DROP FUNCTION agent_requests_guard();
DROP FUNCTION project_targets_fingerprint();
DROP FUNCTION tenant_canonical_field(text);
DROP FUNCTION validate_target_snapshot(jsonb);
DROP FUNCTION validate_agent_request_plan(jsonb);
DROP FUNCTION validate_agent_tools(jsonb);
DROP FUNCTION validate_features_normalized(text[]);
