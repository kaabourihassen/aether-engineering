import { type DynamicModule, RequestMethod, type Type } from '@nestjs/common';
import { HTTP_CODE_METADATA, METHOD_METADATA, MODULE_METADATA, PATH_METADATA } from '@nestjs/common/constants.js';
import { z } from 'zod';
import { AUTH_MODE, type AuthMode } from '../auth/auth.types.js';
import { API_CONTRACT, type ApiContractSpec } from './api-contract.decorator.js';

type JsonSchema = Record<string, unknown>;
type Operation = {
  operationId: string;
  summary: string;
  parameters?: JsonSchema[];
  requestBody?: JsonSchema;
  responses: Record<string, JsonSchema>;
  security?: Array<Record<string, string[]>>;
};
export interface OpenApiDocument {
  openapi: '3.1.0';
  info: { title: string; version: string };
  paths: Record<string, Partial<Record<'get' | 'post' | 'put' | 'patch' | 'delete', Operation>>>;
  components: Record<string, Record<string, JsonSchema>>;
}

export interface PublicRoute {
  controller: string;
  handler: string;
  method: 'get' | 'post' | 'put' | 'patch' | 'delete';
  /** OpenAPI style: `/api/v1/projects/{id}`. */
  path: string;
  contract?: ApiContractSpec;
  public: boolean;
  status: number;
}

const METHODS: Partial<Record<RequestMethod, PublicRoute['method']>> = {
  [RequestMethod.GET]: 'get',
  [RequestMethod.POST]: 'post',
  [RequestMethod.PUT]: 'put',
  [RequestMethod.PATCH]: 'patch',
  [RequestMethod.DELETE]: 'delete',
};

/** Every controller reachable from a module, walking static and dynamic imports. */
export function collectControllers(root: Type | DynamicModule): Type[] {
  const seen = new Set<unknown>();
  const out = new Set<Type>();
  const visit = (m: Type | DynamicModule | Promise<DynamicModule> | undefined) => {
    if (!m || m instanceof Promise || seen.has(m)) return;
    seen.add(m);
    const cls = 'module' in m ? m.module : m;
    const dyn = 'module' in m ? m : undefined;
    const controllers = [...((Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, cls) as Type[] | undefined) ?? []), ...(dyn?.controllers ?? [])];
    controllers.forEach((c) => out.add(c));
    const imports = [...((Reflect.getMetadata(MODULE_METADATA.IMPORTS, cls) as Array<Type | DynamicModule> | undefined) ?? []), ...(dyn?.imports ?? [])];
    imports.forEach((i) => visit(i as Type | DynamicModule));
  };
  visit(root);
  return [...out];
}

const join = (...parts: string[]) => '/' + parts.flatMap((p) => p.split('/')).filter(Boolean).join('/');

/** The `/api/v1` routes of these controllers (internal service routes are not part of the public API). */
export function publicRoutes(controllers: Type[]): PublicRoute[] {
  const routes: PublicRoute[] = [];
  for (const controller of controllers) {
    const base = (Reflect.getMetadata(PATH_METADATA, controller) as string | undefined) ?? '';
    const classMode = Reflect.getMetadata(AUTH_MODE, controller) as AuthMode | undefined;
    const proto = controller.prototype as Record<string, unknown>;
    for (const name of Object.getOwnPropertyNames(proto)) {
      const fn = proto[name];
      if (name === 'constructor' || typeof fn !== 'function') continue;
      const sub = Reflect.getMetadata(PATH_METADATA, fn) as string | undefined;
      const method = METHODS[Reflect.getMetadata(METHOD_METADATA, fn) as RequestMethod];
      if (sub === undefined || !method) continue;
      const path = join(base, sub).replace(/:(\w+)/g, '{$1}');
      if (!path.startsWith('/api/v1/') && path !== '/api/v1') continue;
      const mode = (Reflect.getMetadata(AUTH_MODE, fn) as AuthMode | undefined) ?? classMode ?? 'session';
      const contract = Reflect.getMetadata(API_CONTRACT, fn) as ApiContractSpec | undefined;
      const httpCode = Reflect.getMetadata(HTTP_CODE_METADATA, fn) as number | undefined;
      routes.push({
        controller: controller.name, handler: name, method, path, contract, public: mode === 'public',
        status: contract?.status ?? httpCode ?? (method === 'post' ? 201 : 200),
      });
    }
  }
  return routes.sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
}

/** zod → JSON Schema 2020-12 (OpenAPI 3.1 uses it as is). */
export function jsonSchema(schema: z.ZodType, io: 'input' | 'output'): JsonSchema {
  const { $schema: _s, ...rest } = z.toJSONSchema(schema, { target: 'draft-2020-12', io, unrepresentable: 'any' }) as JsonSchema;
  return rest;
}

/** Route params named `id` or `…Id` go through ParseUUIDPipe and `rev` through ParseIntPipe across the API. */
function defaultPathSchema(name: string): JsonSchema {
  if (name === 'id' || name.endsWith('Id')) return { type: 'string', format: 'uuid' };
  if (name === 'rev') return { type: 'integer', minimum: 1 };
  return { type: 'string' };
}

function parameters(route: PublicRoute): JsonSchema[] {
  const c = route.contract!;
  const pathProps = c.params ? ((jsonSchema(c.params, 'input').properties ?? {}) as Record<string, JsonSchema>) : {};
  const params: JsonSchema[] = [...route.path.matchAll(/\{(\w+)\}/g)].map(([, name]) => ({
    name, in: 'path', required: true, schema: pathProps[name!] ?? defaultPathSchema(name!),
  }));
  if (c.query) {
    const q = jsonSchema(c.query, 'input');
    const required = new Set((q.required as string[] | undefined) ?? []);
    for (const [name, schema] of Object.entries((q.properties ?? {}) as Record<string, JsonSchema>)) {
      params.push({ name, in: 'query', required: required.has(name), schema });
    }
  }
  return params;
}

export function buildOpenApi(controllers: Type[]): OpenApiDocument {
  const doc: OpenApiDocument = {
    openapi: '3.1.0',
    info: { title: 'Aether Engineering public API', version: '1' },
    paths: {},
    components: {
      securitySchemes: {
        session: { type: 'apiKey', in: 'cookie', name: 'aether_session' },
        csrf: { type: 'apiKey', in: 'header', name: 'x-csrf-token', description: 'Required on POST, PUT, PATCH and DELETE' },
      },
      schemas: {
        Problem: {
          type: 'object',
          required: ['type', 'title', 'status', 'code'],
          properties: {
            type: { type: 'string' }, title: { type: 'string' }, status: { type: 'integer' }, code: { type: 'string' },
            detail: { type: 'string' },
            errors: { type: 'array', items: { type: 'object', properties: { path: { type: 'string' }, message: { type: 'string' } }, required: ['path', 'message'] } },
          },
        },
      },
      responses: {
        Problem: { description: 'Error (RFC 9457 problem+json)', content: { 'application/problem+json': { schema: { $ref: '#/components/schemas/Problem' } } } },
      },
    },
  };
  for (const route of publicRoutes(controllers)) {
    const c = route.contract;
    if (!c) continue;
    const ok: JsonSchema = c.stream
      ? { description: c.stream === 'text/event-stream' ? 'Event stream' : 'File download', content: { [c.stream]: { schema: { type: 'string', ...(c.stream === 'text/event-stream' ? {} : { format: 'binary' }) } } } }
      : c.response
        ? { description: 'OK', content: { 'application/json': { schema: jsonSchema(c.response, 'output') } } }
        : { description: 'No content' };
    const op: Operation = {
      operationId: `${route.controller.replace(/Controller$/, '')}.${route.handler}`,
      summary: c.summary,
      responses: { [String(route.status)]: ok, default: { $ref: '#/components/responses/Problem' } },
    };
    const params = parameters(route);
    if (params.length) op.parameters = params;
    if (c.body) op.requestBody = { required: true, content: { 'application/json': { schema: jsonSchema(c.body, 'input') } } };
    if (!route.public) op.security = [{ session: [], csrf: [] }];
    (doc.paths[route.path] ??= {})[route.method] = op;
  }
  return doc;
}
