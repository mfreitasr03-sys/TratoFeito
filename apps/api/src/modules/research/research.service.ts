import { z } from 'zod';
import { withTenant, type Queryable } from '../../db/pool.js';
import { audit } from '../../shared/audit.js';
import { conflict, HttpError, notFound, serviceUnavailable } from '../../shared/errors.js';

/**
 * F-5 Fases 2/3 — projetos, alvos, agentes e catálogo B1.
 *
 * Toda leitura/escrita das tabelas B1 passa por withTenant (papel trf_app + RLS) e
 * toda mudança de estado grava auditoria com o mesmo client, na mesma transação.
 * storeId/createdBy/ator vêm do contexto autenticado; o corpo é schema fechado.
 */

export interface ResearchContext {
  storeId: string;
  userId: string;
  ip?: string;
}

type ProjectStatus = 'draft' | 'active' | 'paused' | 'archived';
type AgentStatus = 'draft' | 'active' | 'paused' | 'archived';

/** Catálogo estático aprovado em D3: somente leitura de nomes, sem executor/cobrança. */
export const AGENT_TOOLS = [
  'radar.indicator',
  'radar.compare',
  'radar.deep_analysis',
  'inventory.read',
  'leads.read',
  'leads.classify',
  'chat.assist_read',
  'credits.read',
] as const;

export type AgentTool = (typeof AGENT_TOOLS)[number];

interface ProjectRow {
  id: string;
  store_id: string;
  name: string;
  description: string | null;
  status: ProjectStatus;
  created_by: string;
  created_at: Date | string;
  updated_at: Date | string;
}

interface AgentRow {
  id: string;
  store_id: string;
  project_id: string;
  type: 'research';
  status: AgentStatus;
  objective: string;
  tools: AgentTool[];
  limits: Record<string, number>;
  created_by: string;
  created_at: Date | string;
  updated_at: Date | string;
}

interface TargetRow {
  id: string;
  store_id: string;
  project_id: string;
  name: string;
  category: string | null;
  brand_key: string;
  model_key: string;
  brand: string | null;
  model: string | null;
  version_key: string | null;
  model_year_min: number | null;
  model_year_max: number | null;
  price_min_cents: number | null;
  price_max_cents: number | null;
  mileage_min: number | null;
  mileage_max: number | null;
  fuel: string | null;
  transmission: string | null;
  state: string | null;
  city: string | null;
  seller_type: string | null;
  features: string[];
  enabled: boolean;
  extra: Record<string, unknown>;
  created_by: string;
  created_at: Date | string;
  updated_at: Date | string;
}

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const BRAZILIAN_UFS = [
  'AC', 'AL', 'AP', 'AM', 'BA', 'CE', 'DF', 'ES', 'GO', 'MA', 'MT', 'MS', 'MG',
  'PA', 'PB', 'PR', 'PE', 'PI', 'RJ', 'RN', 'RS', 'RO', 'RR', 'SC', 'SP', 'SE', 'TO',
] as const;

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function mapProject(row: ProjectRow) {
  return {
    id: row.id,
    storeId: row.store_id,
    name: row.name,
    description: row.description,
    status: row.status,
    createdBy: row.created_by,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function mapAgent(row: AgentRow) {
  return {
    id: row.id,
    storeId: row.store_id,
    projectId: row.project_id,
    type: row.type,
    status: row.status,
    objective: row.objective,
    tools: row.tools,
    limits: row.limits,
    createdBy: row.created_by,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function mapTarget(row: TargetRow) {
  return {
    id: row.id,
    storeId: row.store_id,
    projectId: row.project_id,
    name: row.name,
    category: row.category,
    brandKey: row.brand_key,
    modelKey: row.model_key,
    brand: row.brand,
    model: row.model,
    versionKey: row.version_key,
    modelYearMin: row.model_year_min,
    modelYearMax: row.model_year_max,
    priceMinCents: row.price_min_cents,
    priceMaxCents: row.price_max_cents,
    mileageMin: row.mileage_min,
    mileageMax: row.mileage_max,
    fuel: row.fuel,
    transmission: row.transmission,
    state: row.state,
    city: row.city,
    sellerType: row.seller_type,
    features: row.features,
    enabled: row.enabled,
    extra: row.extra,
    createdBy: row.created_by,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

async function rows<T>(db: Queryable, text: string, params: unknown[] = []): Promise<T[]> {
  const result = await db.query(text, params as never[]);
  return result.rows as T[];
}

async function oneRow<T>(db: Queryable, text: string, params: unknown[] = []): Promise<T | null> {
  return (await rows<T>(db, text, params))[0] ?? null;
}

/** Credencial B1 ausente/inválida é 503 do contrato, nunca 500 nem fallback legado. */
async function tenant<T>(ctx: ResearchContext, fn: (db: Queryable) => Promise<T>): Promise<T> {
  try {
    return await withTenant(ctx.storeId, ctx.userId, fn);
  } catch (e) {
    if (e instanceof HttpError || e instanceof z.ZodError) throw e;
    const code = (e as { code?: string } | null)?.code;
    const message = e instanceof Error ? e.message : '';
    if (
      message.includes('credencial trf_app ausente') || message.includes('identidade inválida')
      || code === '28P01'
      || code === '28000'
      || code === '3D000'
      || code === '57P03'
      || code === '53300'
      || code === 'ECONNREFUSED'
      || code === 'ECONNRESET'
      || code === 'ECONNABORTED'
      || code === 'ENOTFOUND'
      || code === 'EAI_AGAIN'
      || code === 'ETIMEDOUT'
      || code === 'EPIPE'
      || message.includes('timeout expired when trying to connect')
      || message.includes('Connection terminated due to connection timeout')
    ) {
      throw serviceUnavailable('Credencial de runtime B1 ausente ou inválida');
    }
    throw e;
  }
}

function requireUuid(value: string): string {
  if (!UUID_RE.test(value)) throw notFound();
  return value;
}

const trimmedText = (max: number) => z.string()
  .transform((value) => value.trim())
  .pipe(z.string().min(1).max(max));

const optionalText = (max: number) => z.string()
  .transform((value) => {
    const trimmed = value.trim();
    return trimmed === '' ? null : trimmed;
  })
  .pipe(z.union([z.null(), z.string().max(max)]))
  .nullable()
  .optional();

const canonicalKey = z.string()
  .transform((value) => value.trim().toLowerCase())
  .pipe(z.string().min(1).max(120));

const optionalCanonicalKey = z.string()
  .transform((value) => {
    const canonical = value.trim().toLowerCase();
    return canonical === '' ? null : canonical;
  })
  .pipe(z.union([z.null(), z.string().max(120)]))
  .nullable()
  .optional();

const emptyBodySchema = z.strictObject({});

function parseEmptyBody(body: unknown): void {
  emptyBodySchema.parse(body ?? {});
}

const pageSchema = z.strictObject({
  page: z.coerce.number().int().min(1).max(1_000_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

const projectListQuerySchema = pageSchema.extend({
  status: z.enum(['draft', 'active', 'paused', 'archived']).optional(),
});

const targetListQuerySchema = pageSchema.extend({
  enabled: z.enum(['true', 'false']).transform((value) => value === 'true').optional(),
});

const agentListQuerySchema = pageSchema.extend({
  status: z.enum(['draft', 'active', 'paused', 'archived']).optional(),
});

const agentToolsSchema = z.array(z.enum(AGENT_TOOLS))
  .max(AGENT_TOOLS.length)
  .refine((tools) => new Set(tools).size === tools.length, {
    message: 'tools não pode conter duplicados',
  });

const agentLimitsSchema = z.strictObject({
  requestsPerDay: z.number().int().min(0).max(10_000).optional(),
  planStepsPerRequest: z.number().int().min(1).max(10).optional(),
  annotationsPerRequest: z.number().int().min(0).max(1_000).optional(),
}).refine(
  (limits) => new TextEncoder().encode(JSON.stringify(limits)).byteLength <= 4 * 1024,
  { message: 'limits excede 4 KiB' },
);

const agentCreateSchema = z.strictObject({
  objective: trimmedText(2000),
  tools: agentToolsSchema.default([]),
  limits: agentLimitsSchema.default({}),
});

const agentPatchSchema = z.strictObject({
  objective: trimmedText(2000).optional(),
  tools: agentToolsSchema.optional(),
  limits: agentLimitsSchema.optional(),
}).refine((value) => Object.keys(value).length > 0, { message: 'Informe ao menos um campo' });

const projectCreateSchema = z.strictObject({
  name: trimmedText(120),
  description: optionalText(2000),
});

const projectPatchSchema = z.strictObject({
  name: trimmedText(120).optional(),
  description: optionalText(2000),
  status: z.enum(['draft', 'active', 'paused']).optional(),
}).refine((value) => Object.keys(value).length > 0, { message: 'Informe ao menos um campo' });

function extraWithinLimits(extra: Record<string, unknown>): boolean {
  if (new TextEncoder().encode(JSON.stringify(extra)).byteLength > 8 * 1024) return false;
  let keys = 0;
  const visit = (value: unknown, depth: number): boolean => {
    if (Array.isArray(value)) {
      if (depth > 2) return false;
      return value.every((item) => visit(item, depth + 1));
    }
    if (value !== null && typeof value === 'object') {
      if (depth > 2) return false;
      const entries = Object.entries(value as Record<string, unknown>);
      keys += entries.length;
      if (keys > 64) return false;
      return entries.every(([, item]) => visit(item, depth + 1));
    }
    return true;
  };
  // Raiz é profundidade 1; objeto/array aninhado pode chegar à profundidade 2.
  return visit(extra, 1);
}

const extraSchema = z.record(z.string(), z.unknown())
  .refine(extraWithinLimits, { message: 'extra excede 8 KiB, 64 chaves ou profundidade 2' });

const targetFields = {
  name: trimmedText(120),
  category: z.enum(['car', 'motorcycle']),
  brandKey: canonicalKey,
  modelKey: canonicalKey,
  versionKey: optionalCanonicalKey,
  modelYearMin: z.number().int().min(1900).max(2100).nullable().optional(),
  modelYearMax: z.number().int().min(1900).max(2100).nullable().optional(),
  priceMinCents: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable().optional(),
  priceMaxCents: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable().optional(),
  mileageMin: z.number().int().min(0).max(10_000_000).nullable().optional(),
  mileageMax: z.number().int().min(0).max(10_000_000).nullable().optional(),
  fuel: z.enum(['gasoline', 'ethanol', 'flex', 'diesel', 'electric', 'hybrid']).nullable().optional(),
  // Enums alinhados aos CHECKs da migration 019 (correção pré-Fase 2).
  transmission: z.enum(['manual', 'automatic', 'cvt', 'automated']).nullable().optional(),
  state: z.enum(BRAZILIAN_UFS).nullable().optional(),
  city: optionalCanonicalKey,
  sellerType: z.enum(['dealer', 'private', 'unknown']).nullable().optional(),
  features: z.array(
    z.string()
      .transform((value) => value.trim().toLowerCase())
      .pipe(z.string().regex(/^[a-z0-9][a-z0-9_-]{0,79}$/)),
  ).max(50).optional(),
  enabled: z.boolean().optional(),
  extra: extraSchema.optional(),
};

function validateRanges(value: {
  modelYearMin?: number | null;
  modelYearMax?: number | null;
  priceMinCents?: number | null;
  priceMaxCents?: number | null;
  mileageMin?: number | null;
  mileageMax?: number | null;
}, ctx: z.RefinementCtx): void {
  const ranges = [
    ['modelYearMin', 'modelYearMax'],
    ['priceMinCents', 'priceMaxCents'],
    ['mileageMin', 'mileageMax'],
  ] as const;
  for (const [min, max] of ranges) {
    if (value[min] != null && value[max] != null && value[min]! > value[max]!) {
      ctx.addIssue({ code: 'custom', path: [min], message: 'mínimo maior que o máximo' });
    }
  }
}

const targetCreateSchema = z.strictObject(targetFields).superRefine(validateRanges);

const targetPatchSchema = z.strictObject({
  name: targetFields.name.optional(),
  category: targetFields.category.optional(),
  brandKey: targetFields.brandKey.optional(),
  modelKey: targetFields.modelKey.optional(),
  versionKey: targetFields.versionKey,
  modelYearMin: targetFields.modelYearMin,
  modelYearMax: targetFields.modelYearMax,
  priceMinCents: targetFields.priceMinCents,
  priceMaxCents: targetFields.priceMaxCents,
  mileageMin: targetFields.mileageMin,
  mileageMax: targetFields.mileageMax,
  fuel: targetFields.fuel,
  transmission: targetFields.transmission,
  state: targetFields.state,
  city: targetFields.city,
  sellerType: targetFields.sellerType,
  features: targetFields.features,
  enabled: targetFields.enabled,
  extra: targetFields.extra,
}).refine((value) => Object.keys(value).length > 0, { message: 'Informe ao menos um campo' });

type TargetInput = z.infer<typeof targetCreateSchema>;

interface CanonicalTarget {
  name: string;
  category: string;
  brandKey: string;
  modelKey: string;
  brand: string;
  model: string;
  versionKey: string | null;
  modelYearMin: number | null;
  modelYearMax: number | null;
  priceMinCents: number | null;
  priceMaxCents: number | null;
  mileageMin: number | null;
  mileageMax: number | null;
  fuel: string | null;
  transmission: string | null;
  state: string | null;
  city: string | null;
  sellerType: string | null;
  features: string[];
  enabled: boolean;
  extra: Record<string, unknown>;
}

/**
 * Canonicalização final no banco: lower/btrim e ordenação de features usam a
 * collation real que os CHECKs da 019 enxergam. brand/model são derivados das
 * chaves canônicas pelo servidor (não são entrada), para não divergirem da identidade.
 */
async function canonicalTarget(db: Queryable, input: TargetInput): Promise<CanonicalTarget> {
  const features = [...new Set(input.features ?? [])];
  const canonical = await oneRow<{
    brand_key: string;
    model_key: string;
    version_key: string | null;
    city: string | null;
    features: string[];
  }>(
    db,
    `SELECT lower(btrim($1)) AS brand_key,
            lower(btrim($2)) AS model_key,
            CASE WHEN $3::text IS NULL THEN NULL ELSE lower(btrim($3)) END AS version_key,
            CASE WHEN $4::text IS NULL THEN NULL ELSE lower(btrim($4)) END AS city,
            COALESCE((SELECT array_agg(e ORDER BY e) FROM unnest($5::text[]) AS e), '{}'::text[]) AS features`,
    [input.brandKey, input.modelKey, input.versionKey ?? null, input.city ?? null, features],
  );
  if (!canonical) throw new Error('canonicalização do alvo falhou');
  return {
    name: input.name,
    category: input.category,
    brandKey: canonical.brand_key,
    modelKey: canonical.model_key,
    brand: canonical.brand_key,
    model: canonical.model_key,
    versionKey: canonical.version_key,
    modelYearMin: input.modelYearMin ?? null,
    modelYearMax: input.modelYearMax ?? null,
    priceMinCents: input.priceMinCents ?? null,
    priceMaxCents: input.priceMaxCents ?? null,
    mileageMin: input.mileageMin ?? null,
    mileageMax: input.mileageMax ?? null,
    fuel: input.fuel ?? null,
    transmission: input.transmission ?? null,
    state: input.state ?? null,
    city: canonical.city,
    sellerType: input.sellerType ?? null,
    features: canonical.features,
    enabled: input.enabled ?? true,
    extra: input.extra ?? {},
  };
}

const PROJECT_COLUMNS = 'id, store_id, name, description, status, created_by, created_at, updated_at';
const AGENT_COLUMNS = `id, store_id, project_id, type, status, objective, tools, limits,
  created_by, created_at, updated_at`;
const TARGET_COLUMNS = `id, store_id, project_id, name, category, brand_key, model_key, brand, model,
  version_key, model_year_min, model_year_max, price_min_cents, price_max_cents,
  mileage_min, mileage_max, fuel, transmission, state, city, seller_type, features,
  enabled, extra, created_by, created_at, updated_at`;

async function getProject(db: Queryable, ctx: ResearchContext, projectId: string, lock = false): Promise<ProjectRow> {
  const row = await oneRow<ProjectRow>(
    db,
    `SELECT ${PROJECT_COLUMNS} FROM projects WHERE store_id = $1 AND id = $2${lock ? ' FOR UPDATE' : ''}`,
    [ctx.storeId, requireUuid(projectId)],
  );
  if (!row) throw notFound();
  return row;
}

async function getTarget(
  db: Queryable,
  ctx: ResearchContext,
  projectId: string,
  targetId: string,
  lock = false,
): Promise<TargetRow> {
  const row = await oneRow<TargetRow>(
    db,
    `SELECT ${TARGET_COLUMNS} FROM project_targets
      WHERE store_id = $1 AND project_id = $2 AND id = $3${lock ? ' FOR UPDATE' : ''}`,
    [ctx.storeId, requireUuid(projectId), requireUuid(targetId)],
  );
  if (!row) throw notFound();
  return row;
}

async function getAgent(
  db: Queryable,
  ctx: ResearchContext,
  projectId: string,
  agentId: string,
  lock = false,
): Promise<AgentRow> {
  const row = await oneRow<AgentRow>(
    db,
    `SELECT ${AGENT_COLUMNS} FROM project_agents
      WHERE store_id = $1 AND project_id = $2 AND id = $3${lock ? ' FOR UPDATE' : ''}`,
    [ctx.storeId, requireUuid(projectId), requireUuid(agentId)],
  );
  if (!row) throw notFound();
  return row;
}

function assertProjectWritable(project: ProjectRow): void {
  if (project.status === 'archived') throw conflict('Projeto arquivado é terminal e imutável');
}

function pageResult<T>(total: number, page: number, pageSize: number, items: T[]) {
  return { total, page, pageSize, items };
}

export async function listProjects(ctx: ResearchContext, query: unknown) {
  return tenant(ctx, async (db) => {
    const q = projectListQuerySchema.parse(query ?? {});
    const params: unknown[] = [ctx.storeId];
    let where = 'store_id = $1';
    if (q.status) {
      params.push(q.status);
      where += ` AND status = $${params.length}`;
    }
    const total = await oneRow<{ total: number }>(
      db,
      `SELECT count(*)::int AS total FROM projects WHERE ${where}`,
      params,
    );
    const items = await rows<ProjectRow>(
      db,
      `SELECT ${PROJECT_COLUMNS} FROM projects WHERE ${where}
        ORDER BY created_at DESC, id DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, q.pageSize, (q.page - 1) * q.pageSize],
    );
    return pageResult(total?.total ?? 0, q.page, q.pageSize, items.map(mapProject));
  });
}

export async function createProject(ctx: ResearchContext, body: unknown) {
  return tenant(ctx, async (db) => {
    const input = projectCreateSchema.parse(body ?? {});
    const row = await oneRow<ProjectRow>(
      db,
      `INSERT INTO projects (store_id, name, description, status, created_by)
       VALUES ($1, $2, $3, 'draft', $4)
       RETURNING ${PROJECT_COLUMNS}`,
      [ctx.storeId, input.name, input.description ?? null, ctx.userId],
    );
    if (!row) throw new Error('criação do projeto falhou');
    await audit({
      actorId: ctx.userId,
      storeId: ctx.storeId,
      action: 'project.created',
      entityType: 'project',
      entityId: row.id,
      data: { status: row.status },
      ip: ctx.ip,
    }, db);
    return mapProject(row);
  });
}

export async function getProjectById(ctx: ResearchContext, projectId: string) {
  return tenant(ctx, async (db) => mapProject(await getProject(db, ctx, projectId)));
}

const PROJECT_TRANSITIONS: Record<ProjectStatus, ProjectStatus[]> = {
  draft: ['draft', 'active'],
  active: ['active', 'draft', 'paused'],
  paused: ['paused', 'active'],
  archived: ['archived'],
};

export async function updateProject(ctx: ResearchContext, projectId: string, body: unknown) {
  return tenant(ctx, async (db) => {
    const current = await getProject(db, ctx, projectId, true);
    const input = projectPatchSchema.parse(body ?? {});
    assertProjectWritable(current);
    const next = {
      name: input.name ?? current.name,
      description: input.description !== undefined ? input.description : current.description,
      status: input.status ?? current.status,
    };
    if (!PROJECT_TRANSITIONS[current.status].includes(next.status)) {
      throw conflict('Transição de status incompatível');
    }
    const changedFields = (['name', 'description', 'status'] as const)
      .filter((field) => next[field] !== current[field]);
    if (changedFields.length === 0) return mapProject(current);
    const row = await oneRow<ProjectRow>(
      db,
      `UPDATE projects SET name = $3, description = $4, status = $5, updated_at = now()
        WHERE store_id = $1 AND id = $2
        RETURNING ${PROJECT_COLUMNS}`,
      [ctx.storeId, current.id, next.name, next.description, next.status],
    );
    if (!row) throw notFound();
    await audit({
      actorId: ctx.userId,
      storeId: ctx.storeId,
      action: 'project.updated',
      entityType: 'project',
      entityId: row.id,
      data: {
        changedFields,
        ...(changedFields.includes('status')
          ? { fromStatus: current.status, toStatus: row.status }
          : {}),
      },
      ip: ctx.ip,
    }, db);
    return mapProject(row);
  });
}

export async function archiveProject(ctx: ResearchContext, projectId: string, body: unknown) {
  return tenant(ctx, async (db) => {
    const current = await getProject(db, ctx, projectId, true);
    parseEmptyBody(body);
    if (current.status === 'archived') return mapProject(current);

    // Ordem global de travas: projeto -> agente -> pedido.
    await rows(db, 'SELECT id FROM project_agents WHERE store_id = $1 AND project_id = $2 ORDER BY id FOR UPDATE', [ctx.storeId, current.id]);
    const openRequests = await rows<{ id: string; agent_id: string; status: string }>(
      db,
      `SELECT id, agent_id, status FROM agent_requests
        WHERE store_id = $1 AND project_id = $2 AND status IN ('requested', 'recorded')
        ORDER BY agent_id, id FOR UPDATE`,
      [ctx.storeId, current.id],
    );
    for (const request of openRequests) {
      await db.query(
        `UPDATE agent_requests SET status = 'withdrawn', updated_at = now()
          WHERE store_id = $1 AND project_id = $2 AND agent_id = $3 AND id = $4`,
        [ctx.storeId, current.id, request.agent_id, request.id],
      );
      await audit({
        actorId: ctx.userId,
        storeId: ctx.storeId,
        action: 'agent.request_withdrawn',
        entityType: 'agent_request',
        entityId: request.id,
        data: {
          projectId: current.id,
          agentId: request.agent_id,
          fromStatus: request.status,
          toStatus: 'withdrawn',
          reasonCode: 'project_archived',
        },
        ip: ctx.ip,
      }, db);
    }

    const row = await oneRow<ProjectRow>(
      db,
      `UPDATE projects SET status = 'archived', updated_at = now()
        WHERE store_id = $1 AND id = $2
        RETURNING ${PROJECT_COLUMNS}`,
      [ctx.storeId, current.id],
    );
    if (!row) throw notFound();
    await audit({
      actorId: ctx.userId,
      storeId: ctx.storeId,
      action: 'project.archived',
      entityType: 'project',
      entityId: row.id,
      data: { fromStatus: current.status, withdrawnRequestCount: openRequests.length },
      ip: ctx.ip,
    }, db);
    return mapProject(row);
  });
}

export async function deleteProject(ctx: ResearchContext, projectId: string, body: unknown) {
  return tenant(ctx, async (db) => {
    const current = await getProject(db, ctx, projectId, true);
    parseEmptyBody(body);
    const dependents = await oneRow<{ total: number }>(
      db,
      `SELECT (
         (SELECT count(*) FROM project_targets WHERE store_id = $1 AND project_id = $2)
         + (SELECT count(*) FROM project_agents WHERE store_id = $1 AND project_id = $2)
         + (SELECT count(*) FROM agent_requests WHERE store_id = $1 AND project_id = $2)
         + (SELECT count(*) FROM agent_annotations WHERE store_id = $1 AND project_id = $2)
       )::int AS total`,
      [ctx.storeId, current.id],
    );
    if ((dependents?.total ?? 0) > 0) throw conflict('Projeto com dependentes não pode ser excluído');
    try {
      await db.query('DELETE FROM projects WHERE store_id = $1 AND id = $2', [ctx.storeId, current.id]);
    } catch (e) {
      if ((e as { code?: string }).code === '23503') {
        throw conflict('Projeto com dependentes não pode ser excluído');
      }
      throw e;
    }
    await audit({
      actorId: ctx.userId,
      storeId: ctx.storeId,
      action: 'project.deleted',
      entityType: 'project',
      entityId: current.id,
      data: { fromStatus: current.status },
      ip: ctx.ip,
    }, db);
  });
}

export async function listTargets(ctx: ResearchContext, projectId: string, query: unknown) {
  return tenant(ctx, async (db) => {
    const project = await getProject(db, ctx, projectId);
    const q = targetListQuerySchema.parse(query ?? {});
    const params: unknown[] = [ctx.storeId, project.id];
    let where = 'store_id = $1 AND project_id = $2';
    if (q.enabled !== undefined) {
      params.push(q.enabled);
      where += ` AND enabled = $${params.length}`;
    }
    const total = await oneRow<{ total: number }>(
      db,
      `SELECT count(*)::int AS total FROM project_targets WHERE ${where}`,
      params,
    );
    const items = await rows<TargetRow>(
      db,
      `SELECT ${TARGET_COLUMNS} FROM project_targets WHERE ${where}
        ORDER BY created_at DESC, id DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, q.pageSize, (q.page - 1) * q.pageSize],
    );
    return pageResult(total?.total ?? 0, q.page, q.pageSize, items.map(mapTarget));
  });
}

function targetParams(ctx: ResearchContext, projectId: string, target: CanonicalTarget): unknown[] {
  return [
    ctx.storeId,
    projectId,
    ctx.userId,
    target.name,
    target.category,
    target.brandKey,
    target.modelKey,
    target.brand,
    target.model,
    target.versionKey,
    target.modelYearMin,
    target.modelYearMax,
    target.priceMinCents,
    target.priceMaxCents,
    target.mileageMin,
    target.mileageMax,
    target.fuel,
    target.transmission,
    target.state,
    target.city,
    target.sellerType,
    target.features,
    target.enabled,
    JSON.stringify(target.extra),
  ];
}

function isFingerprintConflict(e: unknown): boolean {
  const err = e as { code?: string; constraint?: string };
  return err.code === '23505' && (err.constraint?.includes('fingerprint') ?? false);
}

export async function createTarget(ctx: ResearchContext, projectId: string, body: unknown) {
  return tenant(ctx, async (db) => {
    // Escrita de alvo trava primeiro o projeto (ordem global e teto de 100 sob concorrência).
    const project = await getProject(db, ctx, projectId, true);
    const input = targetCreateSchema.parse(body ?? {});
    assertProjectWritable(project);
    const count = await oneRow<{ total: number }>(
      db,
      'SELECT count(*)::int AS total FROM project_targets WHERE store_id = $1 AND project_id = $2',
      [ctx.storeId, project.id],
    );
    if ((count?.total ?? 0) >= 100) throw conflict('Projeto já tem o máximo de 100 alvos');
    const target = await canonicalTarget(db, input);
    let row: TargetRow | null;
    try {
      row = await oneRow<TargetRow>(
        db,
        `INSERT INTO project_targets (
           store_id, project_id, created_by, name, category, brand_key, model_key, brand, model,
           version_key, model_year_min, model_year_max, price_min_cents, price_max_cents,
           mileage_min, mileage_max, fuel, transmission, state, city, seller_type, features,
           enabled, extra, fingerprint
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16,
           $17, $18, $19, $20, $21, $22, $23, $24::jsonb, repeat('0', 64)
         )
         RETURNING ${TARGET_COLUMNS}`,
        targetParams(ctx, project.id, target),
      );
    } catch (e) {
      if (isFingerprintConflict(e)) throw conflict('Já existe alvo com a mesma identidade lógica neste projeto');
      throw e;
    }
    if (!row) throw new Error('criação do alvo falhou');
    await audit({
      actorId: ctx.userId,
      storeId: ctx.storeId,
      action: 'project.target_created',
      entityType: 'project_target',
      entityId: row.id,
      data: { projectId: project.id, enabled: row.enabled },
      ip: ctx.ip,
    }, db);
    return mapTarget(row);
  });
}

export async function getTargetById(ctx: ResearchContext, projectId: string, targetId: string) {
  return tenant(ctx, async (db) => {
    await getProject(db, ctx, projectId);
    return mapTarget(await getTarget(db, ctx, projectId, targetId));
  });
}

function targetInputFromRow(row: TargetRow): TargetInput {
  return {
    name: row.name,
    category: row.category as 'car' | 'motorcycle',
    brandKey: row.brand_key,
    modelKey: row.model_key,
    versionKey: row.version_key,
    modelYearMin: row.model_year_min,
    modelYearMax: row.model_year_max,
    priceMinCents: row.price_min_cents,
    priceMaxCents: row.price_max_cents,
    mileageMin: row.mileage_min,
    mileageMax: row.mileage_max,
    fuel: row.fuel as TargetInput['fuel'],
    transmission: row.transmission as TargetInput['transmission'],
    state: row.state as TargetInput['state'],
    city: row.city,
    sellerType: row.seller_type as TargetInput['sellerType'],
    features: row.features,
    enabled: row.enabled,
    extra: row.extra,
  };
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function sameJson(a: unknown, b: unknown): boolean {
  return stableStringify(a) === stableStringify(b);
}

export async function updateTarget(
  ctx: ResearchContext,
  projectId: string,
  targetId: string,
  body: unknown,
) {
  return tenant(ctx, async (db) => {
    const project = await getProject(db, ctx, projectId, true);
    const current = await getTarget(db, ctx, project.id, targetId, true);
    const patch = targetPatchSchema.parse(body ?? {});
    assertProjectWritable(project);
    const merged = targetCreateSchema.parse({ ...targetInputFromRow(current), ...patch });
    const target = await canonicalTarget(db, merged);
    const currentCanonical: CanonicalTarget = {
      name: current.name,
      category: current.category ?? '',
      brandKey: current.brand_key,
      modelKey: current.model_key,
      brand: current.brand ?? current.brand_key,
      model: current.model ?? current.model_key,
      versionKey: current.version_key,
      modelYearMin: current.model_year_min,
      modelYearMax: current.model_year_max,
      priceMinCents: current.price_min_cents,
      priceMaxCents: current.price_max_cents,
      mileageMin: current.mileage_min,
      mileageMax: current.mileage_max,
      fuel: current.fuel,
      transmission: current.transmission,
      state: current.state,
      city: current.city,
      sellerType: current.seller_type,
      features: current.features,
      enabled: current.enabled,
      extra: current.extra,
    };
    const changedFields = (Object.keys(target) as (keyof CanonicalTarget)[])
      .filter((field) => !sameJson(target[field], currentCanonical[field]));
    if (changedFields.length === 0) return mapTarget(current);

    let row: TargetRow | null;
    try {
      row = await oneRow<TargetRow>(
        db,
        `UPDATE project_targets SET
           name = $4, category = $5, brand_key = $6, model_key = $7, brand = $8, model = $9,
           version_key = $10, model_year_min = $11, model_year_max = $12,
           price_min_cents = $13, price_max_cents = $14, mileage_min = $15, mileage_max = $16,
           fuel = $17, transmission = $18, state = $19, city = $20, seller_type = $21,
           features = $22, enabled = $23, extra = $24::jsonb, updated_at = now()
         WHERE store_id = $1 AND project_id = $2 AND id = $3
         RETURNING ${TARGET_COLUMNS}`,
        [
          ctx.storeId,
          project.id,
          current.id,
          target.name,
          target.category,
          target.brandKey,
          target.modelKey,
          target.brand,
          target.model,
          target.versionKey,
          target.modelYearMin,
          target.modelYearMax,
          target.priceMinCents,
          target.priceMaxCents,
          target.mileageMin,
          target.mileageMax,
          target.fuel,
          target.transmission,
          target.state,
          target.city,
          target.sellerType,
          target.features,
          target.enabled,
          JSON.stringify(target.extra),
        ],
      );
    } catch (e) {
      if (isFingerprintConflict(e)) throw conflict('Já existe alvo com a mesma identidade lógica neste projeto');
      throw e;
    }
    if (!row) throw notFound();
    await audit({
      actorId: ctx.userId,
      storeId: ctx.storeId,
      action: 'project.target_updated',
      entityType: 'project_target',
      entityId: row.id,
      data: { projectId: project.id, changedFields },
      ip: ctx.ip,
    }, db);
    return mapTarget(row);
  });
}

export async function deleteTarget(
  ctx: ResearchContext,
  projectId: string,
  targetId: string,
  body: unknown,
) {
  return tenant(ctx, async (db) => {
    const project = await getProject(db, ctx, projectId, true);
    const current = await getTarget(db, ctx, project.id, targetId, true);
    parseEmptyBody(body);
    assertProjectWritable(project);
    await db.query(
      'DELETE FROM project_targets WHERE store_id = $1 AND project_id = $2 AND id = $3',
      [ctx.storeId, project.id, current.id],
    );
    await audit({
      actorId: ctx.userId,
      storeId: ctx.storeId,
      action: 'project.target_deleted',
      entityType: 'project_target',
      entityId: current.id,
      data: { projectId: project.id },
      ip: ctx.ip,
    }, db);
  });
}


/** Catálogo estático: não acessa tabela B1 nem depende da credencial de runtime. */
export function listAgentTools(query: unknown) {
  emptyBodySchema.parse(query ?? {});
  return { items: AGENT_TOOLS.map((name) => ({ name, mode: 'catalog_only' as const })) };
}

export async function listAgents(ctx: ResearchContext, projectId: string, query: unknown) {
  return tenant(ctx, async (db) => {
    const project = await getProject(db, ctx, projectId);
    const q = agentListQuerySchema.parse(query ?? {});
    const params: unknown[] = [ctx.storeId, project.id];
    let where = 'store_id = $1 AND project_id = $2';
    if (q.status) {
      params.push(q.status);
      where += ` AND status = $${params.length}`;
    }
    const total = await oneRow<{ total: number }>(
      db,
      `SELECT count(*)::int AS total FROM project_agents WHERE ${where}`,
      params,
    );
    const items = await rows<AgentRow>(
      db,
      `SELECT ${AGENT_COLUMNS} FROM project_agents WHERE ${where}
        ORDER BY created_at DESC, id DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, q.pageSize, (q.page - 1) * q.pageSize],
    );
    return pageResult(total?.total ?? 0, q.page, q.pageSize, items.map(mapAgent));
  });
}

export async function createAgent(ctx: ResearchContext, projectId: string, body: unknown) {
  return tenant(ctx, async (db) => {
    // Escrita de agente trava primeiro o projeto (ordem global projeto -> agente).
    const project = await getProject(db, ctx, projectId, true);
    const input = agentCreateSchema.parse(body ?? {});
    assertProjectWritable(project);
    const row = await oneRow<AgentRow>(
      db,
      `INSERT INTO project_agents (
         store_id, project_id, type, status, objective, tools, limits, created_by
       ) VALUES ($1, $2, 'research', 'draft', $3, $4::jsonb, $5::jsonb, $6)
       RETURNING ${AGENT_COLUMNS}`,
      [
        ctx.storeId,
        project.id,
        input.objective,
        JSON.stringify(input.tools),
        JSON.stringify(input.limits),
        ctx.userId,
      ],
    );
    if (!row) throw new Error('criação do agente falhou');
    await audit({
      actorId: ctx.userId,
      storeId: ctx.storeId,
      action: 'agent.created',
      entityType: 'project_agent',
      entityId: row.id,
      data: {
        projectId: project.id,
        type: row.type,
        status: row.status,
        toolCount: row.tools.length,
      },
      ip: ctx.ip,
    }, db);
    return mapAgent(row);
  });
}

export async function getAgentById(ctx: ResearchContext, projectId: string, agentId: string) {
  return tenant(ctx, async (db) => {
    const project = await getProject(db, ctx, projectId);
    return mapAgent(await getAgent(db, ctx, project.id, agentId));
  });
}

export async function updateAgent(
  ctx: ResearchContext,
  projectId: string,
  agentId: string,
  body: unknown,
) {
  return tenant(ctx, async (db) => {
    const project = await getProject(db, ctx, projectId, true);
    const current = await getAgent(db, ctx, project.id, agentId, true);
    const input = agentPatchSchema.parse(body ?? {});
    assertProjectWritable(project);
    if (current.status === 'archived') throw conflict('Agente arquivado é terminal e imutável');

    const next = {
      objective: input.objective ?? current.objective,
      tools: input.tools ?? current.tools,
      limits: input.limits ?? current.limits,
    };
    const changedFields = (['objective', 'tools', 'limits'] as const)
      .filter((field) => !sameJson(next[field], current[field]));
    if (changedFields.length === 0) return mapAgent(current);

    const row = await oneRow<AgentRow>(
      db,
      `UPDATE project_agents
          SET objective = $4, tools = $5::jsonb, limits = $6::jsonb, updated_at = now()
        WHERE store_id = $1 AND project_id = $2 AND id = $3
        RETURNING ${AGENT_COLUMNS}`,
      [
        ctx.storeId,
        project.id,
        current.id,
        next.objective,
        JSON.stringify(next.tools),
        JSON.stringify(next.limits),
      ],
    );
    if (!row) throw notFound();
    await audit({
      actorId: ctx.userId,
      storeId: ctx.storeId,
      action: 'agent.updated',
      entityType: 'project_agent',
      entityId: row.id,
      data: {
        projectId: project.id,
        changedFields,
        ...(changedFields.includes('tools') ? { toolCount: row.tools.length } : {}),
      },
      ip: ctx.ip,
    }, db);
    return mapAgent(row);
  });
}

export async function pauseAgent(
  ctx: ResearchContext,
  projectId: string,
  agentId: string,
  body: unknown,
) {
  return tenant(ctx, async (db) => {
    const project = await getProject(db, ctx, projectId, true);
    const current = await getAgent(db, ctx, project.id, agentId, true);
    parseEmptyBody(body);
    assertProjectWritable(project);
    if (current.status === 'paused') return mapAgent(current);
    if (current.status !== 'active') throw conflict('Somente agente ativo pode ser pausado');

    const row = await oneRow<AgentRow>(
      db,
      `UPDATE project_agents SET status = 'paused', updated_at = now()
        WHERE store_id = $1 AND project_id = $2 AND id = $3
        RETURNING ${AGENT_COLUMNS}`,
      [ctx.storeId, project.id, current.id],
    );
    if (!row) throw notFound();
    await audit({
      actorId: ctx.userId,
      storeId: ctx.storeId,
      action: 'agent.paused',
      entityType: 'project_agent',
      entityId: row.id,
      data: { projectId: project.id, fromStatus: current.status, toStatus: row.status },
      ip: ctx.ip,
    }, db);
    return mapAgent(row);
  });
}

export async function resumeAgent(
  ctx: ResearchContext,
  projectId: string,
  agentId: string,
  body: unknown,
) {
  return tenant(ctx, async (db) => {
    const project = await getProject(db, ctx, projectId, true);
    const current = await getAgent(db, ctx, project.id, agentId, true);
    parseEmptyBody(body);
    assertProjectWritable(project);
    if (current.status === 'active') return mapAgent(current);
    if (current.status === 'archived') throw conflict('Agente arquivado é terminal e imutável');

    const row = await oneRow<AgentRow>(
      db,
      `UPDATE project_agents SET status = 'active', updated_at = now()
        WHERE store_id = $1 AND project_id = $2 AND id = $3
        RETURNING ${AGENT_COLUMNS}`,
      [ctx.storeId, project.id, current.id],
    );
    if (!row) throw notFound();
    await audit({
      actorId: ctx.userId,
      storeId: ctx.storeId,
      action: 'agent.resumed',
      entityType: 'project_agent',
      entityId: row.id,
      data: { projectId: project.id, fromStatus: current.status, toStatus: row.status },
      ip: ctx.ip,
    }, db);
    return mapAgent(row);
  });
}

export async function archiveAgent(
  ctx: ResearchContext,
  projectId: string,
  agentId: string,
  body: unknown,
) {
  return tenant(ctx, async (db) => {
    const project = await getProject(db, ctx, projectId, true);
    const current = await getAgent(db, ctx, project.id, agentId, true);
    parseEmptyBody(body);
    if (current.status === 'archived') return mapAgent(current);

    // Projeto arquivado não bloqueia concluir o arquivamento do agente: os pedidos
    // abertos já foram retirados no arquivamento do projeto; qualquer aberto restante
    // é retirado aqui, com os eventos correspondentes, antes de agent.archived.
    const openRequests = await rows<{ id: string; status: string }>(
      db,
      `SELECT id, status FROM agent_requests
        WHERE store_id = $1 AND project_id = $2 AND agent_id = $3
          AND status IN ('requested', 'recorded')
        ORDER BY id FOR UPDATE`,
      [ctx.storeId, project.id, current.id],
    );
    for (const request of openRequests) {
      await db.query(
        `UPDATE agent_requests SET status = 'withdrawn', updated_at = now()
          WHERE store_id = $1 AND project_id = $2 AND agent_id = $3 AND id = $4`,
        [ctx.storeId, project.id, current.id, request.id],
      );
      await audit({
        actorId: ctx.userId,
        storeId: ctx.storeId,
        action: 'agent.request_withdrawn',
        entityType: 'agent_request',
        entityId: request.id,
        data: {
          projectId: project.id,
          agentId: current.id,
          fromStatus: request.status,
          toStatus: 'withdrawn',
          reasonCode: 'agent_archived',
        },
        ip: ctx.ip,
      }, db);
    }

    const row = await oneRow<AgentRow>(
      db,
      `UPDATE project_agents SET status = 'archived', updated_at = now()
        WHERE store_id = $1 AND project_id = $2 AND id = $3
        RETURNING ${AGENT_COLUMNS}`,
      [ctx.storeId, project.id, current.id],
    );
    if (!row) throw notFound();
    await audit({
      actorId: ctx.userId,
      storeId: ctx.storeId,
      action: 'agent.archived',
      entityType: 'project_agent',
      entityId: row.id,
      data: {
        projectId: project.id,
        fromStatus: current.status,
        withdrawnRequestCount: openRequests.length,
      },
      ip: ctx.ip,
    }, db);
    return mapAgent(row);
  });
}
