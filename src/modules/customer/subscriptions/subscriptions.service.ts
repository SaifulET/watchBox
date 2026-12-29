import { createHmac, timingSafeEqual } from "node:crypto";
import mongoose from "mongoose";
import {
  AuthenticationError,
  ConflictError,
  ResourceNotFoundError,
  ValidationError
} from "../../../common/errors/app-error.js";
import { getEnv } from "../../../config/env.js";
import { getPaymentConfig } from "../../../config/payment.config.js";
import {
  createPaymentProvider,
  type PaymentProvider
} from "../../../infrastructure/external/stripe/stripe-provider.js";
import { CustomerAccountModel } from "../auth/auth.model.js";
import { PurchasesService } from "../purchases/purchases.service.js";
import {
  GeneratedApiRecordModel,
  type GeneratedApiRecordDocument
} from "../../generated-api/generated-api.model.js";
import type {
  ChangePlanInput,
  CheckoutInput,
  CreateInvoiceInput,
  InvoiceStatus,
  PortalInput
} from "./subscriptions.validation.js";
import {
  extractRevenueCatEvent,
  mapRevenueCatEvent,
  revenueCatUserCandidates,
  verifyRevenueCatAuthorization,
  type RevenueCatEvent
} from "./revenuecat-webhook.js";

type StripeEvent = {
  id: string;
  type: string;
  data: {
    object: Record<string, unknown>;
  };
};

const elitePlan = {
  id: "elite_collector",
  name: "Elite Collector",
  price: 29.99,
  currency: "USD",
  interval: "month",
  features: [
    "Unlimited Reference Searches",
    "All Time Historical Indexing",
    "AI Image Recognition Search",
    "Market Sparklines & Trends",
    "Auction Results Integration",
    "Personalized Portfolio Analytics"
  ]
};

const collectorPlan = {
  id: "collector",
  name: "Collector",
  price: 14.99,
  currency: "USD",
  interval: "month",
  features: [
    "Unlimited Reference Searches",
    "All Time Historical Indexing",
    "Market Sparklines & Trends",
    "Watch Price Alerts"
  ]
};

const standardPlan = {
  id: "standard",
  name: "Standard",
  price: 0,
  currency: "USD",
  interval: "forever",
  features: ["5 Monthly Reference Searches", "3 Months Historical Indexing"]
};

const stringValue = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

const numberValue = (value: unknown): number | undefined => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
};

const FREE_MONTHLY_SEARCH_LIMIT = 5;

const serializeSubscription = (record: GeneratedApiRecordDocument | null) => {
  const rawPlan = record?.data.plan;
  const plan =
    rawPlan === "elite_collector"
      ? "elite_collector"
      : rawPlan === "collector"
        ? "collector"
        : "standard";
  const status = record?.status ?? "active";
  const isPaid =
    (plan === "elite_collector" || plan === "collector") &&
    !["expired", "canceled", "cancelled"].includes(status);
  const planName =
    plan === "elite_collector"
      ? elitePlan.name
      : plan === "collector"
        ? collectorPlan.name
        : standardPlan.name;
  const tier = !isPaid ? "free" : plan === "collector" ? "collector" : "paid";
  return {
    plan,
    planName,
    tier,
    isPaid,
    status,
    provider:
      record?.data.provider ??
      (record?.data.revenuecatAppUserId
        ? "revenuecat"
        : record?.data.stripeSubscriptionId
          ? "stripe"
          : null),
    stripeCustomerId: record?.data.stripeCustomerId ?? null,
    stripeSubscriptionId: record?.data.stripeSubscriptionId ?? null,
    revenuecatAppUserId: record?.data.revenuecatAppUserId ?? null,
    revenuecatProductId: record?.data.revenuecatProductId ?? null,
    currentPeriodEnd: record?.data.currentPeriodEnd ?? null,
    cancelAtPeriodEnd: record?.data.cancelAtPeriodEnd ?? false
  };
};

type InvoiceData = {
  amount: number;
  currency: string;
  status: InvoiceStatus;
  planName: string;
  plan?: string | undefined;
  invoiceUrl?: string | undefined;
  provider: string;
  transactionId?: string | undefined;
  productId?: string | undefined;
  periodStart?: string | undefined;
  periodEnd?: string | undefined;
};

const planDisplayName = (plan: unknown): string | undefined =>
  plan === "elite_collector"
    ? elitePlan.name
    : plan === "collector"
      ? collectorPlan.name
      : plan === "standard"
        ? standardPlan.name
        : undefined;

const roundMoney = (value: number): number => Math.round(value * 100) / 100;

const serializeInvoice = (record: GeneratedApiRecordDocument) => {
  const data = record.data ?? {};
  const invoiceUrl = stringValue(data.invoiceUrl);
  return {
    id: record._id.toString(),
    amount: numberValue(data.amount) ?? 0,
    currency: stringValue(data.currency) ?? "USD",
    status: (stringValue(data.status) ?? record.status) as InvoiceStatus,
    planName: stringValue(data.planName) ?? elitePlan.name,
    createdAt: (record.createdAt ?? new Date()).toISOString(),
    ...(invoiceUrl ? { invoiceUrl } : {}),
    plan: stringValue(data.plan) ?? null,
    provider: stringValue(data.provider) ?? null,
    transactionId: stringValue(data.transactionId) ?? null,
    productId: stringValue(data.productId) ?? null,
    periodStart: stringValue(data.periodStart) ?? null,
    periodEnd: stringValue(data.periodEnd) ?? null
  };
};

const INVOICE_LIST_LIMIT = 200;

const revenueCatPaidEventTypes = new Set([
  "INITIAL_PURCHASE",
  "RENEWAL",
  "PRODUCT_CHANGE",
  "NON_RENEWING_PURCHASE"
]);

export class SubscriptionsService {
  private readonly payments: PaymentProvider;

  public constructor(paymentProvider?: PaymentProvider) {
    this.payments = paymentProvider ?? createPaymentProvider();
  }

  public plans() {
    return {
      currentDefault: "standard",
      plans: [standardPlan, collectorPlan, elitePlan]
    };
  }

  public async status(userId: string) {
    const record = await this.subscriptionForUser(userId);
    return serializeSubscription(record);
  }

  public async changePlan(userId: string, input: ChangePlanInput) {
    const account = await CustomerAccountModel.findOne({ _id: userId, deletedAt: null }).select("_id");
    if (!account) {
      throw new ResourceNotFoundError("User not found.");
    }
    const updateData: Record<string, unknown> = {
      plan: input.plan,
      provider: input.provider ?? (input.revenuecatProductId || input.revenuecatAppUserId ? "revenuecat" : "app"),
      cancelAtPeriodEnd: input.cancelAtPeriodEnd ?? false
    };
    if (input.revenuecatAppUserId) {
      updateData.revenuecatAppUserId = input.revenuecatAppUserId;
    }
    if (input.revenuecatProductId) {
      updateData.revenuecatProductId = input.revenuecatProductId;
    }
    if (input.currentPeriodEnd) {
      updateData.currentPeriodEnd = input.currentPeriodEnd;
    }
    await this.upsertSubscription(
      userId,
      updateData,
      "customer-subscriptions.change-plan",
      "active",
      input.provider === "revenuecat" ? "revenuecat" : "customer"
    );
    const updated = await this.subscriptionForUser(userId);
    return serializeSubscription(updated);
  }

  public async usage(userId: string) {
    const subscription = serializeSubscription(await this.subscriptionForUser(userId));
    const now = new Date();
    const periodStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0));
    const periodEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 0, 0, 0));

    const [monthlySearches, savedSearchesCount, savedWatchesCount, listingsCount] = await Promise.all([
      GeneratedApiRecordModel.countDocuments({
        resource: "search-history",
        ownerId: userId,
        createdAt: mongoose.trusted({ $gte: periodStart, $lt: periodEnd })
      }),
      GeneratedApiRecordModel.countDocuments({
        resource: "saved-searches",
        ownerId: userId,
        deletedAt: null
      }),
      GeneratedApiRecordModel.countDocuments({
        resource: "saved-watches",
        ownerId: userId,
        deletedAt: null
      }),
      GeneratedApiRecordModel.countDocuments({
        resource: "listings",
        ownerId: userId,
        deletedAt: null
      })
    ]);

    const searchLimit = subscription.isPaid ? null : FREE_MONTHLY_SEARCH_LIMIT;
    const searchesRemaining =
      searchLimit === null ? null : Math.max(0, searchLimit - monthlySearches);

    return {
      plan: subscription.plan,
      planName: subscription.planName,
      tier: subscription.tier,
      isPaid: subscription.isPaid,
      status: subscription.status,
      periodStart: periodStart.toISOString(),
      periodEnd: periodEnd.toISOString(),
      searchesUsed: monthlySearches,
      searchLimit,
      searchesRemaining,
      unlimited: subscription.isPaid,
      savedSearchesCount,
      savedWatchesCount,
      listingsCount
    };
  }

  public async listInvoices(userId: string) {
    const records = await GeneratedApiRecordModel.find({
      resource: "invoices",
      ownerId: userId,
      deletedAt: null
    })
      .sort({ createdAt: -1 })
      .limit(INVOICE_LIST_LIMIT);
    return records.map(serializeInvoice);
  }

  public async getInvoice(userId: string, invoiceId: string) {
    if (!mongoose.isValidObjectId(invoiceId)) {
      throw new ResourceNotFoundError("Invoice not found.");
    }
    const record = await GeneratedApiRecordModel.findOne({
      _id: invoiceId,
      resource: "invoices",
      ownerId: userId,
      deletedAt: null
    });
    if (!record) {
      throw new ResourceNotFoundError("Invoice not found.");
    }
    return serializeInvoice(record);
  }

  public async createInvoice(userId: string, input: CreateInvoiceInput) {
    const account = await CustomerAccountModel.findOne({ _id: userId, deletedAt: null }).select("_id");
    if (!account) {
      throw new ResourceNotFoundError("User not found.");
    }
    const subscription = await this.subscriptionForUser(userId);
    const plan = input.plan ?? stringValue(subscription?.data.plan);
    const result = await this.upsertInvoice(
      userId,
      {
        amount: roundMoney(input.amount),
        currency: input.currency,
        status: input.status,
        planName: input.planName ?? planDisplayName(plan) ?? elitePlan.name,
        plan,
        invoiceUrl: input.invoiceUrl,
        provider: input.provider ?? "app",
        transactionId: input.transactionId,
        productId: input.productId,
        periodStart: input.periodStart,
        periodEnd: input.periodEnd
      },
      "customer",
      false
    );
    return { invoice: serializeInvoice(result.record), created: result.created };
  }

  public async checkout(userId: string, input: CheckoutInput) {
    const env = getEnv();
    const config = getPaymentConfig();
    if (!config.stripeElitePriceId) {
      throw new ConflictError("Stripe Elite price ID is required.");
    }
    const account = await CustomerAccountModel.findOne({ _id: userId, deletedAt: null });
    if (!account) {
      throw new ResourceNotFoundError("User not found.");
    }
    const subscription = await this.subscriptionForUser(userId);
    const stripeCustomerId =
      stringValue(subscription?.data.stripeCustomerId) ??
      (
        await this.payments.createCustomer({
          email: account.email,
          name: account.displayName,
          metadata: { userId }
        })
      ).id;
    await this.upsertSubscription(
      userId,
      {
        plan: subscription?.data.plan ?? "standard",
        stripeCustomerId
      },
      "customer-subscriptions.customer-linked",
      "active"
    );
    const session = await this.payments.createCheckoutSession({
      customerId: stripeCustomerId,
      priceId: config.stripeElitePriceId,
      successUrl: input.successUrl ?? `${env.WEB_APP_URL.replace(/\/+$/, "")}/subscription/success`,
      cancelUrl: input.cancelUrl ?? `${env.WEB_APP_URL.replace(/\/+$/, "")}/subscription/cancel`,
      clientReferenceId: userId,
      metadata: {
        userId,
        plan: input.plan
      }
    });
    return {
      plan: input.plan,
      checkoutSessionId: session.id,
      url: session.url
    };
  }

  public async portal(userId: string, input: PortalInput) {
    const env = getEnv();
    const subscription = await this.subscriptionForUser(userId);
    const stripeCustomerId = stringValue(subscription?.data.stripeCustomerId);
    if (!stripeCustomerId) {
      throw new ConflictError("No Stripe customer exists for this user.");
    }
    return this.payments.createBillingPortalSession({
      customerId: stripeCustomerId,
      returnUrl: input.returnUrl ?? `${env.WEB_APP_URL.replace(/\/+$/, "")}/account/subscription`
    });
  }

  public async handleStripeWebhook(
    rawBody: Buffer | undefined,
    signature: string | undefined,
    parsedBody: unknown
  ) {
    const event = this.verifyStripeEvent(rawBody, signature, parsedBody);
    const existingEvent = await GeneratedApiRecordModel.findOne({
      resource: "stripe-events",
      "scope.eventId": event.id,
      deletedAt: null
    }).select("_id");
    if (existingEvent) {
      return { received: true, duplicate: true, eventId: event.id };
    }
    await GeneratedApiRecordModel.create({
      resource: "stripe-events",
      scope: { eventId: event.id, type: event.type },
      data: event as unknown as Record<string, unknown>,
      status: "received",
      history: [
        {
          action: "stripe-events.received",
          actorType: "stripe",
          at: new Date(),
          metadata: { eventId: event.id, type: event.type }
        }
      ]
    });
    await this.applyStripeEvent(event);
    return { received: true, duplicate: false, eventId: event.id, type: event.type };
  }

  public async handleRevenueCatWebhook(authorization: string | undefined, parsedBody: unknown) {
    const env = getEnv();
    const config = getPaymentConfig();
    verifyRevenueCatAuthorization(authorization, config.revenuecatWebhookSecret, env.NODE_ENV);
    const event = extractRevenueCatEvent(parsedBody);
    if (!event) {
      throw new ValidationError([{ field: "event", message: "RevenueCat webhook event is required." }]);
    }
    const eventId = event.id ?? `rc_${event.type}_${event.app_user_id ?? "unknown"}`;
    const existingEvent = await GeneratedApiRecordModel.findOne({
      resource: "revenuecat-events",
      "scope.eventId": eventId,
      deletedAt: null
    }).select("_id");
    if (existingEvent) {
      return { received: true, duplicate: true, eventId, type: event.type };
    }
    await GeneratedApiRecordModel.create({
      resource: "revenuecat-events",
      scope: { eventId, type: event.type },
      data: event as unknown as Record<string, unknown>,
      status: "received",
      history: [
        {
          action: "revenuecat-events.received",
          actorType: "revenuecat",
          at: new Date(),
          metadata: { eventId, type: event.type }
        }
      ]
    });
    const applied = await this.applyRevenueCatEvent(event);
    return {
      received: true,
      duplicate: false,
      eventId,
      type: event.type,
      applied: applied.applied,
      userId: applied.userId
    };
  }

  private verifyStripeEvent(
    rawBody: Buffer | undefined,
    signature: string | undefined,
    parsedBody: unknown
  ): StripeEvent {
    const config = getPaymentConfig();
    if (!config.stripeWebhookSecret) {
      if (
        getEnv().NODE_ENV !== "production" &&
        typeof parsedBody === "object" &&
        parsedBody !== null
      ) {
        return parsedBody as StripeEvent;
      }
      throw new AuthenticationError("Stripe webhook secret is required.");
    }
    if (!rawBody || !signature) {
      throw new AuthenticationError("Stripe webhook signature is required.");
    }
    const timestamp = signature
      .split(",")
      .find((part) => part.startsWith("t="))
      ?.slice(2);
    const signatureValue = signature
      .split(",")
      .find((part) => part.startsWith("v1="))
      ?.slice(3);
    if (!timestamp || !signatureValue) {
      throw new AuthenticationError("Stripe webhook signature is invalid.");
    }
    const expected = createHmac("sha256", config.stripeWebhookSecret)
      .update(`${timestamp}.${rawBody.toString("utf8")}`)
      .digest("hex");
    const expectedBuffer = Buffer.from(expected, "hex");
    const actualBuffer = Buffer.from(signatureValue, "hex");
    if (
      expectedBuffer.length !== actualBuffer.length ||
      !timingSafeEqual(expectedBuffer, actualBuffer)
    ) {
      throw new AuthenticationError("Stripe webhook signature is invalid.");
    }
    return JSON.parse(rawBody.toString("utf8")) as StripeEvent;
  }

  private async applyStripeEvent(event: StripeEvent): Promise<void> {
    if (event.type === "checkout.session.completed") {
      await this.applyCheckoutSession(event.data.object);
      return;
    }
    if (event.type.startsWith("customer.subscription.")) {
      await this.applySubscription(event.data.object, event.type);
      return;
    }
    if (event.type === "invoice.paid" || event.type === "invoice.payment_failed") {
      await this.applyInvoice(event.data.object, event.type);
      return;
    }
    if (event.type === "payment_intent.succeeded" || event.type === "payment_intent.payment_failed") {
      await PurchasesService.applyStripePaymentIntentEvent(event.data.object, event.type);
    }
  }

  private async applyCheckoutSession(object: Record<string, unknown>): Promise<void> {
    const userId = stringValue(object.client_reference_id) ?? this.metadataValue(object, "userId");
    if (!userId) {
      return;
    }
    await this.upsertSubscription(
      userId,
      {
        plan: "elite_collector",
        stripeCustomerId: stringValue(object.customer),
        stripeSubscriptionId: stringValue(object.subscription),
        checkoutSessionId: stringValue(object.id)
      },
      "customer-subscriptions.checkout-completed",
      "active"
    );
  }

  private async applySubscription(object: Record<string, unknown>, type: string): Promise<void> {
    const userId =
      this.metadataValue(object, "userId") ??
      (await this.userIdFromStripeCustomer(stringValue(object.customer)));
    if (!userId) {
      return;
    }
    const status = stringValue(object.status) ?? "active";
    const deleted = type === "customer.subscription.deleted";
    await this.upsertSubscription(
      userId,
      {
        plan: deleted ? "standard" : "elite_collector",
        stripeCustomerId: stringValue(object.customer),
        stripeSubscriptionId: stringValue(object.id),
        stripeStatus: status,
        currentPeriodEnd: this.stripeTimestamp(object.current_period_end),
        cancelAtPeriodEnd: Boolean(object.cancel_at_period_end)
      },
      `customer-subscriptions.${type}`,
      deleted ? "active" : status
    );
  }

  private async applyInvoice(object: Record<string, unknown>, type: string): Promise<void> {
    const subscriptionId = stringValue(object.subscription);
    if (!subscriptionId) {
      return;
    }
    const record = await GeneratedApiRecordModel.findOne({
      resource: "customer-subscriptions",
      "data.stripeSubscriptionId": subscriptionId,
      deletedAt: null
    });
    if (!record?.ownerId) {
      return;
    }
    const paid = type === "invoice.paid";
    await this.upsertSubscription(
      record.ownerId,
      {
        plan: paid ? "elite_collector" : record.data.plan,
        stripeCustomerId: stringValue(object.customer),
        stripeSubscriptionId: subscriptionId,
        lastInvoiceId: stringValue(object.id),
        lastInvoiceStatus: stringValue(object.status),
        lastInvoiceAmount:
          numberValue(object.amount_paid) ??
          numberValue(object.amount_due) ??
          numberValue(object.total) ??
          record.data.lastInvoiceAmount,
        lastPaymentIntentId: stringValue(object.payment_intent),
        currency: stringValue(object.currency)?.toUpperCase() ?? record.data.currency,
        lastPaymentAt: paid ? new Date().toISOString() : record.data.lastPaymentAt
      },
      `customer-subscriptions.${type}`,
      paid ? "active" : "past_due"
    );
    const invoiceId = stringValue(object.id);
    const amountInMinorUnits = paid
      ? (numberValue(object.amount_paid) ?? numberValue(object.total))
      : (numberValue(object.amount_due) ?? numberValue(object.total));
    if (invoiceId && amountInMinorUnits !== undefined) {
      const period = this.stripeInvoicePeriod(object);
      await this.upsertInvoice(
        record.ownerId,
        {
          amount: roundMoney(amountInMinorUnits / 100),
          currency: stringValue(object.currency)?.toUpperCase() ?? "USD",
          status: paid ? "paid" : "failed",
          planName: elitePlan.name,
          plan: "elite_collector",
          invoiceUrl: stringValue(object.hosted_invoice_url) ?? stringValue(object.invoice_pdf),
          provider: "stripe",
          transactionId: invoiceId,
          periodStart: period.start,
          periodEnd: period.end
        },
        "stripe",
        true
      );
    }
  }

  private stripeInvoicePeriod(object: Record<string, unknown>): { start?: string; end?: string } {
    const lines = object.lines;
    const firstLine =
      typeof lines === "object" && lines !== null && Array.isArray((lines as Record<string, unknown>).data)
        ? ((lines as { data: unknown[] }).data[0] as Record<string, unknown> | undefined)
        : undefined;
    const period =
      typeof firstLine?.period === "object" && firstLine.period !== null
        ? (firstLine.period as Record<string, unknown>)
        : undefined;
    const start = this.stripeTimestamp(period?.start ?? object.period_start);
    const end = this.stripeTimestamp(period?.end ?? object.period_end);
    return {
      ...(start ? { start } : {}),
      ...(end ? { end } : {})
    };
  }

  private async applyRevenueCatEvent(
    event: RevenueCatEvent
  ): Promise<{ applied: boolean; userId: string | null }> {
    const userId = await this.userIdFromRevenueCatEvent(event);
    if (!userId) {
      return { applied: false, userId: null };
    }
    const mapped = mapRevenueCatEvent(event);
    await this.upsertSubscription(
      userId,
      {
        plan: mapped.plan,
        provider: "revenuecat",
        revenuecatAppUserId: event.app_user_id ?? event.original_app_user_id,
        revenuecatProductId: mapped.revenuecatProductId,
        revenuecatEntitlementId: mapped.revenuecatEntitlementId,
        revenuecatEventType: mapped.revenuecatEventType,
        revenuecatStore: mapped.store,
        revenuecatEnvironment: mapped.environment,
        currentPeriodEnd: mapped.currentPeriodEnd,
        cancelAtPeriodEnd: mapped.cancelAtPeriodEnd
      },
      `customer-subscriptions.revenuecat.${event.type.toLowerCase()}`,
      mapped.status,
      "revenuecat"
    );
    await this.recordRevenueCatInvoice(userId, event);
    return { applied: true, userId };
  }

  private async recordRevenueCatInvoice(userId: string, event: RevenueCatEvent): Promise<void> {
    const status: InvoiceStatus | undefined = revenueCatPaidEventTypes.has(event.type)
      ? "paid"
      : event.type === "BILLING_ISSUE"
        ? "failed"
        : undefined;
    const amount = numberValue(event.price_in_purchased_currency) ?? numberValue(event.price);
    if (!status || amount === undefined) {
      return;
    }
    const currency =
      event.price_in_purchased_currency !== undefined && event.currency
        ? event.currency.toUpperCase()
        : "USD";
    const purchasedAt = numberValue(event.purchased_at_ms);
    const expiresAt = numberValue(event.expiration_at_ms);
    await this.upsertInvoice(
      userId,
      {
        amount: roundMoney(Math.abs(amount)),
        currency,
        status,
        planName: elitePlan.name,
        plan: "elite_collector",
        provider: event.store ? `revenuecat:${event.store.toLowerCase()}` : "revenuecat",
        transactionId: status === "failed" ? (event.id ? `billing_issue_${event.id}` : undefined) : (event.transaction_id ?? event.id),
        productId: event.product_id,
        periodStart: purchasedAt ? new Date(purchasedAt).toISOString() : undefined,
        periodEnd: expiresAt ? new Date(expiresAt).toISOString() : undefined
      },
      "revenuecat",
      true
    );
  }

  private async userIdFromRevenueCatEvent(event: RevenueCatEvent): Promise<string | undefined> {
    for (const candidate of revenueCatUserCandidates(event)) {
      if (/^[a-fA-F0-9]{24}$/.test(candidate)) {
        const account = await CustomerAccountModel.findOne({ _id: candidate, deletedAt: null }).select("_id");
        if (account) {
          return account._id.toString();
        }
      }
      if (candidate.includes("@")) {
        const account = await CustomerAccountModel.findOne({
          email: candidate.toLowerCase(),
          deletedAt: null
        }).select("_id");
        if (account) {
          return account._id.toString();
        }
      }
      const byRevenueCatId = await GeneratedApiRecordModel.findOne({
        resource: "customer-subscriptions",
        "data.revenuecatAppUserId": candidate,
        deletedAt: null
      }).select("ownerId");
      if (byRevenueCatId?.ownerId) {
        return byRevenueCatId.ownerId;
      }
      const byOwnerId = await GeneratedApiRecordModel.findOne({
        resource: "customer-subscriptions",
        ownerId: candidate,
        deletedAt: null
      }).select("ownerId");
      if (byOwnerId?.ownerId) {
        return byOwnerId.ownerId;
      }
    }
    return undefined;
  }

  private metadataValue(object: Record<string, unknown>, key: string): string | undefined {
    const metadata = object.metadata;
    return typeof metadata === "object" && metadata !== null && !Array.isArray(metadata)
      ? stringValue((metadata as Record<string, unknown>)[key])
      : undefined;
  }

  private stripeTimestamp(value: unknown): string | undefined {
    const timestamp = numberValue(value);
    return timestamp ? new Date(timestamp * 1000).toISOString() : undefined;
  }

  private async userIdFromStripeCustomer(
    stripeCustomerId: string | undefined
  ): Promise<string | undefined> {
    if (!stripeCustomerId) {
      return undefined;
    }
    const record = await GeneratedApiRecordModel.findOne({
      resource: "customer-subscriptions",
      "data.stripeCustomerId": stripeCustomerId,
      deletedAt: null
    }).select("ownerId");
    return record?.ownerId ?? undefined;
  }

  private async upsertInvoice(
    userId: string,
    invoice: InvoiceData,
    actorType: "stripe" | "revenuecat" | "customer",
    overwriteExisting: boolean
  ): Promise<{ record: GeneratedApiRecordDocument; created: boolean }> {
    const data = Object.fromEntries(
      Object.entries(invoice).filter(([, value]) => value !== undefined)
    ) as Record<string, unknown>;
    const historyEntry = {
      action: `invoices.${invoice.status}`,
      actorId: userId,
      actorType,
      at: new Date(),
      metadata: data
    };
    if (invoice.transactionId) {
      const existing = await GeneratedApiRecordModel.findOne({
        resource: "invoices",
        ownerId: userId,
        "scope.transactionId": invoice.transactionId,
        deletedAt: null
      });
      if (existing) {
        if (overwriteExisting) {
          existing.data = { ...existing.data, ...data };
          existing.status = invoice.status;
          existing.history.push(historyEntry);
          await existing.save();
        }
        return { record: existing, created: false };
      }
    }
    const record = await GeneratedApiRecordModel.create({
      resource: "invoices",
      ownerId: userId,
      scope: {
        provider: invoice.provider,
        ...(invoice.transactionId ? { transactionId: invoice.transactionId } : {})
      },
      data,
      status: invoice.status,
      history: [historyEntry]
    });
    return { record, created: true };
  }

  private subscriptionForUser(userId: string): Promise<GeneratedApiRecordDocument | null> {
    return GeneratedApiRecordModel.findOne({
      resource: "customer-subscriptions",
      ownerId: userId,
      "scope.kind": "current",
      deletedAt: null
    });
  }

  private async upsertSubscription(
    userId: string,
    data: Record<string, unknown>,
    action: string,
    status: string,
    actorType: "stripe" | "revenuecat" | "customer" = "stripe"
  ): Promise<void> {
    const existing = await this.subscriptionForUser(userId);
    const nextData = {
      ...(existing?.data ?? {}),
      ...data,
      updatedAt: new Date().toISOString()
    };
    if (existing) {
      existing.data = nextData;
      existing.status = status;
      existing.history.push({
        action,
        actorId: userId,
        actorType,
        at: new Date(),
        metadata: nextData
      });
      await existing.save();
      return;
    }
    await GeneratedApiRecordModel.create({
      resource: "customer-subscriptions",
      ownerId: userId,
      scope: { kind: "current" },
      data: nextData,
      status,
      history: [
        {
          action,
          actorId: userId,
          actorType,
          at: new Date(),
          metadata: nextData
        }
      ]
    });
  }
}
