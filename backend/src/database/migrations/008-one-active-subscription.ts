import { SchemaStatement } from '../schema-migrator.service';

/**
 * One active subscription per user, enforced by the database.
 *
 * `getEntitlement()` reads "the user's active subscription" as a single row.
 * Both paths that create one — a confirmed transfer and an admin grant — now
 * take a `FOR UPDATE` lock on the user before reading the row they replace, so
 * two writers cannot both see the same current subscription and both insert.
 * This index is the backstop: a lock only serialises the writers that take it,
 * and a future path that forgets to would otherwise corrupt a customer's
 * balance silently.
 *
 * The dedupe runs first, because the index cannot be created while duplicates
 * exist — and duplicates are exactly what the unguarded code could leave. The
 * newest row wins and carries the furthest expiry, so no paid time is lost.
 */
export const ONE_ACTIVE_SUBSCRIPTION_008: SchemaStatement[] = [
  {
    // Keep the most valuable active row per user; retire the rest. `expires_at`
    // rather than `started_at`, so a shorter row started later cannot shorten
    // what the customer has — and NULLS FIRST, because `getEntitlement` reads a
    // null `expires_at` as never expiring. Ranking it last would retire a
    // lifetime subscription in favour of one that ends next month.
    sql: `UPDATE subscriptions s
             SET status = 'expired',
                 cancelled_at = COALESCE(s.cancelled_at, now())
            FROM (
              SELECT id,
                     ROW_NUMBER() OVER (
                       PARTITION BY user_id
                       ORDER BY expires_at DESC NULLS FIRST, started_at DESC, id
                     ) AS rn
                FROM subscriptions
               WHERE status = 'active'
            ) ranked
           WHERE ranked.id = s.id
             AND ranked.rn > 1`,
    optional: true,
  },
  {
    sql: `CREATE UNIQUE INDEX IF NOT EXISTS idx_subscriptions_one_active
          ON subscriptions (user_id)
          WHERE status = 'active'`,
    optional: true,
  },
];
