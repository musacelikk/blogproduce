import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MailService } from './mail.service';

/**
 * The alert runs on the worker's failure path, so it is bounded end to end —
 * see the comment at the call site.
 */
const SEND_TIMEOUT_MS = 15_000;

/**
 * Floor between *attempts*, separate from the success cooldown.
 *
 * A send that times out must not silence the alert for six hours — it never
 * demonstrably went out. But without any floor, an unreachable mail server
 * costs SEND_TIMEOUT_MS on the worker's failure path for *every* failed job,
 * which is the stall the timeout exists to prevent, just metered per message.
 */
const ATTEMPT_FLOOR_MS = 5 * 60 * 1000;

/** Six hours. Long enough that a dead key is one mail, short enough to re-nag. */
const DEFAULT_COOLDOWN_MINUTES = 360;

/**
 * Signals that **our** provider account is out of credit or blocked for
 * billing. Each is the provider's own wording; none of them can be produced by
 * our billing code, which speaks Turkish.
 */
const EXHAUSTION_PATTERNS: Array<[RegExp, string]> = [
  [/insufficient_quota/i, 'OpenAI: kota tükendi (insufficient_quota)'],
  [/exceeded your current quota/i, 'OpenAI: hesap kotası aşıldı'],
  [/billing_hard_limit_reached/i, 'OpenAI: faturalama üst sınırına ulaşıldı'],
  [/credit balance is too low/i, 'Anthropic: kredi bakiyesi yetersiz'],
  [/add (?:a )?payment method|account is not active/i, 'Sağlayıcı: ödeme yöntemi gerekiyor'],
  [/billing.{0,20}(?:required|inactive|suspended)/i, 'Sağlayıcı: faturalama sorunu'],
];

/**
 * Patterns that look like exhaustion but are not ours to act on.
 *
 * A customer spending their plan allowance is the product working. Those
 * messages are raised by `authorizeGeneration()` in Turkish, and mailing the
 * operator about them would bury the one alert that means "every customer's
 * generation is failing right now".
 */
const CUSTOMER_LIMIT_PATTERNS = [
  /aylık kullanım limiti/i,
  /token bakiyeniz/i,
  /deneme süreniz/i,
  /aboneliğinizin süresi/i,
  /plan(?:ınız)? (?:bu|yeterli değil)/i,
];

export interface GenerationFailureContext {
  model?: string;
  postId?: string;
  jobId?: string;
}

/**
 * Tells the operator when the AI providers stop accepting our calls for money
 * reasons.
 *
 * Neither OpenAI nor Anthropic exposes a credit balance to read, so this is
 * necessarily reactive: the first refusal is the signal. It is read narrowly
 * on purpose — see CUSTOMER_LIMIT_PATTERNS — and rate-limited, because a dead
 * key fails every message on the queue and twenty identical emails is the same
 * as none.
 *
 * The cooldown is per-process and in memory. A deploy during an outage can
 * therefore cost one duplicate mail, which is the right trade against a table,
 * an entity and a migration for a notification timer.
 */
@Injectable()
export class ProviderAlertService {
  private readonly logger = new Logger(ProviderAlertService.name);
  private readonly lastSentAt = new Map<string, number>();
  private readonly lastAttemptAt = new Map<string, number>();

  constructor(
    private readonly mail: MailService,
    private readonly configService: ConfigService,
  ) {}

  /**
   * Called from the worker's failure path. Never throws and never rejects: an
   * alert must not cost the job that noticed the problem.
   */
  async reportGenerationFailure(
    error: unknown,
    now: Date = new Date(),
    context: GenerationFailureContext = {},
  ): Promise<void> {
    try {
      const message = error instanceof Error ? error.message : String(error);
      const reason = this.classify(message);
      if (!reason) return;

      const to = this.mail.operatorAddress();
      if (!to) {
        this.logger.warn(
          `AI sağlayıcı kotası tükendi (${reason}) ama ALERT_EMAIL/ADMIN_EMAIL tanımlı değil.`,
        );
        return;
      }

      if (!this.shouldSend(reason, now)) return;

      // Recorded before the send, so a hang or a failure still throttles the
      // next job. A successful send sets the longer cooldown below.
      this.lastAttemptAt.set(reason, now.getTime());

      // Hard ceiling on the whole send. The caller is the worker's failure
      // path: if this hangs, the SQS message is never deleted, the visibility
      // timeout expires and the job is redelivered — one unreachable mail
      // server would turn into duplicated generation work. The transporter
      // carries its own timeouts; this bounds the call even if it is
      // misconfigured or a future transport forgets them.
      const sent = await withTimeout(
        this.mail.send({
          to,
          subject: `BlogProduce — AI sağlayıcı kredisi tükendi (${reason})`,
          html: this.body(reason, message, now, context),
        }),
        SEND_TIMEOUT_MS,
      );

      // Only a mail that actually went out starts the cooldown; otherwise an
      // SMTP outage would silence the alert for six hours.
      if (sent) {
        this.lastSentAt.set(reason, now.getTime());
        this.logger.warn(`AI sağlayıcı uyarısı gönderildi: ${reason}`);
      }
    } catch (err) {
      this.logger.error(
        `Sağlayıcı uyarısı gönderilemedi: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private classify(message: string): string | null {
    if (CUSTOMER_LIMIT_PATTERNS.some((p) => p.test(message))) return null;
    for (const [pattern, reason] of EXHAUSTION_PATTERNS) {
      if (pattern.test(message)) return reason;
    }
    return null;
  }

  private shouldSend(reason: string, now: Date): boolean {
    const attempted = this.lastAttemptAt.get(reason);
    if (attempted !== undefined && now.getTime() - attempted < ATTEMPT_FLOOR_MS) {
      return false;
    }
    const previous = this.lastSentAt.get(reason);
    if (previous === undefined) return true;
    return now.getTime() - previous >= this.cooldownMs();
  }

  private cooldownMs(): number {
    const raw = Number(this.configService.get<string>('AI_ALERT_COOLDOWN_MINUTES'));
    const minutes = Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_COOLDOWN_MINUTES;
    return minutes * 60 * 1000;
  }

  private body(
    reason: string,
    providerMessage: string,
    now: Date,
    context: GenerationFailureContext,
  ): string {
    const details = [
      context.model ? `<li>Model: <code>${escapeHtml(context.model)}</code></li>` : '',
      context.postId ? `<li>Blog: <code>${escapeHtml(context.postId)}</code></li>` : '',
      context.jobId ? `<li>İş: <code>${escapeHtml(context.jobId)}</code></li>` : '',
    ].join('');

    return `
      <p><strong>AI sağlayıcısı isteklerimizi reddetmeye başladı.</strong></p>
      <p>Sebep: ${escapeHtml(reason)}</p>
      <p>Bu mesaj alındığı andan itibaren <em>bütün</em> blog üretimleri başarısız oluyor.
         Sağlayıcı hesabına kredi yükleyene kadar otopilot da üretim yapamaz.</p>
      <ul>
        <li>Zaman: ${now.toISOString()}</li>
        ${details}
      </ul>
      <p>Sağlayıcının döndürdüğü mesaj:</p>
      <blockquote style="border-left:3px solid #ddd;padding-left:12px;color:#555;">
        ${escapeHtml(providerMessage)}
      </blockquote>
      <p style="color:#888;font-size:12px;">
        Bu uyarı aynı sebep için en fazla birkaç saatte bir gönderilir.
      </p>
    `;
  }
}

/**
 * The provider's message goes into an HTML mail, and it is remote text — not
 * ours. Escaping it keeps a hostile error string from becoming markup in the
 * operator's inbox.
 */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Resolves false rather than rejecting on timeout: a send that did not finish
 * in time has not demonstrably gone out, so it must not start the cooldown.
 */
async function withTimeout(promise: Promise<boolean>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), ms);
        // Never hold the process open for a notification timer.
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
