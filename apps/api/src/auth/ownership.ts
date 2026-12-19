import { ErrorCode } from '@agent-studio/contracts';
import { AppException } from '../common/errors/app-exception.js';
import type { AuthUser } from './auth.types.js';

export interface OwnedResource {
  ownerId: string;
}

/**
 * 对象归属校验（02 REQ-005.02）：资源不存在或不属于当前用户一律 404，不泄露资源是否存在。
 * 管理员跨用户访问必须显式传 `adminOverride: true`（调用方负责写审计，见 AdminAccess）。
 */
export function assertOwned<T extends OwnedResource>(
  resource: T | null | undefined,
  user: Pick<AuthUser, 'id' | 'roles'>,
  options: { adminOverride?: boolean } = {},
): T {
  if (!resource) throw new AppException(ErrorCode.NOT_FOUND, '资源不存在');
  if (resource.ownerId === user.id) return resource;
  if (options.adminOverride && user.roles.includes('ADMIN')) return resource;
  throw new AppException(ErrorCode.NOT_FOUND, '资源不存在');
}
