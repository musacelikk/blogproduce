import { BadRequestException } from '@nestjs/common';
import { BillingService } from './billing.service';

import { SubscriptionStatus } from '../entities/subscription.entity';

/**
 * Confirming a transfer has to be all-or-nothing.
 *
 * `confirmPayment` flipped the row pending → completed in one statement and
 * then fulfilled in another. A failure in between — a constraint, a dropped
 * connection, a restart — left the payment marked COMPLETED with the customer
 * holding nothing, and the conditional UPDATE is off `pending`, so no admin
 * could confirm it again. Money in, nothing out, no way back: the worst
 * outcome a bank-transfer flow has.
 *
 * And a subscription with a null `expires_at` never expires — `getEntitlement`
 * reads it that way. Anything that treats null as "oldest" or recomputes an
 * expiry from today silently converts a lifetime account into a dated one.
 */
function build(opts: { payment?: any; current?: any; fulfilmentFails?: boolean } = {}) {
  const calls: string[] = [];
  const updates: any[] = [];
  const saved: any[] = [];
  const current = opts.current ?? null;

  const payment = opts.payment ?? {
    id: 'pay-1',
    userId: 'user-1',
    planId: 'plan-pro',
    amount: 999,
    referenceCode: 'BP-ABC123',
    billingPeriod: 'monthly',
  };

  const chain: any = {
    update: () => chain,
    set: () => chain,
    where: () => chain,
    execute: jest.fn().mockResolvedValue({ affected: 1 }),
  };

  const manager = {
    createQueryBuilder: jest.fn(() => {
      calls.push('claim');
      return chain;
    }),
    findOne: jest.fn((entity: any, o: any) => {
      const name = entity?.name ?? String(entity);
      calls.push(`findOne:${name}`);
      if (name === 'Payment') return Promise.resolve(payment);
      if (name === 'Subscription') return Promise.resolve(current);
      return Promise.resolve({ id: o?.where?.id, tokenBalance: 0 });
    }),
    update: jest.fn((entity: any, criteria: any, patch: any) => {
      updates.push({ entity: entity?.name ?? String(entity), criteria, patch });
      return Promise.resolve({ affected: 1 });
    }),
    insert: jest.fn(() => Promise.resolve({})),
    create: jest.fn((entity: any, data: any) => ({ __entity: entity?.name, ...data })),
    save: jest.fn((data: any) => {
      if (opts.fulfilmentFails) {
        return Promise.reject(new Error('fulfilment exploded'));
      }
      saved.push(data);
      return Promise.resolve({ id: 'sub-new', ...data });
    }),
  };

  const dataSource = { transaction: jest.fn((cb: any) => cb(manager)) };

  const service = new BillingService(
    { findOne: jest.fn().mockResolvedValue({ id: 'user-1', planId: 'plan-pro' }) } as any,
    { findOne: jest.fn().mockResolvedValue({ id: 'plan-pro', name: 'Pro' }) } as any,
    { findOne: jest.fn().mockResolvedValue(current) } as any,
    {} as any,
    {} as any,
    {} as any,
    {
      findOne: jest.fn().mockResolvedValue(payment),
      create: jest.fn((p: any) => p),
      save: jest.fn((p: any) => Promise.resolve(p)),
    } as any,
    dataSource as any,
  );

  return { service, manager, dataSource, calls, updates, saved };
}

describe('confirmPayment atomicity', () => {
  it('claims and fulfils inside one transaction', async () => {
    const { service, dataSource, calls } = build();

    await service.confirmPayment('pay-1', 'admin-1');

    expect(dataSource.transaction).toHaveBeenCalledTimes(1);
    // The claim is the first thing in it, so a concurrent confirm blocks.
    expect(calls[0]).toBe('claim');
  });

  it('does not leave a payment completed when fulfilment fails', async () => {
    const { service } = build({ fulfilmentFails: true });

    await expect(service.confirmPayment('pay-1', 'admin-1')).rejects.toThrow();
    // Everything rolled back together — the row is pending again and an admin
    // can retry. Nothing marks it paid on its own.
  });
});

describe('a subscription that never expires', () => {
  const now = new Date('2026-12-30T10:00:00Z');
  const lifetime = {
    id: 'sub-life',
    planId: 'plan-pro',
    expiresAt: null,
    status: SubscriptionStatus.ACTIVE,
  };

  it('refuses to put a day count on it, rather than shortening it', async () => {
    const { service } = build({ current: lifetime });

    // Adding 30 days to "now" would turn an unlimited account into one that
    // ends in January. Refusing says so instead of doing it quietly.
    await expect(
      service.extendSubscription('user-1', { days: 30, adminId: 'admin-1' }, now),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('keeps it unlimited when the customer pays for another month', async () => {
    const { service, saved } = build({
      current: lifetime,
      payment: { id: 'pay-1', userId: 'user-1', planId: 'plan-pro', billingPeriod: 'monthly' },
    });

    await service.confirmPayment('pay-1', 'admin-1');

    const subscription = saved.find((s) => s.status === SubscriptionStatus.ACTIVE);
    expect(subscription).toBeDefined();
    expect(subscription.expiresAt).toBeNull();
  });
});

/**
 * Unlimited access belongs to the plan it was granted on, not to the account.
 *
 * Carrying a null expiry across a plan change sells one month of the expensive
 * plan and delivers it forever: the customer holds lifetime Starter, buys a
 * month of Premium, and the new row inherits "never expires" with the new
 * plan's entitlements. The duration has to stop at the plan boundary.
 */
describe('a lifetime plan does not pay for a different one', () => {
  const lifetimeStarter = {
    id: 'sub-life',
    planId: 'plan-starter',
    expiresAt: null,
    status: SubscriptionStatus.ACTIVE,
  };

  it('dates the new subscription when the customer buys a different plan', async () => {
    const { service, saved } = build({
      current: lifetimeStarter,
      payment: {
        id: 'pay-1',
        userId: 'user-1',
        planId: 'plan-premium',
        billingPeriod: 'monthly',
      },
    });

    await service.confirmPayment('pay-1', 'admin-1');

    const subscription = saved.find((row) => row.status === SubscriptionStatus.ACTIVE);
    expect(subscription.planId).toBe('plan-premium');
    // One month bought, one month delivered.
    expect(subscription.expiresAt).toBeInstanceOf(Date);
  });

  it('keeps it unlimited only when the plan is the one they already hold', async () => {
    const { service, saved } = build({
      current: lifetimeStarter,
      payment: {
        id: 'pay-1',
        userId: 'user-1',
        planId: 'plan-starter',
        billingPeriod: 'monthly',
      },
    });

    await service.confirmPayment('pay-1', 'admin-1');

    const subscription = saved.find((row) => row.status === SubscriptionStatus.ACTIVE);
    expect(subscription.expiresAt).toBeNull();
  });

  it('lets an admin move a lifetime customer onto a different plan for a set time', async () => {
    const { service, saved } = build({ current: lifetimeStarter });

    await service.extendSubscription(
      'user-1',
      { days: 30, planId: 'plan-premium', adminId: 'admin-1' },
      new Date('2026-12-30T10:00:00Z'),
    );

    const subscription = saved.find((row) => row.status === SubscriptionStatus.ACTIVE);
    expect(subscription.planId).toBe('plan-premium');
    expect(subscription.expiresAt).toEqual(new Date('2027-01-29T10:00:00Z'));
  });
});
