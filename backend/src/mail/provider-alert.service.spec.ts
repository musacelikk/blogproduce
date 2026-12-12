import { ForbiddenException } from '@nestjs/common';
import { ProviderAlertService } from './provider-alert.service';

/**
 * "Para biterse bana mail at."
 *
 * There is no API that reports an OpenAI or Anthropic credit balance, so
 * exhaustion is detected the only way it can be: the provider starts refusing
 * calls. The signal has to be read precisely, because two very different
 * things look similar from inside a failed generation —
 *
 *   - **our** provider account is out of credit: the operator must be told,
 *     because every customer's generation is now failing;
 *   - **a customer's** plan allowance is spent: routine, expected, and billed
 *     correctly. Emailing the operator about it would train them to ignore
 *     the alert that matters.
 *
 * And it must not send one mail per failed job: a dead API key fails every
 * message on the queue.
 */
function build(overrides: { cooldownMinutes?: string; operator?: string | null } = {}) {
  const sent: any[] = [];
  const mail = {
    operatorAddress: jest.fn(() =>
      overrides.operator === undefined ? 'ops@example.com' : overrides.operator,
    ),
    isConfigured: jest.fn(() => true),
    send: jest.fn((m: any) => {
      sent.push(m);
      return Promise.resolve(true);
    }),
  };
  const config = {
    get: jest.fn((key: string) =>
      key === 'AI_ALERT_COOLDOWN_MINUTES' ? overrides.cooldownMinutes : undefined,
    ),
  };
  const service = new ProviderAlertService(mail as any, config as any);
  return { service, mail, sent };
}

describe('ProviderAlertService', () => {
  const cases: Array<[string, string]> = [
    [
      'OpenAI insufficient_quota',
      '429 You exceeded your current quota, please check your plan and billing details',
    ],
    ['OpenAI error code', 'Request failed: insufficient_quota'],
    ['OpenAI hard limit', 'billing_hard_limit_reached'],
    ['Anthropic low credit', 'Your credit balance is too low to access the Anthropic API'],
    ['generic billing refusal', 'Error: account is not active, please add a payment method'],
  ];

  it.each(cases)('alerts on %s', async (_name, message) => {
    const { service, sent } = build();

    await service.reportGenerationFailure(new Error(message));

    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe('ops@example.com');
    expect(sent[0].subject).toContain('BlogProduce');
  });

  const ignored: Array<[string, unknown]> = [
    ['a customer plan refusal', new ForbiddenException('Aylık kullanım limitinize ulaştınız.')],
    ['a customer token balance refusal', new ForbiddenException('Token bakiyeniz yetersiz.')],
    ['an expired subscription', new Error('Aboneliğinizin süresi doldu.')],
    ['a provider rate limit', new Error('429 Rate limit reached for gpt-4o-mini')],
    ['a network blip', new Error('socket hang up')],
    ['a content refusal', new Error('The model refused to answer')],
  ];

  it.each(ignored)('stays silent for %s', async (_name, error) => {
    const { service, sent } = build();

    await service.reportGenerationFailure(error);

    expect(sent).toEqual([]);
  });

  it('sends once per cooldown however many jobs fail', async () => {
    const { service, sent } = build();
    const error = new Error('insufficient_quota');

    for (let i = 0; i < 25; i++) {
      await service.reportGenerationFailure(error);
    }

    expect(sent).toHaveLength(1);
  });

  it('alerts again once the cooldown has passed', async () => {
    const { service, sent } = build({ cooldownMinutes: '60' });
    const error = new Error('insufficient_quota');

    await service.reportGenerationFailure(error, new Date('2026-12-12T09:00:00Z'));
    await service.reportGenerationFailure(error, new Date('2026-12-12T09:59:00Z'));
    await service.reportGenerationFailure(error, new Date('2026-12-12T10:01:00Z'));

    expect(sent).toHaveLength(2);
  });

  it('does not start a cooldown when the mail failed to go out', async () => {
    const { service, mail, sent } = build();
    // mockResolvedValueOnce would replace the recording implementation, so the
    // first attempt has to be recorded explicitly while reporting failure.
    mail.send.mockImplementationOnce((m: any) => {
      sent.push(m);
      return Promise.resolve(false);
    });
    const error = new Error('insufficient_quota');

    const t0 = new Date('2026-12-12T09:00:00Z');
    await service.reportGenerationFailure(error, t0);
    // Past the attempt floor: a failed send must not silence the next alert
    // for the full success cooldown.
    await service.reportGenerationFailure(error, new Date(t0.getTime() + 6 * 60 * 1000));

    expect(sent).toHaveLength(2);
  });

  it('does nothing when no operator address is configured', async () => {
    const { service, mail } = build({ operator: null });

    await service.reportGenerationFailure(new Error('insufficient_quota'));

    expect(mail.send).not.toHaveBeenCalled();
  });

  it('never throws, whatever the mailer does', async () => {
    const { service, mail } = build();
    mail.send.mockRejectedValue(new Error('smtp exploded'));

    await expect(
      service.reportGenerationFailure(new Error('insufficient_quota')),
    ).resolves.toBeUndefined();
  });

  it('puts the provider message in the body so the operator can act on it', async () => {
    const { service, sent } = build();

    await service.reportGenerationFailure(
      new Error('429 You exceeded your current quota'),
      new Date('2026-12-12T09:00:00Z'),
      { model: 'gpt-4o-mini', postId: 'post-7' },
    );

    expect(sent[0].html).toContain('exceeded your current quota');
    expect(sent[0].html).toContain('gpt-4o-mini');
  });
});

/**
 * The alert runs inside the worker's catch block, before the message is
 * deleted from SQS. A send that hangs therefore does not just delay an email —
 * it holds the failure path open until the visibility timeout expires and the
 * job is redelivered, turning one unreachable mail server into duplicated
 * generation work.
 */
describe('ProviderAlertService send timeout', () => {
  it('gives up on a hanging send instead of holding the worker', async () => {
    jest.useFakeTimers();
    const { service, mail } = build();
    mail.send.mockImplementation(() => new Promise(() => undefined)); // never settles

    const pending = service.reportGenerationFailure(new Error('insufficient_quota'));
    jest.advanceTimersByTime(20_000);

    await expect(pending).resolves.toBeUndefined();
    jest.useRealTimers();
  });

  it('does not start the cooldown on a timed-out send', async () => {
    jest.useFakeTimers();
    const { service, mail } = build();
    mail.send.mockImplementationOnce(() => new Promise(() => undefined));

    const first = service.reportGenerationFailure(new Error('insufficient_quota'));
    jest.advanceTimersByTime(20_000);
    await first;

    // The first alert never demonstrably went out, so once the short attempt
    // floor has passed the second must try again — unlike a success, which
    // holds for hours.
    await service.reportGenerationFailure(
      new Error('insufficient_quota'),
      new Date(Date.now() + 6 * 60 * 1000),
    );
    expect(mail.send).toHaveBeenCalledTimes(2);
    jest.useRealTimers();
  });
});

describe('ProviderAlertService attempt floor', () => {
  it('does not retry the send for every failed job while the mailer is down', async () => {
    const { service, mail } = build();
    mail.send.mockResolvedValue(false);
    const error = new Error('insufficient_quota');
    const t0 = new Date('2026-12-12T09:00:00Z');

    // Twenty jobs failing in the same minute, as a dead API key produces.
    for (let i = 0; i < 20; i++) {
      await service.reportGenerationFailure(error, new Date(t0.getTime() + i * 1000));
    }

    // Otherwise each one pays the send timeout on the worker's failure path.
    expect(mail.send).toHaveBeenCalledTimes(1);
  });
});
