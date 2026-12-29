import { z } from "zod";

export const checkoutSchema = z
  .object({
    plan: z.enum(["elite_collector"]).default("elite_collector"),
    successUrl: z.string().url().optional(),
    cancelUrl: z.string().url().optional()
  })
  .strict()
  .default({});

export type CheckoutInput = z.infer<typeof checkoutSchema>;

export const portalSchema = z
  .object({
    returnUrl: z.string().url().optional()
  })
  .strict()
  .default({});

export type PortalInput = z.infer<typeof portalSchema>;

export const subscriptionPlans = ["standard", "collector", "elite_collector"] as const;

export type SubscriptionPlan = (typeof subscriptionPlans)[number];

const normalizePlanName = (value: unknown): SubscriptionPlan | undefined => {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalized = value.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (["standard", "free", "basic", "starter"].includes(normalized)) {
    return "standard";
  }
  if (normalized === "collector") {
    return "collector";
  }
  if (["elite_collector", "elite", "paid", "pro", "premium", "plus"].includes(normalized)) {
    return "elite_collector";
  }
  return undefined;
};

export const changePlanSchema = z.preprocess(
  (value) => {
    const body =
      typeof value === "object" && value !== null && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {};
    const rawPlan = body.plan ?? body.planId ?? body.plan_id ?? body.tier ?? body.newPlan;
    const plan = normalizePlanName(rawPlan);
    const provider =
      typeof body.provider === "string" && body.provider.trim()
        ? body.provider.trim().toLowerCase()
        : undefined;
    const revenuecatAppUserId =
      typeof (body.revenuecatAppUserId ?? body.appUserId ?? body.app_user_id) === "string"
        ? String(body.revenuecatAppUserId ?? body.appUserId ?? body.app_user_id).trim() || undefined
        : undefined;
    const revenuecatProductId =
      typeof (body.revenuecatProductId ?? body.productId ?? body.product_id) === "string"
        ? String(body.revenuecatProductId ?? body.productId ?? body.product_id).trim() || undefined
        : undefined;
    const currentPeriodEnd =
      typeof (body.currentPeriodEnd ?? body.expiresAt ?? body.expires_at) === "string"
        ? String(body.currentPeriodEnd ?? body.expiresAt ?? body.expires_at).trim() || undefined
        : undefined;
    const cancelAtPeriodEnd =
      typeof body.cancelAtPeriodEnd === "boolean" ? body.cancelAtPeriodEnd : undefined;

    return {
      ...(plan !== undefined ? { plan } : {}),
      ...(provider !== undefined ? { provider } : {}),
      ...(revenuecatAppUserId !== undefined ? { revenuecatAppUserId } : {}),
      ...(revenuecatProductId !== undefined ? { revenuecatProductId } : {}),
      ...(currentPeriodEnd !== undefined ? { currentPeriodEnd } : {}),
      ...(cancelAtPeriodEnd !== undefined ? { cancelAtPeriodEnd } : {})
    };
  },
  z.object({
    plan: z.enum(subscriptionPlans),
    provider: z.string().trim().min(1).max(40).optional(),
    revenuecatAppUserId: z.string().trim().min(1).max(200).optional(),
    revenuecatProductId: z.string().trim().min(1).max(200).optional(),
    currentPeriodEnd: z.string().trim().min(1).max(80).optional(),
    cancelAtPeriodEnd: z.boolean().optional()
  })
);

export type ChangePlanInput = z.infer<typeof changePlanSchema>;

export const invoiceStatuses = ["paid", "pending", "failed"] as const;

export type InvoiceStatus = (typeof invoiceStatuses)[number];

const normalizeInvoiceStatus = (value: unknown): InvoiceStatus | undefined => {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalized = value.trim().toLowerCase();
  if (["paid", "succeeded", "success", "successful", "completed", "complete", "active", "purchased"].includes(normalized)) {
    return "paid";
  }
  if (["pending", "processing", "open", "draft", "requires_action"].includes(normalized)) {
    return "pending";
  }
  if (["failed", "failure", "error", "canceled", "cancelled", "declined", "void", "uncollectible"].includes(normalized)) {
    return "failed";
  }
  return undefined;
};

const firstString = (...values: unknown[]): string | undefined => {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return undefined;
};

export const createInvoiceSchema = z.preprocess(
  (value) => {
    const body =
      typeof value === "object" && value !== null && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {};
    const rawPlan = body.plan ?? body.planId ?? body.plan_id ?? body.tier;
    const plan = normalizePlanName(rawPlan);
    const rawStatus = body.status ?? body.paymentStatus ?? body.payment_status;
    const status = normalizeInvoiceStatus(rawStatus) ?? rawStatus;
    const result: Record<string, unknown> = {
      amount: body.amount ?? body.price ?? body.total,
      currency: firstString(body.currency, body.currencyCode, body.currency_code),
      status,
      planName: firstString(body.planName, body.plan_name, typeof rawPlan === "string" && !plan ? rawPlan : undefined),
      plan,
      invoiceUrl: firstString(body.invoiceUrl, body.invoice_url, body.receiptUrl, body.receipt_url),
      provider: firstString(body.provider, body.store)?.toLowerCase(),
      transactionId: firstString(
        body.transactionId,
        body.transaction_id,
        body.purchaseId,
        body.orderId,
        body.paymentIntentId
      ),
      productId: firstString(body.productId, body.product_id, body.revenuecatProductId),
      periodStart: firstString(body.periodStart, body.period_start, body.purchasedAt, body.purchased_at),
      periodEnd: firstString(body.periodEnd, body.period_end, body.expiresAt, body.expires_at)
    };
    return Object.fromEntries(Object.entries(result).filter(([, entry]) => entry !== undefined));
  },
  z.object({
    amount: z.coerce.number().min(0).max(1_000_000),
    currency: z
      .string()
      .trim()
      .regex(/^[A-Za-z]{3}$/, "Currency must be a 3-letter ISO code.")
      .transform((value) => value.toUpperCase())
      .default("USD"),
    status: z.enum(invoiceStatuses).default("paid"),
    planName: z.string().trim().min(1).max(120).optional(),
    plan: z.enum(subscriptionPlans).optional(),
    invoiceUrl: z.string().trim().url().max(2000).optional(),
    provider: z.string().trim().min(1).max(40).optional(),
    transactionId: z.string().trim().min(1).max(200).optional(),
    productId: z.string().trim().min(1).max(200).optional(),
    periodStart: z.string().trim().datetime({ offset: true }).optional(),
    periodEnd: z.string().trim().datetime({ offset: true }).optional()
  })
);

export type CreateInvoiceInput = z.infer<typeof createInvoiceSchema>;
