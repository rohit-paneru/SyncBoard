import Stripe from "stripe";
import { getEnv } from "../config/env.js";
import { withTransaction } from "../db/pool.js";
import { getRedisClient } from "../redis/client.js";

let stripeClient: Stripe | null = null;

export function getStripeClient(): Stripe {
  if (!stripeClient) {
    const env = getEnv();
    stripeClient = new Stripe(env.STRIPE_SECRET_KEY);
  }
  return stripeClient;
}

export async function createUpgradeCheckoutSession(params: {
  workspaceId: string;
  actorEmail: string;
  successUrl: string;
  cancelUrl: string;
}): Promise<{ url: string | null; sessionId: string }> {
  const env = getEnv();
  const stripe = getStripeClient();

  const session = await stripe.checkout.sessions.create({
    mode: "subscription",
    customer_email: params.actorEmail,
    line_items: [{ price: env.STRIPE_PRO_PRICE_ID, quantity: 1 }],
    success_url: params.successUrl,
    cancel_url: params.cancelUrl,
    metadata: { workspaceId: params.workspaceId },
    subscription_data: {
      metadata: { workspaceId: params.workspaceId },
    },
  });

  return { url: session.url, sessionId: session.id };
}

/**
 * Verifies Stripe HMAC-SHA256 signature against the raw payload buffer,
 * deduplicates via `webhook_events.provider_event_id` UNIQUE constraint,
 * and enforces event timestamp ordering (`last_stripe_event_at < eventCreatedAt`).
 */
export async function processStripeWebhook(
  rawBody: Buffer,
  signatureHeader: string
): Promise<{ status: "processed" | "duplicate" | "ignored" }> {
  const env = getEnv();
  const stripe = getStripeClient();

  const event = stripe.webhooks.constructEvent(
    rawBody,
    signatureHeader,
    env.STRIPE_WEBHOOK_SECRET
  );

  const eventCreatedAt = new Date(event.created * 1000);

  const outcome = await withTransaction(async (client) => {
    // 1. Atomic Idempotency Check
    const dedup = await client.query<{ id: string }>(
      `INSERT INTO webhook_events (provider, provider_event_id, event_type, event_created_at)
       VALUES ('stripe', $1, $2, $3)
       ON CONFLICT (provider_event_id) DO NOTHING
       RETURNING id`,
      [event.id, event.type, eventCreatedAt]
    );

    if (dedup.rowCount === 0) {
      return { status: "duplicate" as const, workspaceId: null };
    }

    // 2. Apply state transition with out-of-order timestamp protection
    if (event.type === "checkout.session.completed") {
      const session = event.data.object as Stripe.Checkout.Session;
      const workspaceId = session.metadata?.workspaceId;
      if (!workspaceId) return { status: "ignored" as const, workspaceId: null };

      await client.query(
        `INSERT INTO subscriptions (
           workspace_id, stripe_customer_id, stripe_subscription_id, status, plan_tier, last_stripe_event_at
         ) VALUES ($1, $2, $3, 'active', 'PRO', $4)
         ON CONFLICT (workspace_id) DO UPDATE SET
           stripe_customer_id = EXCLUDED.stripe_customer_id,
           stripe_subscription_id = EXCLUDED.stripe_subscription_id,
           status = 'active',
           plan_tier = 'PRO',
           last_stripe_event_at = EXCLUDED.last_stripe_event_at,
           updated_at = NOW()
         WHERE subscriptions.last_stripe_event_at < EXCLUDED.last_stripe_event_at`,
        [
          workspaceId,
          typeof session.customer === "string" ? session.customer : null,
          typeof session.subscription === "string" ? session.subscription : null,
          eventCreatedAt,
        ]
      );

      await client.query(
        `UPDATE workspaces SET plan_tier = 'PRO' WHERE id = $1`,
        [workspaceId]
      );
      return { status: "processed" as const, workspaceId };
    }

    if (
      event.type === "customer.subscription.updated" ||
      event.type === "customer.subscription.deleted"
    ) {
      const sub = event.data.object as Stripe.Subscription;
      const workspaceId = sub.metadata?.workspaceId;
      if (!workspaceId) return { status: "ignored" as const, workspaceId: null };

      const active = sub.status === "active" || sub.status === "trialing";
      const planTier = active ? "PRO" : "FREE";

      const updated = await client.query(
        `UPDATE subscriptions
         SET status = $1,
             plan_tier = $2,
             last_stripe_event_at = $3,
             updated_at = NOW()
         WHERE workspace_id = $4
           AND last_stripe_event_at < $3`,
        [sub.status, planTier, eventCreatedAt, workspaceId]
      );

      if ((updated.rowCount ?? 0) > 0) {
        await client.query(
          `UPDATE workspaces SET plan_tier = $1 WHERE id = $2`,
          [planTier, workspaceId]
        );
      }

      return { status: "processed" as const, workspaceId };
    }

    return { status: "ignored" as const, workspaceId: null };
  });

  if (outcome.workspaceId) {
    try {
      await getRedisClient().del(`plan:${outcome.workspaceId}`);
    } catch {
      // Ignore cache invalidation failure
    }
  }

  return { status: outcome.status };
}
