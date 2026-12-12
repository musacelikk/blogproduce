import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';

/**
 * The project ships a bare `declare module 'nodemailer'` rather than
 * `@types/nodemailer`, so the transporter has no published type here. This is
 * the whole surface used — narrower than `any`, and it needs no new dependency.
 */
/** Caps every stage of an SMTP conversation. */
const SMTP_TIMEOUT_MS = 10_000;

interface Transport {
  sendMail(options: Record<string, unknown>): Promise<unknown>;
}

export interface MailMessage {
  to: string;
  subject: string;
  html: string;
}

/**
 * The one place SMTP is configured.
 *
 * `AuthService` used to build its own transporter inline for password resets.
 * A second copy is a second place to get the host, the port, the TLS flag and
 * the missing-credential case right — and the failure mode of getting it wrong
 * is mail that silently never arrives.
 *
 * Sending never throws. A notification is not worth failing the operation that
 * triggered it: a password reset still returns its generic success message,
 * and an alert about an exhausted API key must not fail the job that noticed.
 * `send()` reports whether the mail went out so a caller that needs to know —
 * a cooldown, say — is not told a silent failure succeeded.
 */
@Injectable()
export class MailService {
  private readonly logger = new Logger(MailService.name);
  private transporter: Transport | null = null;
  private configured: boolean | null = null;

  constructor(private readonly configService: ConfigService) {}

  /** Where operational alerts go. Falls back through the configured accounts. */
  operatorAddress(): string | null {
    return (
      this.configService.get<string>('ALERT_EMAIL') ||
      this.configService.get<string>('ADMIN_EMAIL') ||
      this.configService.get<string>('SMTP_USER') ||
      null
    );
  }

  isConfigured(): boolean {
    if (this.configured !== null) return this.configured;
    const host = this.configService.get<string>('SMTP_HOST');
    const user = this.configService.get<string>('SMTP_USER');
    const pass = this.configService.get<string>('SMTP_PASS');
    this.configured = Boolean(host && user && pass);
    if (!this.configured) {
      this.logger.warn(
        'SMTP is not configured (SMTP_HOST, SMTP_USER, SMTP_PASS) — mail will not be sent.',
      );
    }
    return this.configured;
  }

  async send(message: MailMessage): Promise<boolean> {
    if (!this.isConfigured()) return false;

    try {
      const transporter = this.getTransporter();
      await transporter.sendMail({
        from:
          this.configService.get<string>('SMTP_FROM') ||
          this.configService.get<string>('SMTP_USER'),
        to: message.to,
        subject: message.subject,
        html: message.html,
      });
      return true;
    } catch (error) {
      this.logger.error(
        `Failed to send mail "${message.subject}": ${
          error instanceof Error ? error.message : 'unknown error'
        }`,
      );
      return false;
    }
  }

  /**
   * Built once and reused. nodemailer pools connections per transporter, so a
   * transporter per message reopens a TLS session for every mail.
   */
  private getTransporter(): Transport {
    let transporter = this.transporter;
    if (!transporter) {
      const port = Number(this.configService.get<string>('SMTP_PORT')) || 587;
      // Port 465 is implicit TLS. Deriving it means a deployment that sets the
      // port correctly but forgets SMTP_SECURE still connects encrypted
      // instead of silently falling back to plaintext.
      const secure = this.configService.get<string>('SMTP_SECURE') === 'true' || port === 465;

      transporter = nodemailer.createTransport({
        host: this.configService.get<string>('SMTP_HOST'),
        port,
        secure,
        // On the STARTTLS ports, upgrading must be a requirement rather than
        // an attempt: without this nodemailer happily continues in the clear
        // when the server does not advertise STARTTLS, and what travels here
        // is the SMTP password and password-reset tokens.
        requireTLS: !secure,
        tls: { minVersion: 'TLSv1.2' },
        // The worker calls this from its failure path. An unbounded connect
        // would hold that path open, and a held-open failure path means the
        // SQS message is never deleted and the job is redelivered.
        connectionTimeout: SMTP_TIMEOUT_MS,
        greetingTimeout: SMTP_TIMEOUT_MS,
        socketTimeout: SMTP_TIMEOUT_MS,
        auth: {
          user: this.configService.get<string>('SMTP_USER'),
          pass: this.configService.get<string>('SMTP_PASS'),
        },
      }) as Transport;
      this.transporter = transporter;
    }
    return transporter;
  }
}
