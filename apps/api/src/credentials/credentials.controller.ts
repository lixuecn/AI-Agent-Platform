import { Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import {
  type CredentialView,
  type PutCredentialInput,
  putCredentialSchema,
  type RevokeCredentialQuery,
  revokeCredentialQuerySchema,
} from '@agent-studio/contracts';
import type { AuthUser } from '../auth/auth.types.js';
import { CurrentUser, Roles } from '../auth/decorators.js';
import { ZodBody, ZodQuery } from '../common/zod-validation.pipe.js';
import { CredentialsService } from './credentials.service.js';

const uuid = new ParseUUIDPipe();

/** 服务凭据（08 REQ-002、REQ-003）：只写不读，响应只含 credentialRef 与掩码。 */
@Controller('developer/agents')
@Roles('DEVELOPER')
export class CredentialsController {
  constructor(private readonly credentials: CredentialsService) {}

  @Get(':id/credentials')
  view(
    @CurrentUser() user: AuthUser,
    @Param('id', uuid) id: string,
  ): Promise<CredentialView | null> {
    return this.credentials.view(user, id);
  }

  @Post(':id/credentials')
  @HttpCode(201)
  put(
    @CurrentUser() user: AuthUser,
    @Param('id', uuid) id: string,
    @ZodBody(putCredentialSchema) body: PutCredentialInput,
  ): Promise<CredentialView> {
    return this.credentials.put(user, id, body);
  }

  @Delete(':id/credentials')
  @HttpCode(204)
  revoke(
    @CurrentUser() user: AuthUser,
    @Param('id', uuid) id: string,
    @ZodQuery(revokeCredentialQuerySchema) query: RevokeCredentialQuery,
  ): Promise<void> {
    return this.credentials.revoke(user, id, query);
  }
}
