import { BadRequestException, NotFoundException } from '@nestjs/common';
import { BillingService } from './billing.service';
import { SubscriptionStatus, BillingPeriod } from '../entities/subscription.entity';
import { PaymentStatus } from '../entities/payment.entity';

/**
 * Granting subscription time by hand.
 *
 * Payment is bank transfer, so there is no gateway to call and no callback to
 * wait for. An operator selling this has to be able to put time on an account
 * directly — a customer who paid another way, a trial extension, an apology
 * for an outage — without inventing a fake transfer.
 *
 * Two things make that safe rather than a back door:
 *
 *  - **Remaining time is never destroyed.** Extending an account with three
 *    weeks left adds to the three weeks; resetting the clock to "now + 30 days"
 *    would silently take time the customer paid for.
 *  - **It is recorded.** A grant writes a zero-amount `payments` row naming the
 *    admin who made it and why, so the money view answers "where did this
 *    subscription come from" for a comp exactly as it does for a transfer.
 *    Revenue stays honest: a comped month is zero TRY, not an invented sale.
 */
function build(opts: { current?: any; plan?: any; user?: any } = {}) {
  const saved: any[] = [];
  const updates: any[] = [];

  const manager = {
    update: jest.fn((entity: any, criteria: any, patch: any) => {
      updates.push({ entity: entity?.name ?? String(entity), criteria, patch });
      return Promise.resolve({ affected: 1 });
    }),
    create: jest.fn((_entity: any, data: any) => data),
    save: jest.fn((data: any) => {
      saved.push(data);
      return Promise.resolve({ id: 'sub-new', ...data });
    }),
  };

  const dataSource = {
    transaction: jest.fn((cb: any) => cb(manager)),
  };

  const subscriptionsRepository = {
    findOne: jest.fn().mockResolvedValue(opts.current ?? null),
  };
  const plansRepository = {
    findOne: jest.fn().mockResolvedValue(
      opts.plan === undefined ? { id: 'plan-pro', name: 'Pro', key: 'pro' } : opts.plan,
    ),
  };
  const usersRepository = {
    findOne: jest.fn().mockResolvedValue(
      opts.user === undefined ? { id: 'user-1', planId: 'plan-pro', email: 'a@b.c' } : opts.user,
    ),
  };
  const paymentsRepository = {
    create: jest.fn((p: any) => p),
    save: jest.fn((p: any) => Promise.resolve({ id: 'pay-1', ...p })),
  };

  const service = new BillingService(
    usersRepository as any,
    plansRepository as any,
    subscriptionsRepository as any,
    {} as any, // usage ledger
    {} as any, // token packs
    {} as any, // token purchases
    paymentsRepository as any,
    dataSource as any,
  );

  return { service, saved, updates, paymentsRepository, subscriptionsRepository, plansRepository };
}

const ADMIN = 'admin-9';

describe('BillingService.extendSubscription', () => {
  const now = new Date('2026-12-30T10:00:00Z');

  it('stacks onto the time the customer still has', async () => {
    const current = {
      id: 'sub-old',
      planId: 'plan-pro',
      expiresAt: new Date('2027-01-20T10:00:00Z'), // 21 days left
      status: SubscriptionStatus.ACTIVE,
    };
    const { service, saved } = build({ current });

    await service.extendSubscription('user-1', { days: 30, adminId: ADMIN }, now);

    // 21 remaining + 30 granted, not 30 from today.
    expect(saved[0].expiresAt).toEqual(new Date('2027-02-19T10:00:00Z'));
  });

  it('starts from today when the subscription has already lapsed', async () => {
    const current = {
      id: 'sub-old',
      planId: 'plan-pro',
      expiresAt: new Date('2026-11-01T10:00:00Z'),
      status: SubscriptionStatus.ACTIVE,
    };
    const { service, saved } = build({ current });

    await service.extendSubscription('user-1', { days: 30, adminId: ADMIN }, now);

    expect(saved[0].expiresAt).toEqual(new Date('2027-01-29T10:00:00Z'));
  });

  it('creates the first subscription for a user who has none', async () => {
    const { service, saved } = build({ current: null });

    await service.extendSubscription(
      'user-1',
      { days: 30, planId: 'plan-pro', adminId: ADMIN },
      now,
    );

    expect(saved[0].userId).toBe('user-1');
    expect(saved[0].planId).toBe('plan-pro');
    expect(saved[0].status).toBe(SubscriptionStatus.ACTIVE);
    expect(saved[0].expiresAt).toEqual(new Date('2027-01-29T10:00:00Z'));
  });

  it('leaves exactly one active subscription behind', async () => {
    const current = {
      id: 'sub-old',
      planId: 'plan-pro',
      expiresAt: new Date('2027-01-20T10:00:00Z'),
      status: SubscriptionStatus.ACTIVE,
    };
    const { service, updates } = build({ current });

    await service.extendSubscription('user-1', { days: 30, adminId: ADMIN }, now);

    const expired = updates.find(
      (u) => u.criteria?.id === 'sub-old' && u.patch?.status === SubscriptionStatus.EXPIRED,
    );
    expect(expired).toBeDefined();
  });

  it('moves the user onto the plan and clears any trial', async () => {
    const { service, updates } = build({ current: null });

    await service.extendSubscription(
      'user-1',
      { days: 30, planId: 'plan-pro', adminId: ADMIN },
      now,
    );

    const userPatch = updates.find((u) => u.criteria?.id === 'user-1');
    expect(userPatch.patch.planId).toBe('plan-pro');
    expect(userPatch.patch.trialEndsAt).toBeNull();
  });

  it('records who granted the time, and that it was not a sale', async () => {
    const { service, paymentsRepository } = build({ current: null });

    await service.extendSubscription(
      'user-1',
      { days: 30, planId: 'plan-pro', adminId: ADMIN, note: 'Kesinti telafisi' },
      now,
    );

    const payment = paymentsRepository.save.mock.calls[0][0];
    expect(Number(payment.amount)).toBe(0);
    expect(payment.status).toBe(PaymentStatus.COMPLETED);
    expect(payment.reviewedById).toBe(ADMIN);
    expect(payment.notes).toContain('Kesinti telafisi');
    expect(payment.referenceCode).toMatch(/^MANUAL-/);
  });

  it('marks a grant of a year or more as a yearly period', async () => {
    const { service, saved } = build({ current: null });

    await service.extendSubscription(
      'user-1',
      { days: 365, planId: 'plan-pro', adminId: ADMIN },
      now,
    );

    expect(saved[0].billingPeriod).toBe(BillingPeriod.YEARLY);
  });

  it.each([[0], [-5], [4000], [NaN]])('refuses %s days', async (days) => {
    const { service } = build({ current: null });

    await expect(
      service.extendSubscription('user-1', { days, planId: 'plan-pro', adminId: ADMIN }, now),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('refuses an unknown user', async () => {
    const { service } = build({ user: null });

    await expect(
      service.extendSubscription('nope', { days: 30, planId: 'plan-pro', adminId: ADMIN }, now),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('refuses an unknown plan rather than granting time on nothing', async () => {
    const { service } = build({ plan: null, current: null });

    await expect(
      service.extendSubscription('user-1', { days: 30, planId: 'bad', adminId: ADMIN }, now),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('needs a plan when the user has never had one', async () => {
    const { service } = build({ current: null, user: { id: 'user-1', planId: null } });

    await expect(
      service.extendSubscription('user-1', { days: 30, adminId: ADMIN }, now),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('keeps the current plan when none is named', async () => {
    const current = {
      id: 'sub-old',
      planId: 'plan-pro',
      expiresAt: new Date('2027-01-20T10:00:00Z'),
      status: SubscriptionStatus.ACTIVE,
    };
    const { service, saved } = build({ current });

    await service.extendSubscription('user-1', { days: 7, adminId: ADMIN }, now);

    expect(saved[0].planId).toBe('plan-pro');
  });
});
