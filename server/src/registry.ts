import { zodToJsonSchema } from 'zod-to-json-schema';
import type { Event, Prisma } from './generated/prisma/client.js';
import type { AppendEventInput } from './db/events.js';

type Schema = Parameters<typeof zodToJsonSchema>[0];
type InvalidParse = Extract<ReturnType<Schema['safeParse']>, { success: false }>;
export type ActionIssue = InvalidParse['error']['issues'][number];

export class ActionError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409 | 415 | 413 | 429 | 500 | 502 | 503 | 504, readonly code: string, message: string) {
    super(message);
  }
}

// Return this from a direct action to commit its writes before reporting a conflict.
export class CommittedActionConflict extends ActionError {
  constructor(code: string, message: string, readonly details: Prisma.InputJsonObject) {
    super(409, code, message);
  }
}

export type ActionContext = {
  tx: Prisma.TransactionClient;
  deviceId: string;
  actor: 'user' | 'ai' | 'connector' | 'scheduler';
  runtimeToken?: string;
};

type ExternalActionContext = Omit<ActionContext, 'tx'> & { approvalId: string };
// Runtime read actions need the actor so audited reads (workspace.exec) can record who ran them.
type RuntimeActionContext = Pick<ActionContext, 'deviceId' | 'actor'> & { signal: AbortSignal };
type RuntimeWriteContext = Omit<ActionContext, 'tx' | 'runtimeToken'>;
type RuntimeWriteCheckContext = Pick<RuntimeWriteContext, 'deviceId' | 'actor'> & { signal?: AbortSignal };
export type RuntimeWriteResult = { data: Prisma.InputJsonObject; event: AppendEventInput };

type UndoDefinition = {
  eventKind: string;
  run(event: Readonly<Event>, ctx: ActionContext): Promise<boolean>;
};

type ActionDefinition<S extends Schema> = {
  name: `${string}.${string}`;
  description: string;
  params: S;
  validate?(input: S['_output']): readonly ActionIssue[];
  internal?: true;
  humanOnly?: true;
  undoReason?: string;
} & (
  | {
      mode: 'cloud';
      effects: 'local';
      tier: 'read' | 'write' | 'destructive';
      run(input: S['_output'], ctx: ActionContext): Promise<Prisma.InputJsonValue | CommittedActionConflict>;
      undo?: UndoDefinition;
    }
  | {
      mode: 'cloud';
      effects: 'external';
      tier: 'destructive' | 'external';
      run(input: S['_output'], ctx: ExternalActionContext): Promise<Prisma.InputJsonValue>;
      undo?: never;
    }
  | {
      mode: 'runtime';
      effects: 'runtime';
      tier: 'write';
      check(input: S['_output'], ctx: RuntimeWriteCheckContext): Promise<unknown>;
      run(input: S['_output'], ctx: RuntimeWriteContext): Promise<RuntimeWriteResult>;
      undo?: never;
    }
  | {
      mode: 'cloud';
      effects: 'runtime';
      tier: 'read';
      run(input: S['_output'], ctx: RuntimeActionContext): Promise<Prisma.InputJsonValue>;
      undo?: never;
    }
  | {
      mode: 'runtime';
      effects: 'runtime';
      tier: 'read';
      run(input: S['_output'], ctx: RuntimeActionContext): Promise<Prisma.InputJsonValue>;
      undo?: never;
    }
);

export type ModuleDefinition = {
  type: string;
  schema: Schema;
  views: readonly string[];
  triggers: readonly string[];
};

export function defineModule<T extends ModuleDefinition>(definition: T): T {
  return definition;
}

export function defineAction<S extends Schema>(
  definition: Extract<ActionDefinition<S>, { effects: 'local' }>,
): ReturnType<typeof prepareAction<S>>;
export function defineAction<S extends Schema>(definition: ActionDefinition<S>): ReturnType<typeof prepareAction<S>>;
export function defineAction<S extends Schema>(definition: ActionDefinition<S>) {
  return prepareAction(definition);
}

function prepareAction<S extends Schema>(definition: ActionDefinition<S>) {
  return {
    ...definition,
    prepare(body: unknown) {
      const input = definition.params.safeParse(body);
      if (!input.success) return { ok: false as const, issues: input.error.issues };
      const issues = definition.validate?.(input.data);
      if (issues?.length) return { ok: false as const, issues };
      if (definition.mode === 'runtime') {
        if (definition.tier === 'write') {
          const { check, run } = definition;
          return { ok: true as const, effects: 'runtime-write' as const,
            check: (ctx: RuntimeWriteCheckContext) => check(input.data, ctx),
            run: (ctx: RuntimeWriteContext) => run(input.data, ctx) };
        }
        const { run } = definition;
        return { ok: true as const, effects: 'runtime' as const, run: (ctx: RuntimeActionContext) => run(input.data, ctx) };
      }
      if (definition.effects === 'external') {
        const { run } = definition;
        return { ok: true as const, effects: 'external' as const, run: (ctx: ExternalActionContext) => run(input.data, ctx) };
      }
      if (definition.effects === 'runtime') {
        const { run } = definition;
        return { ok: true as const, effects: 'runtime' as const, run: (ctx: RuntimeActionContext) => run(input.data, ctx) };
      }
      const { run } = definition;
      return { ok: true as const, effects: 'local' as const, run: (ctx: ActionContext) => run(input.data, ctx) };
    },
  };
}

function toJsonSchema(schema: Schema) {
  return zodToJsonSchema(schema, { target: 'jsonSchema7', removeAdditionalStrategy: 'strict' });
}

export function collectRegistry(
  actionDefinitions: readonly ReturnType<typeof defineAction>[],
  moduleDefinitions: readonly ModuleDefinition[] = [],
) {
  const byName = new Map<string, ReturnType<typeof defineAction>>();
  const undoByKind = new Map<string, UndoDefinition>();
  const modules = moduleDefinitions.map(({ type, schema, views, triggers }) => ({
    type, schema: toJsonSchema(schema), views, triggers,
  }));
  const entries = actionDefinitions.map((action) => {
    const { name, description, params, mode, tier, undo, undoReason, internal } = action;
    if (byName.has(name)) throw new Error('重复动作名：' + name);
    byName.set(name, action);
    if (undo) {
      if (undoByKind.has(undo.eventKind)) throw new Error('重复撤销事件类型：' + undo.eventKind);
      undoByKind.set(undo.eventKind, undo);
    }
    return { internal, definition: {
      name, description, params: toJsonSchema(params), mode, tier, undoable: Boolean(undo),
      ...(undoReason && { undo_reason: undoReason }),
    } };
  });
  const actions = entries.filter(({ internal }) => !internal).map(({ definition }) => definition);
  const internalActions = entries.filter(({ internal, definition }) => internal && definition.undo_reason)
    .map(({ definition }) => definition);
  return { manifest: { modules, actions, internal_actions: internalActions }, byName, undoByKind };
}
