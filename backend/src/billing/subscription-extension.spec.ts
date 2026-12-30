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
  const payments: any[] = [];
  const current = opts.current ?? null;

  const findOnes: any[] = [];
  const manager = {
    findOne: jest.fn((entity: any, opts: any) => {
      const name = entity?.name ?? String(entity);
      findOnes.push({ entity: name, opts });
      // The lock reads User; the row the money is computed from is Subscription.
      if (name === 'Subscription') return Promise.resolve(current);
      return Promise.resolve(opts?.where?.id ? { id: opts.where.id } : null);
    }),
    update: jest.fn((entity: any, criteria: any, patch: any) => {
      updates.push({ entity: entity?.name ?? String(entity), criteria, patch });
      return Promise.resolve({ affected: 1 });
    }),
    create: jest.fn((entity: any, data: any) => ({ __entity: entity?.name, ...data })),
    save: jest.fn((data: any) => {
      if (data.__entity === 'Payment') {
        payments.push(data);
        return Promise.resolve({ id: 'pay-1', ...data });
      }
      saved.push(data);
      return Promise.resolve({ id: 'sub-new', ...data });
    }),
  };

  const dataSource = {
    transaction: jest.fn((cb: any) => cb(manager)),
  };

  const subscriptionsRepository = {
    findOne: jest.fn().mockResolvedValue(current),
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

  return { service, saved, updates, payments, findOnes, manager, paymentsRepository, subscriptionsRepository, plansRepository };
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
    const { service, payments } = build({ current: null });

    await service.extendSubscription(
      'user-1',
      { days: 30, planId: 'plan-pro', adminId: ADMIN, note: 'Kesinti telafisi' },
      now,
    );

    const payment = payments[0];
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

/**
 * A grant is one privileged write, so it has to commit as one.
 *
 * The audit row used to be saved after the transaction closed. A failure in
 * between — a constraint, a dropped connection, a restart — left a customer
 * holding a subscription with nothing recording where it came from, which is
 * the one question a billing system has to be able to answer about a comp.
 *
 * And the subscription was read *before* the transaction: two grants landing
 * together (two admins, or a grant racing an admin confirming a transfer) both
 * saw the same current row, both computed from the same base and both
 * inserted, leaving two ACTIVE subscriptions and losing the time one of them
 * granted. Same shape as the rate-limit counter: read-then-write under
 * contention, resolved by locking the user row for the length of the write.
 */
describe('BillingService.extendSubscription atomicity', () => {
  const now = new Date('2026-12-30T10:00:00Z');

  it('writes the audit row inside the transaction', async () => {
    const { service, payments, paymentsRepository } = build({ current: null });

    await service.extendSubscription(
      'user-1',
      { days: 30, planId: 'plan-pro', adminId: ADMIN },
      now,
    );

    expect(payments).toHaveLength(1);
    // Not through the repository, which would commit separately.
    expect(paymentsRepository.save).not.toHaveBeenCalled();
  });

  it('locks the user row before reading the subscription it is about to replace', async () => {
    const { service, findOnes } = build({ current: null });

    await service.extendSubscription(
      'user-1',
      { days: 30, planId: 'plan-pro', adminId: ADMIN },
      now,
    );

    const lock = findOnes.find((f) => f.opts?.lock);
    expect(lock).toBeDefined();
    expect(lock.opts.lock.mode).toBe('pessimistic_write');
    // The lock has to come first, or it serialises nothing.
    expect(findOnes.indexOf(lock)).toBe(0);
  });

  it('computes the new expiry from the row it read under the lock', async () => {
    const current = {
      id: 'sub-old',
      planId: 'plan-pro',
      expiresAt: new Date('2027-01-20T10:00:00Z'),
      status: SubscriptionStatus.ACTIVE,
    };
    const { service, saved, findOnes } = build({ current });

    await service.extendSubscription('user-1', { days: 30, adminId: ADMIN }, now);

    const subRead = findOnes.filter((f) => f.entity === 'Subscription');
    expect(subRead.length).toBeGreaterThan(0);
    expect(saved[0].expiresAt).toEqual(new Date('2027-02-19T10:00:00Z'));
  });
});
