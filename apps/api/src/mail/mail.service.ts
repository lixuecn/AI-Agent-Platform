import { Inject, Injectable, Logger } from '@nestjs/common';
import nodemailer, { type Transporter } from 'nodemailer';
import { ENV, type Env } from '../config/env.js';

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
}

export interface MailTransport {
  send(message: MailMessage & { from: string }): Promise<void>;
}

/** 开发/测试传输：输出到日志并保留最近的邮件，测试中可直接读取。 */
export class LogMailTransport implements MailTransport {
  readonly messages: (MailMessage & { from: string })[] = [];
  private readonly logger = new Logger('Mail');

  async send(message: MailMessage & { from: string }): Promise<void> {
    this.messages.push(message);
    if (this.messages.length > 50) this.messages.shift();
    this.logger.log(`[mail] to=${message.to} subject=${message.subject}\n${message.text}`);
  }
}

export class SmtpMailTransport implements MailTransport {
  private readonly transporter: Transporter;

  constructor(url: string) {
    this.transporter = nodemailer.createTransport(url);
  }

  async send(message: MailMessage & { from: string }): Promise<void> {
    await this.transporter.sendMail(message);
  }
}

export const MAIL_TRANSPORT = Symbol('MAIL_TRANSPORT');

export function createMailTransport(env: Env): MailTransport {
  if (env.MAIL_TRANSPORT === 'smtp') {
    if (!env.SMTP_URL) throw new Error('MAIL_TRANSPORT=smtp requires SMTP_URL');
    return new SmtpMailTransport(env.SMTP_URL);
  }
  return new LogMailTransport();
}

@Injectable()
export class MailService {
  private readonly logger = new Logger(MailService.name);

  constructor(
    @Inject(MAIL_TRANSPORT) readonly transport: MailTransport,
    @Inject(ENV) private readonly env: Env,
  ) {}

  /** 发送失败只记录日志，不影响调用方的响应（找回密码对外始终返回 202）。 */
  async send(message: MailMessage): Promise<boolean> {
    try {
      await this.transport.send({ ...message, from: this.env.MAIL_FROM });
      return true;
    } catch (err) {
      this.logger.error(`mail send failed: ${(err as Error).message}`);
      return false;
    }
  }
}
