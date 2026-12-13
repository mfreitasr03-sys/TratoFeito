import { ApiError, api } from './api';

export {
  RESEARCH_MENU_VISIBLE,
  RESEARCH_NAV_ITEM,
  researchNavItems,
  type ResearchNavItem,
} from './research-navigation';

/**
 * Fundação da interface B1 (D8, fatia 0): cliente tipado, papéis, paginação
 * e mapa de erros. A rota direta continua atrás de autenticação/ambiente de
 * lojista e mostra o estado real da API, inclusive 503 antes do A-HOM.
 * Nada aqui autoriza exposição.
 */

export type StoreRole = 'seller' | 'manager' | 'owner';
export type ResearchProjectStatus = 'draft' | 'active' | 'paused' | 'archived';
export type ResearchAgentStatus = 'draft' | 'active' | 'paused' | 'archived';
export type ResearchRequestStatus = 'requested' | 'recorded' | 'withdrawn' | 'rejected';
export type ResearchAnnotationKind = 'note' | 'reference';
export type ResearchToolName =
  | 'radar.indicator'
  | 'radar.compare'
  | 'radar.deep_analysis'
  | 'inventory.read'
  | 'leads.read'
  | 'leads.classify'
  | 'chat.assist_read'
  | 'credits.read';

export interface ResearchPage<T> {
  total: number;
  page: number;
  pageSize: number;
  items: T[];
}

export interface ResearchPageParams {
  page?: number;
  pageSize?: number;
}

export interface ResearchProject {
  id: string;
  storeId: string;
  name: string;
  description: string | null;
  status: ResearchProjectStatus;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface ResearchTarget {
  id: string;
  storeId: string;
  projectId: string;
  name: string;
  category: 'car' | 'motorcycle' | null;
  brandKey: string;
  modelKey: string;
  brand: string | null;
  model: string | null;
  versionKey: string | null;
  modelYearMin: number | null;
  modelYearMax: number | null;
  priceMinCents: number | null;
  priceMaxCents: number | null;
  mileageMin: number | null;
  mileageMax: number | null;
  fuel: 'gasoline' | 'ethanol' | 'flex' | 'diesel' | 'electric' | 'hybrid' | null;
  transmission: 'manual' | 'automatic' | 'cvt' | 'automated' | null;
  state: string | null;
  city: string | null;
  sellerType: 'dealer' | 'private' | 'unknown' | null;
  features: string[];
  enabled: boolean;
  extra: Record<string, unknown>;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface ResearchAgentLimits {
  requestsPerDay?: number;
  planStepsPerRequest?: number;
  annotationsPerRequest?: number;
}

export interface ResearchAgent {
  id: string;
  storeId: string;
  projectId: string;
  type: 'research';
  status: ResearchAgentStatus;
  objective: string;
  tools: ResearchToolName[];
  limits: ResearchAgentLimits;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface ResearchAgentTool {
  name: ResearchToolName;
  mode: 'catalog_only';
}

export interface ResearchPlanStep {
  seq: number;
  tool: ResearchToolName;
  inputRef: string;
}

export interface ResearchTargetSnapshot {
  targetId: string;
  name: string;
  enabled: boolean;
  category: ResearchTarget['category'];
  brandKey: string;
  modelKey: string;
  versionKey: string | null;
  modelYearMin: number | null;
  modelYearMax: number | null;
  priceMinCents: number | null;
  priceMaxCents: number | null;
  mileageMin: number | null;
  mileageMax: number | null;
  fuel: ResearchTarget['fuel'];
  transmission: ResearchTarget['transmission'];
  state: string | null;
  city: string | null;
  sellerType: ResearchTarget['sellerType'];
  features: string[];
}

export interface ResearchRequest {
  id: string;
  storeId: string;
  projectId: string;
  agentId: string;
  status: ResearchRequestStatus;
  trigger: 'manual';
  plan: ResearchPlanStep[];
  targetSnapshot: ResearchTargetSnapshot[];
  idempotencyKey: string;
  requestedBy: string;
  createdAt: string;
  updatedAt: string;
}

export type ResearchAnnotationPayload =
  | { text: string }
  | {
      referenceType: 'project' | 'target' | 'agent' | 'request';
      referenceId: string;
      label?: string;
    };

export interface ResearchAnnotation {
  id: string;
  storeId: string;
  projectId: string;
  agentId: string;
  requestId: string;
  kind: ResearchAnnotationKind;
  source: 'manual';
  payload: ResearchAnnotationPayload;
  createdBy: string;
  createdAt: string;
}

export interface CreateResearchProjectInput {
  name: string;
  description?: string | null;
}

export interface UpdateResearchProjectInput {
  name?: string;
  description?: string | null;
  status?: Exclude<ResearchProjectStatus, 'archived'>;
}

export interface CreateResearchTargetInput {
  name: string;
  category: 'car' | 'motorcycle';
  brandKey: string;
  modelKey: string;
  versionKey?: string | null;
  modelYearMin?: number | null;
  modelYearMax?: number | null;
  priceMinCents?: number | null;
  priceMaxCents?: number | null;
  mileageMin?: number | null;
  mileageMax?: number | null;
  fuel?: ResearchTarget['fuel'];
  transmission?: ResearchTarget['transmission'];
  state?: string | null;
  city?: string | null;
  sellerType?: ResearchTarget['sellerType'];
  features?: string[];
  enabled?: boolean;
  // I4: a UI não envia nem exibe `extra` nesta fase (padrão `{}` no servidor).
}

export type UpdateResearchTargetInput = Partial<CreateResearchTargetInput>;

export interface CreateResearchAgentInput {
  objective: string;
  tools?: ResearchToolName[];
  limits?: ResearchAgentLimits;
}

export type UpdateResearchAgentInput = Partial<CreateResearchAgentInput>;

export interface CreateResearchRequestInput {
  idempotencyKey: string;
  plan: ResearchPlanStep[];
}

export type CreateResearchAnnotationInput =
  | { kind: 'note'; text: string }
  | {
      kind: 'reference';
      referenceType: 'project' | 'target' | 'agent' | 'request';
      referenceId: string;
      label?: string | null;
    };

export type ResearchRejectionReason =
  | 'project_not_active'
  | 'project_archived'
  | 'agent_not_active'
  | 'agent_archived'
  | 'tool_not_enabled'
  | 'reference_not_available';

export const RESEARCH_PROJECT_STATUS_LABEL: Record<ResearchProjectStatus, string> = {
  draft: 'Rascunho',
  active: 'Ativo',
  paused: 'Pausado',
  archived: 'Arquivado',
};

export const RESEARCH_AGENT_STATUS_LABEL: Record<ResearchAgentStatus, string> = {
  draft: 'Rascunho',
  active: 'Ativo',
  paused: 'Pausado',
  archived: 'Arquivado',
};

export const RESEARCH_REQUEST_STATUS_LABEL: Record<ResearchRequestStatus, string> = {
  requested: 'Registrado (aguardando)',
  recorded: 'Confirmado no registro',
  withdrawn: 'Retirado',
  rejected: 'Rejeitado',
};

export const RESEARCH_REJECTION_LABEL: Record<ResearchRejectionReason, string> = {
  project_not_active: 'O projeto não está ativo.',
  project_archived: 'O projeto está arquivado.',
  agent_not_active: 'O agente de pesquisa não está ativo.',
  agent_archived: 'O agente de pesquisa está arquivado.',
  tool_not_enabled: 'Uma ferramenta do plano não está habilitada neste agente de pesquisa.',
  reference_not_available: 'Uma referência do plano não está disponível neste projeto.',
};

const ROLE_RANK: Record<StoreRole, number> = { seller: 1, manager: 2, owner: 3 };

/** D2 na UI. Esconder ação não substitui a autorização do servidor. */
export function researchRoleAllows(
  role: StoreRole | null | undefined,
  minimum: StoreRole,
): boolean {
  return !!role && ROLE_RANK[role] >= ROLE_RANK[minimum];
}

export const canReadResearch = (role: StoreRole | null | undefined) =>
  researchRoleAllows(role, 'seller');
export const canWriteResearch = (role: StoreRole | null | undefined) =>
  researchRoleAllows(role, 'manager');
export const canAdminResearch = (role: StoreRole | null | undefined) =>
  researchRoleAllows(role, 'owner');

function positiveInt(value: number | undefined, fallback: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(1, Math.trunc(value)));
}

/** Paginação do contrato: padrão 20, máximo 100; página máxima 1.000.000. */
export function researchPageParams(params: ResearchPageParams = {}): Required<ResearchPageParams> {
  return {
    page: positiveInt(params.page, 1, 1_000_000),
    pageSize: positiveInt(params.pageSize, 20, 100),
  };
}

export type ResearchErrorKind =
  | 'validation'
  | 'unauthorized'
  | 'forbidden'
  | 'not-found'
  | 'conflict'
  | 'too-large'
  | 'business-rejection'
  | 'rate-limited'
  | 'unavailable'
  | 'transient'
  | 'unknown';

export interface ResearchErrorPresentation {
  kind: ResearchErrorKind;
  title: string;
  message: string;
  retryable: boolean;
  fieldErrors: Record<string, string[]>;
  /** Código estável do servidor (ex.: limit_exceeded), quando houver. */
  code?: string;
  reasonCode?: ResearchRejectionReason;
  request?: ResearchRequest;
}

function fieldErrorsFrom(details: unknown): Record<string, string[]> {
  if (!details || typeof details !== 'object' || Array.isArray(details)) return {};
  const out: Record<string, string[]> = {};
  for (const [field, value] of Object.entries(details as Record<string, unknown>)) {
    if (Array.isArray(value)) {
      const messages = value.filter((item): item is string => typeof item === 'string');
      if (messages.length) out[field] = messages;
    } else if (typeof value === 'string') {
      out[field] = [value];
    }
  }
  return out;
}

function rejectionReason(details: unknown): ResearchRejectionReason | undefined {
  if (!details || typeof details !== 'object') return undefined;
  const reason = (details as { reasonCode?: unknown }).reasonCode;
  return typeof reason === 'string' && reason in RESEARCH_REJECTION_LABEL
    ? (reason as ResearchRejectionReason)
    : undefined;
}

function rejectedRequest(error: ApiError): ResearchRequest | undefined {
  const data = error.data as { request?: ResearchRequest } | undefined;
  return data?.request;
}

/**
 * Mapa único de erros da área. 403/404 são genéricos para não revelar
 * existência em outra loja; 503 é estado esperado antes do A-HOM.
 */
export function researchErrorPresentation(error: unknown): ResearchErrorPresentation {
  const emptyFields: Record<string, string[]> = {};
  if (!(error instanceof ApiError)) {
    return {
      kind: 'transient',
      title: 'Falha de conexão',
      message: 'Não foi possível concluir agora. Verifique a conexão e tente novamente.',
      retryable: true,
      fieldErrors: emptyFields,
    };
  }

  const fieldErrors = fieldErrorsFrom(error.details);
  switch (error.status) {
    case 400:
      return {
        kind: 'validation',
        title: 'Revise os dados',
        message: Object.keys(fieldErrors).length
          ? 'Alguns campos precisam de correção.'
          : error.message || 'Os dados enviados não são válidos.',
        retryable: false,
        fieldErrors,
      };
    case 401:
      // Nº 39: refresh transitório preserva a sessão; não é expiração.
      if (error.code === 'session_refresh_transient') {
        return {
          kind: 'transient',
          title: 'Sessão preservada',
          message: 'A sessão não pôde ser renovada agora, mas continua válida. Tente novamente em instantes.',
          retryable: true,
          fieldErrors: emptyFields,
        };
      }
      return {
        kind: 'unauthorized',
        title: 'Sessão expirada',
        message: 'Entre novamente para continuar.',
        retryable: false,
        fieldErrors: emptyFields,
      };
    case 403:
      return {
        kind: 'forbidden',
        title: 'Sem permissão',
        message: 'Você não tem permissão para esta ação nesta loja.',
        retryable: false,
        fieldErrors: emptyFields,
      };
    case 404:
      return {
        kind: 'not-found',
        title: 'Não encontrado',
        message: 'O item procurado não foi encontrado.',
        retryable: false,
        fieldErrors: emptyFields,
      };
    case 409: {
      let message = error.message || 'O estado atual não permite esta ação.';
      if (error.code === 'limit_exceeded') {
        const details = error.details as { resource?: unknown; limit?: unknown } | undefined;
        message = typeof details?.limit === 'number'
          ? `Limite de ${String(details.resource ?? 'registros')} atingido (${details.limit}).`
          : 'Limite de criação atingido.';
      } else if (error.code === 'idempotency_conflict') {
        message = 'Este envio já foi registrado com conteúdo diferente. Recarregue a lista antes de tentar outro pedido.';
      }
      return {
        kind: 'conflict',
        title: 'Conflito de estado',
        message,
        retryable: false,
        fieldErrors: emptyFields,
        code: error.code,
      };
    }
    case 413:
      return {
        kind: 'too-large',
        title: 'Conteúdo grande demais',
        message: 'Reduza o conteúdo enviado e tente novamente.',
        retryable: false,
        fieldErrors: emptyFields,
      };
    case 422: {
      const reasonCode = rejectionReason(error.details);
      return {
        kind: 'business-rejection',
        title: 'Pedido rejeitado',
        message: reasonCode ? RESEARCH_REJECTION_LABEL[reasonCode] : 'O pedido foi rejeitado pelas regras atuais.',
        retryable: false,
        fieldErrors: emptyFields,
        reasonCode,
        request: rejectedRequest(error),
      };
    }
    case 429:
      return {
        kind: 'rate-limited',
        title: 'Muitas requisições',
        message: 'Aguarde um pouco e tente novamente.',
        retryable: true,
        fieldErrors: emptyFields,
      };
    case 503:
      return {
        kind: 'unavailable',
        title: 'Projetos de pesquisa indisponíveis',
        message: 'Projetos de pesquisa indisponíveis neste ambiente no momento.',
        retryable: true,
        fieldErrors: emptyFields,
      };
    default:
      if (error.status >= 500) {
        return {
          kind: 'transient',
          title: 'Falha temporária',
          message: 'Algo falhou agora. Tente novamente em instantes.',
          retryable: true,
          fieldErrors: emptyFields,
        };
      }
      return {
        kind: 'unknown',
        title: 'Algo deu errado',
        message: 'Não foi possível concluir a ação.',
        retryable: false,
        fieldErrors: emptyFields,
      };
  }
}

export class ResearchRequestRejectedError extends ApiError {
  constructor(
    message: string,
    public reasonCode: ResearchRejectionReason | undefined,
    public request: ResearchRequest | undefined,
    details?: unknown,
    data?: unknown,
  ) {
    super(422, message, 'request_rejected', details, data);
    this.name = 'ResearchRequestRejectedError';
  }
}

const seg = (value: string) => encodeURIComponent(value);
const projectPath = (projectId: string) => `/research/projects/${seg(projectId)}`;
const targetPath = (projectId: string, targetId: string) =>
  `${projectPath(projectId)}/targets/${seg(targetId)}`;
const agentPath = (projectId: string, agentId: string) =>
  `${projectPath(projectId)}/agents/${seg(agentId)}`;
const requestPath = (projectId: string, agentId: string, requestId: string) =>
  `${agentPath(projectId, agentId)}/requests/${seg(requestId)}`;
const annotationPath = (
  projectId: string,
  agentId: string,
  requestId: string,
  annotationId: string,
) => `${requestPath(projectId, agentId, requestId)}/annotations/${seg(annotationId)}`;

/**
 * Cliente tipado do contrato `/research/*`. O `X-Store-Id` continua sendo
 * responsabilidade da fonte única em `api.ts`; nenhum método aceita loja,
 * autor ou ator no corpo.
 */
export const researchApi = {
  listAgentTools: () => api<{ items: ResearchAgentTool[] }>('/research/agent-tools'),

  listProjects: (
    params: ResearchPageParams & { status?: ResearchProjectStatus } = {},
  ) => api<ResearchPage<ResearchProject>>('/research/projects', {
    query: { ...researchPageParams(params), status: params.status },
  }),
  createProject: (input: CreateResearchProjectInput) =>
    api<{ project: ResearchProject }>('/research/projects', { body: input })
      .then((data) => data.project),
  getProject: (projectId: string) =>
    api<{ project: ResearchProject }>(projectPath(projectId)).then((data) => data.project),
  updateProject: (projectId: string, input: UpdateResearchProjectInput) =>
    api<{ project: ResearchProject }>(projectPath(projectId), { method: 'PATCH', body: input })
      .then((data) => data.project),
  archiveProject: (projectId: string) =>
    api<{ project: ResearchProject }>(`${projectPath(projectId)}/archive`, { body: {} })
      .then((data) => data.project),
  deleteProject: (projectId: string) =>
    api<void>(projectPath(projectId), { method: 'DELETE', body: {} }),

  listTargets: (
    projectId: string,
    params: ResearchPageParams & { enabled?: boolean } = {},
  ) => api<ResearchPage<ResearchTarget>>(`${projectPath(projectId)}/targets`, {
    query: { ...researchPageParams(params), enabled: params.enabled },
  }),
  createTarget: (projectId: string, input: CreateResearchTargetInput) =>
    api<{ target: ResearchTarget }>(`${projectPath(projectId)}/targets`, { body: input })
      .then((data) => data.target),
  getTarget: (projectId: string, targetId: string) =>
    api<{ target: ResearchTarget }>(targetPath(projectId, targetId)).then((data) => data.target),
  updateTarget: (projectId: string, targetId: string, input: UpdateResearchTargetInput) =>
    api<{ target: ResearchTarget }>(targetPath(projectId, targetId), {
      method: 'PATCH',
      body: input,
    }).then((data) => data.target),
  deleteTarget: (projectId: string, targetId: string) =>
    api<void>(targetPath(projectId, targetId), { method: 'DELETE', body: {} }),

  listAgents: (
    projectId: string,
    params: ResearchPageParams & { status?: ResearchAgentStatus } = {},
  ) => api<ResearchPage<ResearchAgent>>(`${projectPath(projectId)}/agents`, {
    query: { ...researchPageParams(params), status: params.status },
  }),
  createAgent: (projectId: string, input: CreateResearchAgentInput) =>
    api<{ agent: ResearchAgent }>(`${projectPath(projectId)}/agents`, { body: input })
      .then((data) => data.agent),
  getAgent: (projectId: string, agentId: string) =>
    api<{ agent: ResearchAgent }>(agentPath(projectId, agentId)).then((data) => data.agent),
  updateAgent: (projectId: string, agentId: string, input: UpdateResearchAgentInput) =>
    api<{ agent: ResearchAgent }>(agentPath(projectId, agentId), {
      method: 'PATCH',
      body: input,
    }).then((data) => data.agent),
  pauseAgent: (projectId: string, agentId: string) =>
    api<{ agent: ResearchAgent }>(`${agentPath(projectId, agentId)}/pause`, { body: {} })
      .then((data) => data.agent),
  resumeAgent: (projectId: string, agentId: string) =>
    api<{ agent: ResearchAgent }>(`${agentPath(projectId, agentId)}/resume`, { body: {} })
      .then((data) => data.agent),
  archiveAgent: (projectId: string, agentId: string) =>
    api<{ agent: ResearchAgent }>(`${agentPath(projectId, agentId)}/archive`, { body: {} })
      .then((data) => data.agent),

  listRequests: (
    projectId: string,
    agentId: string,
    params: ResearchPageParams & { status?: ResearchRequestStatus } = {},
  ) => api<ResearchPage<ResearchRequest>>(`${agentPath(projectId, agentId)}/requests`, {
    query: { ...researchPageParams(params), status: params.status },
  }),
  createRequest: async (
    projectId: string,
    agentId: string,
    input: CreateResearchRequestInput,
  ): Promise<ResearchRequest> => {
    try {
      const data = await api<{ request: ResearchRequest }>(
        `${agentPath(projectId, agentId)}/requests`,
        { body: input },
      );
      return data.request;
    } catch (error) {
      if (error instanceof ApiError && error.status === 422 && error.code === 'request_rejected') {
        throw new ResearchRequestRejectedError(
          error.message,
          rejectionReason(error.details),
          rejectedRequest(error),
          error.details,
          error.data,
        );
      }
      throw error;
    }
  },
  getRequest: (projectId: string, agentId: string, requestId: string) =>
    api<{ request: ResearchRequest }>(requestPath(projectId, agentId, requestId))
      .then((data) => data.request),
  recordRequest: (projectId: string, agentId: string, requestId: string) =>
    api<{ request: ResearchRequest }>(
      `${requestPath(projectId, agentId, requestId)}/record`,
      { body: {} },
    ).then((data) => data.request),
  withdrawRequest: (projectId: string, agentId: string, requestId: string) =>
    api<{ request: ResearchRequest }>(
      `${requestPath(projectId, agentId, requestId)}/withdraw`,
      { body: {} },
    ).then((data) => data.request),

  listAnnotations: (
    projectId: string,
    agentId: string,
    requestId: string,
    params: ResearchPageParams & { kind?: ResearchAnnotationKind } = {},
  ) => api<ResearchPage<ResearchAnnotation>>(
    `${requestPath(projectId, agentId, requestId)}/annotations`,
    { query: { ...researchPageParams(params), kind: params.kind } },
  ),
  createAnnotation: (
    projectId: string,
    agentId: string,
    requestId: string,
    input: CreateResearchAnnotationInput,
  ) => api<{ annotation: ResearchAnnotation }>(
    `${requestPath(projectId, agentId, requestId)}/annotations`,
    { body: input },
  ).then((data) => data.annotation),
  getAnnotation: (
    projectId: string,
    agentId: string,
    requestId: string,
    annotationId: string,
  ) => api<{ annotation: ResearchAnnotation }>(
    annotationPath(projectId, agentId, requestId, annotationId),
  ).then((data) => data.annotation),
};
