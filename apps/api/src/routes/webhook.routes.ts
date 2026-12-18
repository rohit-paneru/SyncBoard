import type { FastifyInstance } from "fastify";
import { processStripeWebhook } from "../services/billing.service.js";

export async function webhookRoutes(app: FastifyInstance): Promise<void> {
  // Preserve raw Buffer body exclusively for Stripe HMAC-SHA256 verification
  app.addContentTypeParser(
    "application/json",
    { parseAs: "buffer" },
    (_req, body, done) => {
      done(null, body);
    }
  );

  app.post("/stripe", async (request, reply) => {
    const signature = request.headers["stripe-signature"];
    if (typeof signature !== "string") {
      return reply.code(400).send({ error: "Missing stripe-signature header" });
    }

    const rawBody = request.body as Buffer;
    try {
      const result = await processStripeWebhook(rawBody, signature);
      return reply.code(200).send({ received: true, ...result });
    } catch (err) {
      request.log.warn({ err }, "Stripe webhook signature or processing error");
      return reply.code(400).send({
        error: err instanceof Error ? err.message : "Webhook verification failed",
      });
    }
  });
}
