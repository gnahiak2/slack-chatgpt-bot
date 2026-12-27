import type { z } from 'zod';

export type Effort = 'low' | 'medium' | 'high' | 'xhigh';

export type Credential =
  | { kind: 'api_key'; apiKey: string }
  | { kind: 'chatgpt' };

export type PlanStep = {
  text: string;
  status: 'pending' | 'active' | 'done';
};

export type AgentEvent =
  | { type: 'session'; sessionId: string }
  | { type: 'status'; text: string }
  | { type: 'text_delta'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'plan'; steps: PlanStep[] }
  | { type: 'tool_start'; id: string; parentId?: string; name: string; label: string }
  | { type: 'tool_end'; id: string; ok: boolean; detail?: string }
  | {
      type: 'usage';
      inputTokens: number;
      cachedInputTokens: number;
      outputTokens: number;
    }
  | { type: 'done'; finalText: string }
  | {
      type: 'error';
      code: 'auth' | 'rate_limit' | 'context' | 'cancelled' | 'backend';
      message: string;
    };

export type ToolContext = {
  runId: string;
  userId: string;
  teamId: string;
  channelId: string;
  threadTs: string;
  messageTs: string;
  isDm: boolean;
  scheduled: boolean;
  signal: AbortSignal;
};

export type ToolResult = {
  text: string;
  isError?: boolean;
};

export type ToolDef = {
  name: string;
  description: string;
  input: z.ZodObject<z.ZodRawShape>;
  /** When set, advertised to the model instead of the zod schema. */
  inputJsonSchema?: Record<string, unknown>;
  readOnly: boolean;
  run(input: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult>;
};

export type ModelProviderAccess = {
  baseUrl: string;
  token: string;
};

export type ApprovalRequest = {
  title: string;
  server?: string;
  tool: string;
  args: unknown;
  readOnlyHint?: boolean;
};

export type RunRequest = {
  ctx: ToolContext;
  prompt: string;
  instructions: string;
  /** Absolute paths to image attachments. */
  images: string[];
  model?: string;
  effort?: Effort;
  resume?: string;
  fork?: boolean;
  cwd: string;
  codexHome: string;
  uid?: number;
  gid?: number;
  provider: ModelProviderAccess;
  tools: ToolDef[];
  approve(request: ApprovalRequest): Promise<boolean>;
};

export type ListModelsRequest = {
  provider: ModelProviderAccess;
  codexHome: string;
  uid?: number;
  gid?: number;
};

export type ClassifyRequest = {
  text: string;
  provider: ModelProviderAccess;
  codexHome: string;
  uid?: number;
  gid?: number;
};

export type ModelInfo = {
  id: string;
  label: string;
  efforts: Effort[];
  isDefault: boolean;
};

export type AgentBackend = {
  run(req: RunRequest, signal: AbortSignal): AsyncIterable<AgentEvent>;
  listModels(req: ListModelsRequest): Promise<ModelInfo[]>;
  classify(req: ClassifyRequest): Promise<string>;
};
