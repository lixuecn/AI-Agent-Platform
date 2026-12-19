import { Controller, Get } from '@nestjs/common';
import {
  type CreditAccountSummary,
  type CreditLedgerEntry,
  type CreditLedgerQuery,
  creditLedgerQuerySchema,
  type CreditUsageGroup,
  type CreditUsageQuery,
  creditUsageQuerySchema,
  type Paginated,
} from '@agent-studio/contracts';
import type { AuthUser } from '../auth/auth.types.js';
import { CurrentUser } from '../auth/decorators.js';
import { ZodQuery } from '../common/zod-validation.pipe.js';
import { CreditsService } from './credits.service.js';

/** 当前用户的积分账户、流水与用量（03 REQ-007）。 */
@Controller('credits')
export class CreditsController {
  constructor(private readonly credits: CreditsService) {}

  @Get('account')
  account(@CurrentUser() user: AuthUser): Promise<CreditAccountSummary> {
    return this.credits.account(user.id);
  }

  @Get('ledger')
  ledger(
    @CurrentUser() user: AuthUser,
    @ZodQuery(creditLedgerQuerySchema) q: CreditLedgerQuery,
  ): Promise<Paginated<CreditLedgerEntry>> {
    return this.credits.ledger(user.id, q);
  }

  @Get('usage')
  usage(
    @CurrentUser() user: AuthUser,
    @ZodQuery(creditUsageQuerySchema) q: CreditUsageQuery,
  ): Promise<CreditUsageGroup[]> {
    return this.credits.usage(user.id, q);
  }
}
