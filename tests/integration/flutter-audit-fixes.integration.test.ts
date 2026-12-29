import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import mongoose from "mongoose";
import request from "supertest";
import { io as createSocketClient } from "socket.io-client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { getDatabaseConfig } from "../../src/config/database.config.js";
import { getPaymentConfig } from "../../src/config/payment.config.js";
import { resetEnvForTests } from "../../src/config/env.js";
import { createLogger } from "../../src/common/utils/logger.js";
import {
  AuthSessionModel,
  CustomerAccountModel
} from "../../src/modules/customer/auth/auth.model.js";
import { GeneratedApiRecordModel } from "../../src/modules/generated-api/generated-api.model.js";
import { ChatConversationModel } from "../../src/modules/chats/chats.model.js";
import { SocketRealtimeService } from "../../src/realtime/socket-realtime.service.js";

process.env.STORAGE_PROVIDER = "local";
process.env.EMAIL_PROVIDER = "local";
process.env.AI_PROVIDER = "local";
delete process.env.STRIPE_SECRET_KEY;
resetEnvForTests();

const registerCustomer = async (
  app: ReturnType<typeof createApp>,
  email: string,
  displayName: string
) => {
  const res = await request(app)
    .post("/api/v1/auth/register")
    .send({
      email,
      password: "Password123!",
      displayName,
      firstName: displayName,
      lastName: "Tester"
    })
    .expect(201);
  return {
    id: res.body.data.account.id as string,
    token: res.body.data.tokens.accessToken as string
  };
};

describe("Flutter audit fixes", () => {
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    await mongoose.connect(getDatabaseConfig().uri);
    app = createApp();
  });

  beforeEach(async () => {
    await Promise.all([
      AuthSessionModel.deleteMany({}),
      CustomerAccountModel.deleteMany({}),
      GeneratedApiRecordModel.deleteMany({}),
      ChatConversationModel.deleteMany({})
    ]);
  });

  afterAll(async () => {
    await mongoose.disconnect();
  });

  it("handles real customer notifications: list, unread-count, read, read-all, and delete", async () => {
    const user = await registerCustomer(app, "notif@example.com", "Notif");
    const [n1, n2] = await GeneratedApiRecordModel.create([
      {
        resource: "notifications",
        ownerId: user.id,
        status: "unread",
        data: { title: "Price drop", body: "Rolex Submariner dropped 5%", read: false }
      },
      {
        resource: "notifications",
        ownerId: user.id,
        status: "unread",
        data: { title: "New message", body: "Buyer messaged you", read: false }
      }
    ]);

    const unreadRes = await request(app)
      .get("/api/v1/notifications/unread-count")
      .set("Authorization", `Bearer ${user.token}`)
      .expect(200);
    expect(unreadRes.body.data.unreadCount).toBe(2);

    const listRes = await request(app)
      .get("/api/v1/notifications")
      .set("Authorization", `Bearer ${user.token}`)
      .expect(200);
    expect(listRes.body.data.items).toHaveLength(2);
    expect(listRes.body.data.unreadCount).toBe(2);

    await request(app)
      .post(`/api/v1/notifications/${n1!._id.toString()}/read`)
      .set("Authorization", `Bearer ${user.token}`)
      .expect(200);

    const afterOneRead = await request(app)
      .get("/api/v1/notifications/unread-count")
      .set("Authorization", `Bearer ${user.token}`)
      .expect(200);
    expect(afterOneRead.body.data.unreadCount).toBe(1);

    const readAllRes = await request(app)
      .post("/api/v1/notifications/read-all")
      .set("Authorization", `Bearer ${user.token}`)
      .expect(200);
    expect(readAllRes.body.data.updated).toBe(1);
    expect(readAllRes.body.data.unreadCount).toBe(0);

    await request(app)
      .delete(`/api/v1/notifications/${n2!._id.toString()}`)
      .set("Authorization", `Bearer ${user.token}`)
      .expect(200);

    const clearRes = await request(app)
      .delete("/api/v1/notifications")
      .set("Authorization", `Bearer ${user.token}`)
      .expect(200);
    expect(clearRes.body.data.deleted).toBe(true);
  });

  it("registers and removes FCM tokens via PATCH /users/update-fcm-token and /devices", async () => {
    const user = await registerCustomer(app, "fcm@example.com", "Fcm");

    const patchRes = await request(app)
      .patch("/api/v1/users/update-fcm-token")
      .set("Authorization", `Bearer ${user.token}`)
      .send({ fcmToken: "fcm_token_ios_1234567890", platform: "ios", deviceId: "iphone-16" })
      .expect(200);
    expect(patchRes.body.data.updated).toBe(true);
    expect(patchRes.body.data.fcmToken).toBe("fcm_token_ios_1234567890");

    const deviceRes = await request(app)
      .post("/api/v1/devices")
      .set("Authorization", `Bearer ${user.token}`)
      .send({ token: "fcm_token_android_9876543210", platform: "android", deviceId: "pixel-9" })
      .expect(200);
    expect(deviceRes.body.data.deviceCount).toBe(2);

    const account = await CustomerAccountModel.findById(user.id);
    expect(account?.fcmToken).toBe("fcm_token_android_9876543210");
    expect(account?.fcmDevices).toHaveLength(2);

    const delRes = await request(app)
      .delete("/api/v1/devices/pixel-9")
      .set("Authorization", `Bearer ${user.token}`)
      .expect(200);
    expect(delRes.body.data.deleted).toBe(true);
    expect(delRes.body.data.deviceCount).toBe(1);
  });

  it("syncs subscription plans, returns usage quota, and aligns free/paid tier vocabulary", async () => {
    const user = await registerCustomer(app, "sub@example.com", "Sub");

    const initialUsage = await request(app)
      .get("/api/v1/subscriptions/me/usage")
      .set("Authorization", `Bearer ${user.token}`)
      .expect(200);
    expect(initialUsage.body.data.tier).toBe("free");
    expect(initialUsage.body.data.searchLimit).toBe(5);
    expect(initialUsage.body.data.unlimited).toBe(false);

    const collectorRes = await request(app)
      .post("/api/v1/subscriptions/change-plan")
      .set("Authorization", `Bearer ${user.token}`)
      .send({ planId: "collector", provider: "revenuecat", productId: "collector_monthly" })
      .expect(200);
    expect(collectorRes.body.data.plan).toBe("collector");
    expect(collectorRes.body.data.tier).toBe("collector");
    expect(collectorRes.body.data.isPaid).toBe(true);

    const paidRes = await request(app)
      .post("/api/v1/subscriptions/change-plan")
      .set("Authorization", `Bearer ${user.token}`)
      .send({ planId: "paid", provider: "revenuecat", productId: "elite_monthly" })
      .expect(200);
    expect(paidRes.body.data.plan).toBe("elite_collector");
    expect(paidRes.body.data.tier).toBe("paid");
    expect(paidRes.body.data.isPaid).toBe(true);

    const meRes = await request(app)
      .get("/api/v1/subscriptions/me")
      .set("Authorization", `Bearer ${user.token}`)
      .expect(200);
    expect(meRes.body.data.plan).toBe("elite_collector");
    expect(meRes.body.data.tier).toBe("paid");

    const paidUsage = await request(app)
      .get("/api/v1/subscriptions/me/usage")
      .set("Authorization", `Bearer ${user.token}`)
      .expect(200);
    expect(paidUsage.body.data.unlimited).toBe(true);
    expect(paidUsage.body.data.searchLimit).toBeNull();

    const freeRes = await request(app)
      .post("/api/v1/subscriptions/change-plan")
      .set("Authorization", `Bearer ${user.token}`)
      .send({ planId: "free" })
      .expect(200);
    expect(freeRes.body.data.plan).toBe("standard");
    expect(freeRes.body.data.tier).toBe("free");
    expect(freeRes.body.data.isPaid).toBe(false);

    const plansRes = await request(app).get("/api/v1/subscriptions/plans").expect(200);
    expect(plansRes.body.data.plans).toHaveLength(3);
  });

  it("serves real DB-backed discovery, search helpers, and market insights", async () => {
    const user = await registerCustomer(app, "disc@example.com", "Disc");
    await GeneratedApiRecordModel.create([
      {
        resource: "listings",
        ownerId: user.id,
        status: "active",
        data: {
          brand: "Rolex",
          model: "Submariner",
          title: "Rolex Submariner 126610LN",
          referenceNumber: "126610LN",
          price: 14500,
          currency: "USD",
          condition: "Like New",
          year: 2023,
          location: "New York"
        }
      },
      {
        resource: "listings",
        ownerId: user.id,
        status: "active",
        data: {
          brand: "Omega",
          model: "Speedmaster",
          title: "Omega Speedmaster Professional",
          referenceNumber: "310.30.42.50.01.001",
          price: 6800,
          currency: "USD",
          condition: "Very Good",
          year: 2022,
          location: "London"
        }
      }
    ]);

    const brandsRes = await request(app).get("/api/v1/brands").expect(200);
    const rolex = brandsRes.body.data.items.find((b: { name: string }) => b.name === "Rolex");
    expect(rolex.listingCount).toBe(1);
    expect(rolex.averagePrice).toBe(14500);

    const modelsRes = await request(app).get("/api/v1/watch-models?brand=Rolex").expect(200);
    expect(modelsRes.body.data.items).toHaveLength(1);
    expect(modelsRes.body.data.items[0].model).toBe("Submariner");

    const facetsRes = await request(app).get("/api/v1/search/facets").expect(200);
    expect(facetsRes.body.data.totalListings).toBe(2);
    expect(facetsRes.body.data.priceRange.min).toBe(6800);
    expect(facetsRes.body.data.priceRange.max).toBe(14500);

    const suggRes = await request(app).get("/api/v1/search/suggestions?q=sub").expect(200);
    expect(suggRes.body.data.suggestions.length).toBeGreaterThan(0);

    await request(app)
      .post("/api/v1/search/recent")
      .set("Authorization", `Bearer ${user.token}`)
      .send({ query: "Rolex Submariner", brand: "Rolex" })
      .expect(201);

    const recentRes = await request(app)
      .get("/api/v1/search/recent")
      .set("Authorization", `Bearer ${user.token}`)
      .expect(200);
    expect(recentRes.body.data.items[0].query).toBe("Rolex Submariner");

    await request(app)
      .delete("/api/v1/search/recent")
      .set("Authorization", `Bearer ${user.token}`)
      .expect(200);

    const insightsRes = await request(app)
      .get("/api/v1/analytics/market-insights?brand=Rolex")
      .expect(200);
    expect(insightsRes.body.data.summary.totalListings).toBe(1);
    expect(insightsRes.body.data.summary.averagePrice).toBe(14500);

    const homeRes = await request(app).get("/api/v1/recommendations/home").expect(200);
    expect(homeRes.body.data.trending.length).toBe(2);
  });

  it("relays Socket.IO typing, stop_typing, and mark_seen events between chat participants", async () => {
    const buyer = await registerCustomer(app, "buyer-sock@example.com", "Buyer");
    const seller = await registerCustomer(app, "seller-sock@example.com", "Seller");

    const conversation = await ChatConversationModel.create({
      type: "listing",
      buyerId: buyer.id,
      sellerId: seller.id,
      participants: [
        { id: buyer.id, role: "buyer" },
        { id: seller.id, role: "seller" }
      ],
      messages: [],
      lastMessageAt: new Date(),
      status: "open"
    });

    const httpServer = createServer();
    const realtime = new SocketRealtimeService(createLogger());
    realtime.attach(httpServer);
    await new Promise<void>((resolve) => httpServer.listen(0, resolve));
    const port = (httpServer.address() as AddressInfo).port;
    const url = `http://127.0.0.1:${port}`;

    const buyerSocket = createSocketClient(url, { auth: { token: buyer.token }, transports: ["websocket"] });
    const sellerSocket = createSocketClient(url, { auth: { token: seller.token }, transports: ["websocket"] });

    try {
      await Promise.all([
        new Promise<void>((resolve) => buyerSocket.on("connect", () => resolve())),
        new Promise<void>((resolve) => sellerSocket.on("connect", () => resolve()))
      ]);

      const typingReceived = new Promise<Record<string, unknown>>((resolve) => {
        sellerSocket.once("typing", (payload) => resolve(payload as Record<string, unknown>));
      });
      buyerSocket.emit("typing", { chatId: conversation._id.toString() });
      const typingPayload = await typingReceived;
      expect((typingPayload.data as Record<string, unknown>).isTyping).toBe(true);

      const seenReceived = new Promise<Record<string, unknown>>((resolve) => {
        buyerSocket.once("mark_seen", (payload) => resolve(payload as Record<string, unknown>));
      });
      sellerSocket.emit("mark_seen", { chatId: conversation._id.toString() });
      const seenPayload = await seenReceived;
      expect((seenPayload.data as Record<string, unknown>).seenBy).toBe(seller.id);

      const updated = await ChatConversationModel.findById(conversation._id);
      const sellerParticipant = updated?.participants.find((p) => p.id === seller.id);
      expect(sellerParticipant?.lastReadAt).toBeTruthy();
    } finally {
      buyerSocket.disconnect();
      sellerSocket.disconnect();
      realtime.disconnectAll();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });

  it("reads, filters, transitions, and deletes listings via real ListingsService (/listings & /me/listings)", async () => {
    const owner = await registerCustomer(app, "owner-list@example.com", "Owner");
    const other = await registerCustomer(app, "other-list@example.com", "Other");

    const createdRes = await request(app)
      .post("/api/v1/listings")
      .set("Authorization", `Bearer ${owner.token}`)
      .send({
        title: "Rolex Daytona Panda 116500LN",
        brand: "Rolex",
        model: "Daytona",
        price: 31500,
        currency: "USD",
        condition: "Mint"
      })
      .expect(201);
    const listingId = createdRes.body.data.id as string;

    const myRes = await request(app)
      .get("/api/v1/me/listings")
      .set("Authorization", `Bearer ${owner.token}`)
      .expect(200);
    expect(myRes.body.data).toHaveLength(1);
    expect(myRes.body.data[0].id).toBe(listingId);
    expect(myRes.body.data[0].owner.displayName).toBe("Owner");
    expect(myRes.body.meta.total).toBe(1);

    const myActiveRes = await request(app)
      .get("/api/v1/me/listings/active")
      .set("Authorization", `Bearer ${owner.token}`)
      .expect(200);
    expect(myActiveRes.body.data).toHaveLength(1);

    const otherMyRes = await request(app)
      .get("/api/v1/me/listings")
      .set("Authorization", `Bearer ${other.token}`)
      .expect(200);
    expect(otherMyRes.body.data).toHaveLength(0);

    const publicRes = await request(app).get("/api/v1/listings?brand=Rolex").expect(200);
    expect(publicRes.body.data).toHaveLength(1);
    expect(publicRes.body.data[0].id).toBe(listingId);

    const detailRes = await request(app).get(`/api/v1/listings/${listingId}`).expect(200);
    expect(detailRes.body.data.data.title).toBe("Rolex Daytona Panda 116500LN");
    expect(detailRes.body.data.owner.id).toBe(owner.id);

    await request(app)
      .post(`/api/v1/listings/${listingId}/pause`)
      .set("Authorization", `Bearer ${owner.token}`)
      .expect(200);

    const myPausedRes = await request(app)
      .get("/api/v1/me/listings/paused")
      .set("Authorization", `Bearer ${owner.token}`)
      .expect(200);
    expect(myPausedRes.body.data).toHaveLength(1);

    const myActiveAfterPause = await request(app)
      .get("/api/v1/me/listings/active")
      .set("Authorization", `Bearer ${owner.token}`)
      .expect(200);
    expect(myActiveAfterPause.body.data).toHaveLength(0);

    await request(app)
      .delete(`/api/v1/listings/${listingId}`)
      .set("Authorization", `Bearer ${owner.token}`)
      .expect(200);

    const afterDelete = await request(app)
      .get("/api/v1/me/listings")
      .set("Authorization", `Bearer ${owner.token}`)
      .expect(200);
    expect(afterDelete.body.data).toHaveLength(0);

    await request(app).get(`/api/v1/listings/${listingId}`).expect(404);
  });

  it("creates, lists, and reads subscription invoices scoped to the owner", async () => {
    const user = await registerCustomer(app, "invoice@example.com", "Invoice");
    const other = await registerCustomer(app, "invoice-other@example.com", "Other");

    await request(app).get("/api/v1/subscriptions/invoices").expect(401);

    const createRes = await request(app)
      .post("/api/v1/subscriptions/invoices")
      .set("Authorization", `Bearer ${user.token}`)
      .send({
        amount: "29.99",
        currency: "usd",
        status: "succeeded",
        plan: "elite",
        transactionId: "GPA.1234-5678",
        invoiceUrl: "https://example.com/receipt/1"
      })
      .expect(201);
    expect(createRes.body.data).toMatchObject({
      amount: 29.99,
      currency: "USD",
      status: "paid",
      planName: "Elite Collector",
      invoiceUrl: "https://example.com/receipt/1"
    });
    expect(new Date(createRes.body.data.createdAt).toISOString()).toBe(createRes.body.data.createdAt);
    const invoiceId = createRes.body.data.id as string;

    const duplicateRes = await request(app)
      .post("/api/v1/subscriptions/invoices")
      .set("Authorization", `Bearer ${user.token}`)
      .send({ amount: 29.99, status: "paid", transactionId: "GPA.1234-5678" })
      .expect(200);
    expect(duplicateRes.body.data.id).toBe(invoiceId);

    await request(app)
      .post("/api/v1/subscriptions/invoices")
      .set("Authorization", `Bearer ${user.token}`)
      .send({ amount: 29.99, status: "bogus" })
      .expect(400);

    const listRes = await request(app)
      .get("/api/v1/subscriptions/invoices")
      .set("Authorization", `Bearer ${user.token}`)
      .expect(200);
    expect(listRes.body.data).toHaveLength(1);
    expect(listRes.body.data[0].id).toBe(invoiceId);

    const detailRes = await request(app)
      .get(`/api/v1/subscriptions/invoices/${invoiceId}`)
      .set("Authorization", `Bearer ${user.token}`)
      .expect(200);
    expect(detailRes.body.data.status).toBe("paid");

    await request(app)
      .get(`/api/v1/subscriptions/invoices/${invoiceId}`)
      .set("Authorization", `Bearer ${other.token}`)
      .expect(404);
    await request(app)
      .get("/api/v1/subscriptions/invoices/not-an-id")
      .set("Authorization", `Bearer ${user.token}`)
      .expect(404);

    const otherList = await request(app)
      .get("/api/v1/subscription/invoices")
      .set("Authorization", `Bearer ${other.token}`)
      .expect(200);
    expect(otherList.body.data).toHaveLength(0);
  });

  it("records invoices from RevenueCat purchase webhooks", async () => {
    const user = await registerCustomer(app, "rc-invoice@example.com", "RcInvoice");
    const webhookSecret = getPaymentConfig().revenuecatWebhookSecret;
    await request(app)
      .post("/api/v1/webhooks/revenuecat")
      .set("Authorization", webhookSecret ? `Bearer ${webhookSecret}` : "")
      .send({
        event: {
          id: "rc_evt_1",
          type: "INITIAL_PURCHASE",
          app_user_id: user.id,
          product_id: "elite_monthly",
          transaction_id: "rc_txn_1",
          price: 29.99,
          price_in_purchased_currency: 27.5,
          currency: "EUR",
          store: "PLAY_STORE",
          purchased_at_ms: Date.now(),
          expiration_at_ms: Date.now() + 30 * 24 * 60 * 60 * 1000
        }
      })
      .expect(200);

    const listRes = await request(app)
      .get("/api/v1/subscriptions/invoices")
      .set("Authorization", `Bearer ${user.token}`)
      .expect(200);
    expect(listRes.body.data).toHaveLength(1);
    expect(listRes.body.data[0]).toMatchObject({
      amount: 27.5,
      currency: "EUR",
      status: "paid",
      planName: "Elite Collector",
      transactionId: "rc_txn_1"
    });
  });

  it("counts only real searches toward the free quota and applies search filters", async () => {
    const user = await registerCustomer(app, "quota@example.com", "Quota");
    await GeneratedApiRecordModel.create([
      { resource: "saved-searches", ownerId: user.id, status: "active", data: { query: "rolex" } },
      { resource: "saved-searches", ownerId: user.id, status: "active", data: { query: "omega" } },
      {
        resource: "listings",
        ownerId: user.id,
        status: "active",
        data: { title: "Rolex Submariner 2019", brand: "Rolex", price: 9000, year: "2019" }
      },
      {
        resource: "listings",
        ownerId: user.id,
        status: "active",
        data: { title: "Rolex Submariner 2005", brand: "Rolex", price: 7000, year: 2005 }
      },
      {
        resource: "listings",
        ownerId: user.id,
        status: "active",
        data: { title: "Rolex Submariner Budget", brand: "Rolex", price: 500, year: 2019 }
      }
    ]);

    const before = await request(app)
      .get("/api/v1/subscriptions/me/usage")
      .set("Authorization", `Bearer ${user.token}`)
      .expect(200);
    expect(before.body.data.searchesUsed).toBe(0);
    expect(before.body.data.savedSearchesCount).toBe(2);

    const searchRes = await request(app)
      .get("/api/v1/search?q=rolex%20submariner&platforms=local&minPrice=1000&yearMin=2010&yearMax=2024")
      .set("Authorization", `Bearer ${user.token}`)
      .expect(200);
    expect(searchRes.body.data.sources).toEqual(["local_store"]);
    expect(searchRes.body.data.chrono24.status).toBe("skipped");
    expect(searchRes.body.data.ebay.status).toBe("skipped");
    const localTitles = (searchRes.body.data.localStore.items as Array<{ title: string }>).map(
      (item) => item.title
    );
    expect(localTitles).toEqual(["Rolex Submariner 2019"]);

    await request(app)
      .get("/api/v1/search?q=rolex%20submariner&platforms=local_store")
      .set("Authorization", `Bearer ${user.token}`)
      .expect(200);
    await request(app).get("/api/v1/search?q=omega&platforms=local_store").expect(200);
    await request(app)
      .get("/api/v1/search?q=rolex&platforms=grailzee")
      .expect(400);

    const after = await request(app)
      .get("/api/v1/subscriptions/me/usage")
      .set("Authorization", `Bearer ${user.token}`)
      .expect(200);
    expect(after.body.data.searchesUsed).toBe(1);
    expect(after.body.data.searchesRemaining).toBe(4);

    await request(app)
      .delete("/api/v1/search/recent")
      .set("Authorization", `Bearer ${user.token}`)
      .expect(200);
    const afterClear = await request(app)
      .get("/api/v1/subscriptions/me/usage")
      .set("Authorization", `Bearer ${user.token}`)
      .expect(200);
    expect(afterClear.body.data.searchesUsed).toBe(1);
  });

  it("never lets the client confirm a payment in production", async () => {
    const buyer = await registerCustomer(app, "pay-guard@example.com", "PayGuard");
    const listing = await GeneratedApiRecordModel.create({
      resource: "listings",
      ownerId: new mongoose.Types.ObjectId().toString(),
      status: "active",
      data: { title: "Guarded Watch", price: 1000 }
    });
    const order = await GeneratedApiRecordModel.create({
      resource: "orders",
      ownerId: buyer.id,
      status: "pending_payment",
      data: {
        listingId: listing._id.toString(),
        paymentProvider: "local",
        paymentIntentId: "local_pi_guard"
      }
    });

    const previousNodeEnv = process.env.NODE_ENV;
    const previousStripeKey = process.env.STRIPE_SECRET_KEY;
    try {
      process.env.NODE_ENV = "production";
      delete process.env.STRIPE_SECRET_KEY;
      resetEnvForTests();
      const { getEnv } = await import("../../src/config/env.js");
      expect(() => getEnv()).toThrow(/STRIPE_SECRET_KEY is required in production/);

      process.env.STRIPE_SECRET_KEY = "sk_test_guard_only";
      resetEnvForTests();
      const res = await request(app)
        .post(`/api/v1/orders/${order._id.toString()}/confirm-payment`)
        .set("Authorization", `Bearer ${buyer.token}`)
        .send({ paymentIntentId: "local_pi_guard" });
      expect(res.status).toBe(409);
    } finally {
      process.env.NODE_ENV = previousNodeEnv;
      if (previousStripeKey === undefined) {
        delete process.env.STRIPE_SECRET_KEY;
      } else {
        process.env.STRIPE_SECRET_KEY = previousStripeKey;
      }
      resetEnvForTests();
    }

    const listingAfter = await GeneratedApiRecordModel.findById(listing._id);
    expect(listingAfter?.status).toBe("active");
    const orderAfter = await GeneratedApiRecordModel.findById(order._id);
    expect(orderAfter?.status).toBe("pending_payment");
  });

  it("serves trader-collection, trader listings, watch-model price-trend, and order-backed listing status", async () => {
    const sellerA = await registerCustomer(app, "trader-a@example.com", "TraderA");
    const sellerB = await registerCustomer(app, "trader-b@example.com", "TraderB");
    const buyer = await registerCustomer(app, "buyer-spec@example.com", "BuyerSpec");

    const older = await GeneratedApiRecordModel.create({
      resource: "listings",
      ownerId: sellerA.id,
      status: "active",
      data: {
        brand: "Rolex",
        model: "Submariner",
        title: "Rolex Submariner 2020",
        referenceNumber: "126610LN",
        price: 12000,
        currency: "USD",
        year: 2020,
        condition: "Excellent"
      },
      createdAt: new Date("2025-01-01T00:00:00Z")
    });
    const newer = await GeneratedApiRecordModel.create({
      resource: "listings",
      ownerId: sellerB.id,
      status: "active",
      data: {
        brand: "Rolex",
        model: "Submariner",
        title: "Rolex Submariner 2024",
        referenceNumber: "126610LN",
        price: 13500,
        currency: "USD",
        year: 2024,
        condition: "New"
      },
      createdAt: new Date("2025-06-01T00:00:00Z")
    });

    const traderColRes = await request(app).get("/api/v1/trader-collection").expect(200);
    expect(traderColRes.body.data).toHaveLength(2);
    expect(traderColRes.body.data[0]).toHaveProperty("data.brand", "Rolex");
    expect(traderColRes.body.data[0]).toHaveProperty("owner.id");

    const sellerAListingsRes = await request(app)
      .get(`/api/v1/traders/${sellerA.id}/listings`)
      .expect(200);
    expect(sellerAListingsRes.body.data).toHaveLength(1);
    expect(sellerAListingsRes.body.data[0].id).toBe(older._id.toString());

    const trendRes = await request(app)
      .get("/api/v1/analytics/watch-models/rolex-submariner/price-trend")
      .expect(200);
    expect(trendRes.body.data).toEqual([12000, 13500]);

    const orderRes = await request(app)
      .post("/api/v1/orders")
      .set("Authorization", `Bearer ${buyer.token}`)
      .send({ listingId: newer._id.toString(), quantity: 1 })
      .expect(201);
    const orderId = orderRes.body.data.order.id as string;

    const intentRes = await request(app)
      .post(`/api/v1/orders/${orderId}/payment-intent`)
      .set("Authorization", `Bearer ${buyer.token}`)
      .send({})
      .expect(200);
    expect(intentRes.body.data.paymentIntent.clientSecret).toBeTruthy();

    await request(app)
      .post(`/api/v1/orders/${orderId}/confirm-payment`)
      .set("Authorization", `Bearer ${buyer.token}`)
      .send({ paymentIntentId: intentRes.body.data.paymentIntent.id })
      .expect(200);

    const statusRes = await request(app)
      .get(`/api/v1/listings/${newer._id.toString()}/status`)
      .set("Authorization", `Bearer ${buyer.token}`)
      .expect(200);
    expect(statusRes.body.data.paymentStatus).toBe("paid");
    expect(statusRes.body.data.listingStatus).toBe("sold");
    expect(statusRes.body.data.productStatus).toBe("sold");
    expect(statusRes.body.data.orderId).toBe(orderId);
  });
});
