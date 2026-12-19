import { Global, Module } from '@nestjs/common';
import { ENV, type Env } from '../config/env.js';
import { createMailTransport, MAIL_TRANSPORT, MailService } from './mail.service.js';

@Global()
@Module({
  providers: [
    { provide: MAIL_TRANSPORT, inject: [ENV], useFactory: (env: Env) => createMailTransport(env) },
    MailService,
  ],
  exports: [MailService],
})
export class MailModule {}
