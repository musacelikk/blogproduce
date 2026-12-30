import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, In, IsNull, Not, Repository } from 'typeorm';
import { randomBytes } from 'crypto';
import { User } from '../entities/user.entity';
import { PlanDefinition } from '../entities/plan-definition.entity';
import {
  Subscription,
  SubscriptionStatus,
  BillingPeriod,
} from '../entities/subscription.entity';
import { UsageLedger } from '../entities/usage-ledger.entity';
import { TokenPack } from '../entities/token-pack.entity';
import { TokenPurchase, TokenPurchaseStatus } from '../entities/token-purchase.entity';
import { Payment, PaymentMethod, PaymentStatus } from '../entities/payment.entity';
import { ModelTier, TIER_DEFINITIONS, averageArticleTokens, normalizeTier } from './model-tiers';
import { PLAN_BLUEPRINTS, TRIAL_DAYS } from './plan-catalog';
import {
  bankAccountDetails,
  generateReferenceCode,
  PAYMENT_REQUEST_TTL_DAYS,
} from './bank-transfer';

/** What a user is entitled to right now — the single answer every quota question reads. */
export interface Entitlement {
  planName: string;
  planLevel: string;
  isTrial: boolean;
  trialEndsAt: Date | null;
  trialDaysRemaining: number | null;
  /** True when the trial or the paid subscription has lapsed. */
  isExpired: boolean;
  tokenAllowance: number;
  tokensUsedThisMonth: number;
  tokensRemainingInPlan: number;
  /** Purchased pay-as-you-go tokens. */
  tokenBalance: number;
  /** Plan remainder + top-up balance. */
  totalTokensRemaining: number;
  allowedTiers: ModelTier[];
  defaultTier: ModelTier;
  maxWorkspaces: number | 'unlimited';
  estimatedArticlesRemaining: number;
}

const FREE_FALLBACK = {
  name: 'Ücretsiz',
  level: 'trial',
  tokenAllowance: 0,
  allowedTiers: [ModelTier.STANDARD] as ModelTier[],
  defaultTier: ModelTier.STANDARD,
  maxWorkspaces: 1 as number | 'unlimited',
};

/** Ten years. A grant beyond this is a typo, not a decision. */
const MAX_GRANT_DAYS = 3650;

@Injectable()
export class BillingService {
  private readonly logger = new Logger(BillingService.name);

  constructor(
    @InjectRepository(User) private usersRepository: Repository<User>,
    @InjectRepository(PlanDefinition) private plansRepository: Repository<PlanDefinition>,
    @InjectRepository(Subscription) private subscriptionsRepository: Repository<Subscription>,
    @InjectRepository(UsageLedger) private usageLedgerRepository: Repository<UsageLedger>,
    @InjectRepository(TokenPack) private tokenPacksRepository: Repository<TokenPack>,
    @InjectRepository(TokenPurchase) private tokenPurchasesRepository: Repository<TokenPurchase>,
    @InjectRepository(Payment) private paymentsRepository: Repository<Payment>,
    private dataSource: DataSource,
  ) {}

  /** Start the free trial for a newly registered user. Idempotent. */
  async startTrial(userId: string): Promise<void> {
    const user = await this.usersRepository.findOne({ where: { id: userId } });
    if (!user || user.trialEndsAt || user.planId) return;

    const trialPlan = await this.plansRepository.findOne({ where: { level: 'trial' as any } });
    const endsAt = new Date();
    endsAt.setDate(endsAt.getDate() + TRIAL_DAYS);

    await this.usersRepository.update(userId, {
      trialEndsAt: endsAt,
      ...(trialPlan ? { planId: trialPlan.id } : {}),
    });

    this.logger.log(`Trial started for user ${userId} until ${endsAt.toISOString()}`);
  }

  async getEntitlement(userId: string): Promise<Entitlement> {
    const user = await this.usersRepository.findOne({ where: { id: userId } });
    if (!user) throw new NotFoundException('User not found');

    const now = new Date();

    // A paid subscription always wins over the trial.
    const subscription = await this.subscriptionsRepository.findOne({
      where: { userId, status: SubscriptionStatus.ACTIVE },
      relations: ['plan'],
      order: { startedAt: 'DESC' },
    });

    let plan: PlanDefinition | null = subscription?.plan ?? null;
    if (!plan && user.planId) {
      plan = await this.plansRepository.findOne({ where: { id: user.planId } });
    }

    const isTrial = !subscription && !!user.trialEndsAt;
    const trialEndsAt = isTrial ? user.trialEndsAt : null;
    const trialDaysRemaining = trialEndsAt
      ? Math.max(0, Math.ceil((trialEndsAt.getTime() - now.getTime()) / 86_400_000))
      : null;

    const subscriptionExpired = !!(subscription?.expiresAt && subscription.expiresAt < now);
    const trialExpired = !!(trialEndsAt && trialEndsAt < now);
    const isExpired = subscription ? subscriptionExpired : trialExpired;

    // A trialling user with no trial plan row (catalog not seeded yet) still gets
    // the blueprint's allowance rather than silently dropping to zero.
    const shape = plan
      ? this.planShape(plan)
      : isTrial
        ? this.trialShape()
        : this.planShape(null);

    // An expired plan keeps its tier permissions but grants no fresh allowance —
    // the user can still spend top-up tokens they already paid for.
    const tokenAllowance = isExpired ? 0 : shape.tokenAllowance;

    const tokensUsedThisMonth = await this.tokensUsedThisMonth(userId);
    const tokensRemainingInPlan = Math.max(0, tokenAllowance - tokensUsedThisMonth);
    const tokenBalance = Number(user.tokenBalance ?? 0);
    const totalTokensRemaining = tokensRemainingInPlan + tokenBalance;

    return {
      planName: plan?.name ?? (isTrial ? 'Ücretsiz Deneme' : FREE_FALLBACK.name),
      planLevel: shape.level,
      isTrial,
      trialEndsAt,
      trialDaysRemaining,
      isExpired,
      tokenAllowance,
      tokensUsedThisMonth,
      tokensRemainingInPlan,
      tokenBalance,
      totalTokensRemaining,
      allowedTiers: shape.allowedTiers,
      defaultTier: shape.defaultTier,
      maxWorkspaces: shape.maxWorkspaces,
      estimatedArticlesRemaining: Math.floor(
        totalTokensRemaining / averageArticleTokens(shape.defaultTier),
      ),
    };
  }

  /**
   * Gate a generation request. Throws with an actionable Turkish message when the
   * user cannot proceed; returns the tier the request will actually run on.
   */
  async authorizeGeneration(userId: string, requestedTier?: string): Promise<ModelTier> {
    const entitlement = await this.getEntitlement(userId);

    if (entitlement.isExpired && entitlement.tokenBalance <= 0) {
      throw new ForbiddenException(
        entitlement.isTrial
          ? 'Deneme süreniz sona erdi. Devam etmek için bir plan seçin.'
          : 'Aboneliğinizin süresi doldu. Devam etmek için planınızı yenileyin.',
      );
    }

    const tier = normalizeTier(requestedTier) ?? entitlement.defaultTier;

    if (!entitlement.allowedTiers.includes(tier)) {
      const label = TIER_DEFINITIONS[tier].label;
      throw new ForbiddenException(
        `${label} kalite seviyesi mevcut planınıza dahil değil. Planınızı yükselterek kullanabilirsiniz.`,
      );
    }

    const needed = averageArticleTokens(tier);
    if (entitlement.totalTokensRemaining < needed) {
      throw new ForbiddenException(
        `Token bakiyeniz bu içerik için yetersiz (kalan: ${entitlement.totalTokensRemaining.toLocaleString('tr-TR')}). ` +
          'Ek token paketi alabilir veya planınızı yükseltebilirsiniz.',
      );
    }

    return tier;
  }

  /**
   * Draw consumed tokens from the top-up balance once the monthly allowance is
   * spent. Called after usage is recorded, so the ledger stays the source of truth.
   */
  async settleTokenBalance(userId: string, tokensConsumed: number): Promise<void> {
    if (tokensConsumed <= 0) return;

    const entitlement = await this.getEntitlement(userId);
    // tokensUsedThisMonth already includes this request; anything past the
    // allowance has to come out of purchased tokens.
    const overflow = Math.max(
      0,
      Math.min(tokensConsumed, entitlement.tokensUsedThisMonth - entitlement.tokenAllowance),
    );
    if (overflow <= 0) return;

    await this.usersRepository
      .createQueryBuilder()
      .update(User)
      .set({ tokenBalance: () => `GREATEST(token_balance - ${Math.round(overflow)}, 0)` })
      .where('id = :userId', { userId })
      .execute();
  }

  async listTokenPacks(): Promise<TokenPack[]> {
    return this.tokenPacksRepository.find({
      where: { active: true },
      order: { sortOrder: 'ASC', priceTry: 'ASC' },
    });
  }

  /** Credit an arbitrary token amount (admin grant, refund, migration). */
  async creditTokens(
    userId: string,
    tokens: number,
    amountTry: number,
    tokenPackId: string | null = null,
    note?: string,
  ): Promise<{ tokens: number; balance: number }> {
    return this.dataSource.transaction(async (manager) =>
      this.creditTokensIn(manager, userId, tokens, amountTry, tokenPackId, note),
    );
  }

  /**
   * The body of `creditTokens`, on a caller's transaction. `confirmPayment`
   * needs the credit to commit with the claim that marked the transfer paid.
   */
  private async creditTokensIn(
    manager: EntityManager,
    userId: string,
    tokens: number,
    amountTry: number,
    tokenPackId: string | null = null,
    note?: string,
  ): Promise<{ tokens: number; balance: number }> {
    return (async () => {
      await manager.insert(TokenPurchase, {
        userId,
        tokenPackId,
        tokens,
        amountTry,
        status: TokenPurchaseStatus.COMPLETED,
        note: note ?? null,
      });

      await manager
        .createQueryBuilder()
        .update(User)
        .set({ tokenBalance: () => `token_balance + ${Math.round(tokens)}` })
        .where('id = :userId', { userId })
        .execute();

      const user = await manager.findOne(User, { where: { id: userId } });
      return { tokens, balance: Number(user?.tokenBalance ?? 0) };
    })();
  }

  async getPurchaseHistory(userId: string): Promise<TokenPurchase[]> {
    return this.tokenPurchasesRepository.find({
      where: { userId },
      relations: ['tokenPack'],
      order: { createdAt: 'DESC' },
      take: 50,
    });
  }

  // ── Bank transfer (havale / EFT) ────────────────────────────────────────
  //
  // A bank transfer has no callback: money arrives in a bank statement, not a
  // webhook. So the flow is deliberately two-phase — the customer creates a
  // *pending* order and an admin confirms it against the statement. Nothing is
  // granted until confirmation, and confirmation is the only place fulfilment
  // happens.

  getBankDetails() {
    return bankAccountDetails();
  }

  /**
   * Open an order and hand back the reference code the customer must quote in
   * the transfer description. Grants nothing on its own.
   */
  async createPaymentRequest(
    userId: string,
    input: { type: 'plan' | 'token_pack'; planKey?: string; packId?: string; yearly?: boolean },
  ): Promise<Payment> {
    const details = bankAccountDetails();
    if (!details.configured) {
      throw new BadRequestException(
        'Havale ile ödeme şu anda kullanılamıyor. Lütfen bizimle iletişime geçin.',
      );
    }

    // One open order at a time: a second pending row for the same user makes an
    // incoming transfer ambiguous to match.
    const existing = await this.paymentsRepository.findOne({
      where: { userId, status: PaymentStatus.PENDING, referenceCode: Not(IsNull()) },
    });
    if (existing) {
      throw new ConflictException(
        `Bekleyen bir ödemeniz var (${existing.referenceCode}). ` +
          'Devam etmek için onu tamamlayın veya iptal edin.',
      );
    }

    const draft =
      input.type === 'token_pack'
        ? await this.tokenPackOrder(input.packId)
        : await this.planOrder(input.planKey, input.yearly === true);

    const payment = this.paymentsRepository.create({
      userId,
      ...draft,
      currency: 'TRY',
      status: PaymentStatus.PENDING,
      paymentMethod: PaymentMethod.BANK_TRANSFER,
      referenceCode: generateReferenceCode(),
    });

    return this.paymentsRepository.save(payment);
  }

  private async tokenPackOrder(packId?: string): Promise<Partial<Payment>> {
    if (!packId) throw new BadRequestException('Token paketi seçilmedi');

    const pack = await this.tokenPacksRepository.findOne({ where: { id: packId, active: true } });
    if (!pack) throw new NotFoundException('Token paketi bulunamadı');

    // Amount and token count are snapshotted, so editing the catalog later
    // cannot change what an already-placed order is worth.
    return {
      tokenPackId: pack.id,
      tokens: Number(pack.tokens),
      amount: Number(pack.priceTry),
      notes: `${pack.name} token paketi`,
    };
  }

  private async planOrder(planKey: string | undefined, yearly: boolean): Promise<Partial<Payment>> {
    if (!planKey) throw new BadRequestException('Plan seçilmedi');

    const plan = await this.plansRepository.findOne({ where: { key: planKey } });
    if (!plan) throw new NotFoundException('Plan bulunamadı');

    const amount = yearly ? Number(plan.price?.yearly ?? 0) : Number(plan.price?.monthly ?? 0);
    if (amount <= 0) {
      throw new BadRequestException('Bu plan için havale ile ödeme alınamıyor.');
    }

    return {
      planId: plan.id,
      amount,
      billingPeriod: yearly ? BillingPeriod.YEARLY : BillingPeriod.MONTHLY,
      notes: `${plan.name} planı (${yearly ? 'yıllık' : 'aylık'})`,
    };
  }

  async listMyPayments(userId: string): Promise<Payment[]> {
    return this.paymentsRepository.find({
      where: { userId },
      relations: ['plan', 'tokenPack'],
      order: { createdAt: 'DESC' },
      take: 50,
    });
  }

  async cancelPaymentRequest(userId: string, paymentId: string): Promise<void> {
    const result = await this.paymentsRepository.update(
      { id: paymentId, userId, status: PaymentStatus.PENDING },
      { status: PaymentStatus.CANCELLED, reviewedAt: new Date() },
    );
    if (!result.affected) {
      throw new NotFoundException('İptal edilebilecek bekleyen bir ödeme bulunamadı');
    }
  }

  /** The admin inbox: orders waiting to be matched against the bank statement. */
  async listPendingPayments(): Promise<Payment[]> {
    return this.paymentsRepository.find({
      where: { status: PaymentStatus.PENDING, referenceCode: Not(IsNull()) },
      relations: ['user', 'plan', 'tokenPack'],
      order: { createdAt: 'ASC' },
    });
  }

  /**
   * Confirm that the money arrived, then fulfil the order.
   *
   * The status transition is a conditional UPDATE rather than a read-then-write:
   * two admins confirming the same transfer at once would otherwise both pass the
   * check and credit the tokens twice. Only the update that actually moved the
   * row from `pending` proceeds to fulfilment.
   */
  async confirmPayment(paymentId: string, adminId: string, note?: string): Promise<Payment> {
    // Claim and fulfil in **one** transaction. These used to be separate: the
    // row flipped pending → completed, and if fulfilment then threw, the
    // customer held nothing while the payment read as paid — and since the
    // claim is conditional on `pending`, no admin could confirm it again.
    // Money in, nothing out, no way back, which is the worst outcome a
    // bank-transfer flow has. Rolling back together returns it to `pending`
    // and the confirmation can simply be retried.
    const payment = await this.dataSource.transaction(async (manager) => {
      const claimed = await manager
        .createQueryBuilder()
        .update(Payment)
        .set({
          status: PaymentStatus.COMPLETED,
          paidAt: new Date(),
          reviewedAt: new Date(),
          reviewedById: adminId,
          ...(note ? { notes: note } : {}),
        })
        .where('id = :paymentId AND status = :pending', {
          paymentId,
          pending: PaymentStatus.PENDING,
        })
        .execute();

      if (!claimed.affected) {
        throw new ConflictException('Bu ödeme zaten işlenmiş veya bulunamadı');
      }

      const row = await manager.findOne(Payment, {
        where: { id: paymentId },
        relations: ['plan', 'tokenPack'],
      });
      if (!row) throw new NotFoundException('Ödeme bulunamadı');

      if (row.tokenPackId || row.tokens) {
        await this.creditTokensIn(
          manager,
          row.userId,
          Number(row.tokens ?? 0),
          Number(row.amount ?? 0),
          row.tokenPackId,
          `Havale onayı — ${row.referenceCode}`,
        );
      } else if (row.planId) {
        await this.activatePlan(manager, row);
      }

      return row;
    });

    this.logger.log(
      `Ödeme onaylandı: ${payment.referenceCode} (kullanıcı ${payment.userId}, ${payment.amount} TRY)`,
    );
    return payment;
  }

  async rejectPayment(paymentId: string, adminId: string, reason?: string): Promise<void> {
    const result = await this.paymentsRepository.update(
      { id: paymentId, status: PaymentStatus.PENDING },
      {
        status: PaymentStatus.FAILED,
        reviewedAt: new Date(),
        reviewedById: adminId,
        notes: reason ?? 'Ödeme doğrulanamadı',
      },
    );
    if (!result.affected) {
      throw new ConflictException('Bu ödeme zaten işlenmiş veya bulunamadı');
    }
  }

  /**
   * Start (or extend) a paid subscription. Extending from the current expiry
   * rather than from today means a customer who renews early keeps the days they
   * already paid for.
   */
  /**
   * Grant subscription time by hand.
   *
   * Payment is bank transfer: there is no gateway and no callback, so an
   * operator has to be able to put time on an account directly — a customer who
   * paid another way, a trial extension, an apology for an outage. Two things
   * keep that from being a back door.
   *
   * It **stacks**: `extensionBase` is shared with `activatePlan`, so a grant
   * adds to whatever the customer still has rather than resetting the clock to
   * "now + N" and quietly taking time they already paid for.
   *
   * It is **recorded**: a zero-amount `payments` row names the admin and the
   * reason, so the money view answers "where did this subscription come from"
   * for a comp exactly as it does for a transfer. Zero rather than an invented
   * figure, because `getActuals()` reads these rows — a comped month is no
   * revenue, and pretending otherwise would flatter the margin.
   */
  async extendSubscription(
    userId: string,
    options: { days: number; planId?: string; adminId: string; note?: string },
    now: Date = new Date(),
  ): Promise<Subscription> {
    const days = Number(options.days);
    if (!Number.isFinite(days) || !Number.isInteger(days) || days < 1 || days > MAX_GRANT_DAYS) {
      throw new BadRequestException(`Süre 1 ile ${MAX_GRANT_DAYS} gün arasında olmalıdır.`);
    }

    const user = await this.usersRepository.findOne({ where: { id: userId } });
    if (!user) throw new NotFoundException('Kullanıcı bulunamadı');

    // Read outside the lock only to resolve defaults and reject bad input
    // cheaply; the row the money is computed from is re-read under the lock.
    const existing = await this.subscriptionsRepository.findOne({
      where: { userId, status: SubscriptionStatus.ACTIVE },
      order: { startedAt: 'DESC' },
    });

    // Naming no plan means "more of what they already have".
    const planId = options.planId ?? existing?.planId ?? user.planId ?? null;
    if (!planId) {
      throw new BadRequestException('Bu kullanıcının planı yok, bir plan seçin.');
    }

    const plan = await this.plansRepository.findOne({ where: { id: planId } });
    if (!plan) throw new NotFoundException('Plan bulunamadı');

    // `autoRenew` is false for every bank-transfer subscription, so the period
    // only describes the grant. A year or more reads as yearly.
    const billingPeriod = days >= 365 ? BillingPeriod.YEARLY : BillingPeriod.MONTHLY;
    const reason = options.note?.trim();

    // The grant and the record of it are one write. The audit row used to be
    // saved after the transaction closed, so a failure in between left a
    // customer holding a subscription with nothing saying where it came from —
    // the one question a billing system has to answer about a comp.
    const subscription = await this.dataSource.transaction(async (manager) => {
      const current = await this.lockUserBilling(manager, userId);

      // Unlimited on *this* plan: there is nothing a day count can add, and
      // writing one would cap them. Moving them to another plan for a set time
      // is a different, deliberate thing and is allowed.
      const base = this.extensionBase(current, now);
      if (base === null && current?.planId === planId) {
        throw new BadRequestException(
          'Bu kullanıcının bu planda süresiz aboneliği var; gün eklemek onu sınırlandırır.',
        );
      }
      const expiresAt = new Date(base ?? now);
      expiresAt.setDate(expiresAt.getDate() + days);

      const created = await this.swapSubscription(manager, {
        userId,
        planId,
        billingPeriod,
        expiresAt,
        now,
        currentId: current?.id ?? null,
      });

      await manager.save(
        manager.create(Payment, {
          userId,
          planId,
          subscriptionId: created.id,
          amount: 0,
          currency: 'TRY',
          status: PaymentStatus.COMPLETED,
          billingPeriod,
          paidAt: now,
          reviewedAt: now,
          reviewedById: options.adminId,
          referenceCode: `MANUAL-${randomBytes(6).toString('hex').toUpperCase()}`,
          notes: `Manuel süre ekleme: ${days} gün${reason ? ` — ${reason}` : ''}`,
        }),
      );

      return created;
    });

    this.logger.log(
      `Manuel süre eklendi: kullanıcı ${userId}, ${days} gün, plan ${planId}, admin ${options.adminId}`,
    );

    return subscription;
  }

  /**
   * Serialise everything that changes a user's subscription.
   *
   * Reading the current row before the transaction and writing after it is
   * read-then-write under contention: two grants landing together — two
   * admins, or a grant racing a confirmed transfer — both saw the same row,
   * both computed from the same base, and both inserted. The result is two
   * ACTIVE subscriptions and a customer silently losing the time one of them
   * granted. Locking the user row holds both writers in line for the length of
   * the write; migration 008 adds a partial unique index as the backstop.
   *
   * Returns the active subscription as seen *under* the lock, which is the row
   * the new expiry has to be computed from.
   */
  private async lockUserBilling(
    manager: EntityManager,
    userId: string,
  ): Promise<Subscription | null> {
    await manager.findOne(User, {
      where: { id: userId },
      lock: { mode: 'pessimistic_write' },
    });

    return manager.findOne(Subscription, {
      where: { userId, status: SubscriptionStatus.ACTIVE },
      order: { startedAt: 'DESC' },
    });
  }

  /**
   * Where an extension starts counting. Remaining time is never lost — a
   * renewal or a grant stacks on an unexpired subscription.
   *
   * `null` is returned for a subscription with no `expires_at`, which
   * `getEntitlement` reads as never expiring. That is the most valuable state a
   * customer can be in, so it is reported rather than folded into a date:
   * computing "now + a month" from it would quietly convert a lifetime account
   * into a dated one.
   */
  private extensionBase(current: Subscription | null, now: Date): Date | null {
    if (current && current.expiresAt === null) return null;
    return current?.expiresAt && new Date(current.expiresAt) > now
      ? new Date(current.expiresAt)
      : new Date(now);
  }

  /**
   * Retire the old subscription and write the new one, inside a caller's
   * transaction. One ACTIVE row per user is an invariant the entitlement check
   * relies on, so both paths that create a subscription go through here.
   */
  private async swapSubscription(
    manager: EntityManager,
    opts: {
      userId: string;
      planId: string;
      billingPeriod: BillingPeriod;
      expiresAt: Date | null;
      now: Date;
      currentId: string | null;
    },
  ): Promise<Subscription> {
    if (opts.currentId) {
      await manager.update(
        Subscription,
        { id: opts.currentId },
        { status: SubscriptionStatus.EXPIRED, cancelledAt: opts.now },
      );
    }

    const subscription = await manager.save(
      manager.create(Subscription, {
        userId: opts.userId,
        planId: opts.planId,
        status: SubscriptionStatus.ACTIVE,
        billingPeriod: opts.billingPeriod,
        startedAt: opts.now,
        expiresAt: opts.expiresAt,
        autoRenew: false, // bank transfer is collected manually each period
      }),
    );

    // Clear the trial: the user is on a paid plan now.
    await manager.update(User, { id: opts.userId }, { planId: opts.planId, trialEndsAt: null });

    return subscription as Subscription;
  }

  /** Runs inside the caller's transaction, so fulfilment and the claim commit together. */
  private async activatePlan(manager: EntityManager, payment: Payment): Promise<void> {
    const yearly = payment.billingPeriod === BillingPeriod.YEARLY;

    const now = new Date();

    await (async () => {
      // Shared with `extendSubscription`: the row the new expiry is computed
      // from is read under the lock, remaining time is never destroyed, and one
      // ACTIVE row per user is an invariant the entitlement check relies on.
      // Two copies of any of those rules is two places to get a customer's
      // balance wrong — and two admins confirming two transfers for the same
      // user at once is exactly how that happens.
      const current = await this.lockUserBilling(manager, payment.userId);

      // A customer who already never expires keeps that; billing them a month
      // must not take their unlimited access away.
      //
      // But unlimited access belongs to the plan it was granted on, not to the
      // account. Carrying it across a plan change would sell one month of the
      // expensive plan and deliver it forever.
      const base = this.extensionBase(current, now);
      const keepsUnlimited = base === null && current?.planId === payment.planId;
      const expiresAt = keepsUnlimited ? null : new Date(base ?? now);
      if (expiresAt) {
        if (yearly) expiresAt.setFullYear(expiresAt.getFullYear() + 1);
        else expiresAt.setMonth(expiresAt.getMonth() + 1);
      }

      const subscription = await this.swapSubscription(manager, {
        userId: payment.userId,
        planId: payment.planId!,
        billingPeriod: yearly ? BillingPeriod.YEARLY : BillingPeriod.MONTHLY,
        expiresAt,
        now,
        currentId: current?.id ?? null,
      });

      await manager.update(Payment, { id: payment.id }, { subscriptionId: subscription.id });
    })();
  }

  /** Orders abandoned past the quote window, so the inbox stays meaningful. */
  async expireStalePaymentRequests(): Promise<number> {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - PAYMENT_REQUEST_TTL_DAYS);

    const result = await this.paymentsRepository
      .createQueryBuilder()
      .update(Payment)
      .set({ status: PaymentStatus.CANCELLED, notes: 'Süresi doldu' })
      .where('status = :pending AND "createdAt" < :cutoff', {
        pending: PaymentStatus.PENDING,
        cutoff,
      })
      .execute();

    return result.affected ?? 0;
  }

  private async tokensUsedThisMonth(userId: string): Promise<number> {
    const ledger = await this.usageLedgerRepository.findOne({
      where: { userId, month: this.currentMonth() },
    });
    if (!ledger) return 0;
    return Number(ledger.tokensIn ?? 0) + Number(ledger.tokensOut ?? 0);
  }

  /** Read a plan's commercial shape, falling back to the blueprint for legacy rows. */
  private planShape(plan: PlanDefinition | null) {
    if (!plan) return { ...FREE_FALLBACK };

    const features: any = plan.features ?? {};
    const blueprint = PLAN_BLUEPRINTS.find((b) => b.level === (plan.level as any));

    const allowedTiers: ModelTier[] = Array.isArray(features.allowedTiers)
      ? features.allowedTiers.map((t: string) => normalizeTier(t)).filter(Boolean)
      : (blueprint?.allowedTiers ?? FREE_FALLBACK.allowedTiers);

    const rawAllowance = features.maxTokensPerMonth;
    const tokenAllowance =
      rawAllowance === 'unlimited'
        ? Number.MAX_SAFE_INTEGER
        : Number(rawAllowance ?? blueprint?.tokenAllowance ?? 0);

    return {
      level: plan.level as string,
      tokenAllowance,
      allowedTiers: allowedTiers.length ? allowedTiers : FREE_FALLBACK.allowedTiers,
      defaultTier:
        normalizeTier(features.defaultTier) ?? blueprint?.defaultTier ?? FREE_FALLBACK.defaultTier,
      maxWorkspaces: (features.maxWorkspaces ?? blueprint?.maxWorkspaces ?? 1) as
        | number
        | 'unlimited',
    };
  }

  /** Entitlement of the free trial, straight from the catalog blueprint. */
  private trialShape() {
    const blueprint = PLAN_BLUEPRINTS.find((b) => b.level === 'trial');
    if (!blueprint) return { ...FREE_FALLBACK };

    return {
      level: blueprint.level as string,
      tokenAllowance: blueprint.tokenAllowance,
      allowedTiers: blueprint.allowedTiers,
      defaultTier: blueprint.defaultTier,
      maxWorkspaces: blueprint.maxWorkspaces,
    };
  }

  private currentMonth(): string {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  }
}
