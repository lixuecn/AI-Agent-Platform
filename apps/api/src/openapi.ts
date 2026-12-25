import 'reflect-metadata';
import { RequestMethod } from '@nestjs/common';
import {
  PATH_METADATA,
  METHOD_METADATA,
  HTTP_CODE_METADATA,
  ROUTE_ARGS_METADATA,
  MODULE_METADATA,
} from '@nestjs/common/constants.js';
import { RouteParamtypes } from '@nestjs/common/enums/route-paramtypes.enum.js';
import { z } from 'zod';
import { CSRF_HEADER, IDEMPOTENCY_HEADER, SESSION_COOKIE } from '@agent-studio/contracts';
import { IS_PUBLIC, SKIP_CSRF } from './auth/decorators.js';
import { ZodValidationPipe } from './common/zod-validation.pipe.js';
import { AppModule } from './app.module.js';
import type { Env } from './config/env.js';

type Constructor = { name: string; prototype: Record<string, unknown> };
/** 未经 Zod 管道的原始参数中必填的名称：幂等键与签名下载的 exp/sig（缺失即拒绝，19 CR B-I04） */
const REQUIRED_RAW = new Set<string>([IDEMPOTENCY_HEADER, 'exp', 'sig']);
interface Argument {
  data?: string;
  pipes?: unknown[];
}

/** 只遍历生产模块的路由元数据，不连接 DB/Redis，也不把开发辅助接口写入契约。 */
export function openApi(env: Env) {
  const root = AppModule.forRoot({ ...env, NODE_ENV: 'production' });
  const seen = new Set<object>();
  const controllers = new Set<Constructor>();
  function visit(entry: object) {
    const mod = ('module' in entry ? entry.module : entry) as object;
    if (seen.has(mod)) return;
    seen.add(mod);
    for (const c of Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, mod) ?? []) controllers.add(c);
    for (const m of Reflect.getMetadata(MODULE_METADATA.IMPORTS, mod) ?? []) visit(m);
  }
  for (const m of root.imports ?? []) visit(m);
  const paths: Record<string, Record<string, unknown>> = {};
  for (const c of controllers) {
    for (const key of Object.getOwnPropertyNames(c.prototype)) {
      const fn: unknown = Object.getOwnPropertyDescriptor(c.prototype, key)?.value;
      if (typeof fn !== 'function' || !Reflect.hasMetadata(METHOD_METADATA, fn)) continue;
      const method = RequestMethod[Reflect.getMetadata(METHOD_METADATA, fn)]!.toLowerCase();
      const path = (
        '/' +
        [Reflect.getMetadata(PATH_METADATA, c), Reflect.getMetadata(PATH_METADATA, fn)].join('/')
      )
        .replace(/\/+/g, '/')
        .replace(/\/$/, '')
        .replace(/:(\w+)/g, '{$1}');
      const args: Record<string, Argument> = Reflect.getMetadata(ROUTE_ARGS_METADATA, c, key) ?? {};
      const code = Reflect.getMetadata(HTTP_CODE_METADATA, fn) ?? (method === 'post' ? 201 : 200);
      const parameters: unknown[] = [];
      const op: Record<string, unknown> = {
        operationId: c.name + '_' + key,
        parameters,
        responses: {
          [code]: {
            description: '成功',
            ...(path.endsWith('/events')
              ? { content: { 'text/event-stream': { schema: { type: 'string' } } } }
              : {}),
          },
          default: { description: '错误，含 code、message、requestId' },
        },
      };
      if (Reflect.getMetadata(IS_PUBLIC, fn) || Reflect.getMetadata(IS_PUBLIC, c)) op.security = [];
      if (
        !['get', 'head'].includes(method) &&
        !Reflect.getMetadata(SKIP_CSRF, fn) &&
        !Reflect.getMetadata(SKIP_CSRF, c)
      )
        parameters.push({
          in: 'header',
          name: CSRF_HEADER,
          required: true,
          schema: { type: 'string' },
        });
      for (const match of path.matchAll(/\{(\w+)\}/g))
        parameters.push({ in: 'path', name: match[1], required: true, schema: { type: 'string' } });
      for (const [index, arg] of Object.entries(args)) {
        const kind = Number(index.split(':')[0]);
        const pipe = arg.pipes?.find((p) => p instanceof ZodValidationPipe);
        if (pipe) {
          const schema = z.toJSONSchema(pipe.schema, { io: 'input', unrepresentable: 'any' });
          delete schema.$schema;
          if (kind === RouteParamtypes.BODY)
            op.requestBody = { required: true, content: { 'application/json': { schema } } };
          if (kind === RouteParamtypes.QUERY)
            for (const [name, sub] of Object.entries(schema.properties ?? {}))
              parameters.push({
                in: 'query',
                name,
                schema: sub,
                required: schema.required?.includes(name) ?? false,
              });
        } else if (
          arg.data &&
          (kind === RouteParamtypes.HEADERS || kind === RouteParamtypes.QUERY)
        ) {
          parameters.push({
            in: kind === RouteParamtypes.HEADERS ? 'header' : 'query',
            name: arg.data,
            required: REQUIRED_RAW.has(arg.data),
            schema: { type: 'string' },
          });
        }
      }
      if (method === 'post' && path === '/attachments')
        op.requestBody = {
          required: true,
          content: {
            'multipart/form-data': {
              schema: {
                type: 'object',
                properties: { file: { type: 'string', format: 'binary' } },
                required: ['file'],
              },
            },
          },
        };
      (paths[path] ??= {})[method] = op;
    }
  }
  return {
    openapi: '3.1.0',
    info: { title: 'Agent Marketplace', version: '1.0.0' },
    servers: [{ url: '/api/v1' }],
    security: [{ session: [] }],
    components: {
      securitySchemes: { session: { type: 'apiKey', in: 'cookie', name: SESSION_COOKIE } },
    },
    paths,
  };
}
