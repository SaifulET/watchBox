import { Router } from "express";
import { authenticateOptional } from "../common/auth/authenticate.js";
import { asyncHandler } from "../common/middleware/async-handler.js";
import { validate } from "../common/middleware/validate.js";
import { sendSuccess } from "../common/utils/api-response.js";
import { createAiRouter } from "../modules/customer/ai/ai.routes.js";
import { createCustomerAuthRouter } from "../modules/customer/auth/auth.routes.js";
import { createAdminContentRouter, createPublicContentRouter } from "../modules/customer/content/content.routes.js";
import { createPublicPagesRouter } from "../modules/public-pages/public-pages.routes.js";
import { createDealerEbayRouter, createEbayRouter } from "../modules/customer/ebay/ebay.routes.js";
import { createListingImagesRouter } from "../modules/customer/listings/listing-images.routes.js";
import { createEbayWebhookRouter } from "../modules/customer/marketplaces/ebay-webhook.routes.js";
import {
  createListingsRouter,
  createMyListingsRouter,
  createTraderCollectionRouter
} from "../modules/customer/listings/listings.routes.js";
import { createMarketplacesRouter } from "../modules/customer/marketplaces/marketplaces.routes.js";
import { MarketplaceController } from "../modules/customer/marketplaces/marketplaces.controller.js";
import { MarketplaceService } from "../modules/customer/marketplaces/marketplaces.service.js";
import { marketplaceAggregateSearchQuerySchema } from "../modules/customer/marketplaces/marketplaces.validation.js";
import { createNotificationPreferencesRouter } from "../modules/customer/notification-preferences/notification-preferences.routes.js";
import { createCustomerNotificationsRouter } from "../modules/customer/notifications/notifications.routes.js";
import { createDiscoveryRouter } from "../modules/customer/discovery/discovery.routes.js";
import { createPurchasesRouter } from "../modules/customer/purchases/purchases.routes.js";
import { createSavedRouter } from "../modules/customer/saved/saved.routes.js";
import { createSubscriptionsRouter } from "../modules/customer/subscriptions/subscriptions.routes.js";
import { createDevicesRouter, createUsersRouter } from "../modules/customer/users/users.routes.js";
import { createWatchAlertsRouter } from "../modules/customer/watch-alerts/watch-alerts.routes.js";
import { createCustomerChatsRouter } from "../modules/chats/customer-chats.routes.js";
import { createCustomerModerationRouter } from "../modules/moderation/customer-moderation.routes.js";
import { createGeneratedApiRouter } from "../modules/generated-api/generated-api.routes.js";
import type { RouteDependencies } from "./index.js";

export const createCustomerRouter = (dependencies: RouteDependencies = {}): Router => {
  const router = Router();

  router.get("/", (req, res) => {
    sendSuccess(res, req.requestId, {
      name: "WatchBox Customer API",
      version: "0.1.0"
    });
  });

  router.use("/auth", createCustomerAuthRouter(dependencies));
  router.use("/ebay", createEbayRouter(dependencies));
  router.use("/dealer", createDealerEbayRouter());
  router.use("/users", createUsersRouter(dependencies));
  router.use("/devices", createDevicesRouter(dependencies));
  router.use("/notifications", createCustomerNotificationsRouter(dependencies));
  router.use(createDiscoveryRouter());
  router.use(createAiRouter(dependencies));
  router.use("/content", createPublicContentRouter());
  router.use("/public", createPublicPagesRouter(dependencies));
  router.use("/admin/settings/content", createAdminContentRouter());
  router.use("/listings", createListingsRouter());
  router.use("/listings", createListingImagesRouter());
  router.use("/me/listings", createMyListingsRouter());
  router.use(createTraderCollectionRouter());
  const marketplaceController = new MarketplaceController(new MarketplaceService(dependencies.redis));
  router.get(
    "/search",
    authenticateOptional("customer"),
    validate({ query: marketplaceAggregateSearchQuerySchema }),
    asyncHandler(marketplaceController.searchAll)
  );
  router.use("/marketplaces", createMarketplacesRouter(dependencies));
  router.use(createSavedRouter());
  router.use(createSubscriptionsRouter());
  router.use(createPurchasesRouter());
  router.use(createWatchAlertsRouter());
  router.use("/notification-preferences", createNotificationPreferencesRouter(dependencies));
  router.use(createEbayWebhookRouter());
  router.use(createCustomerChatsRouter(dependencies));
  router.use(createCustomerModerationRouter(dependencies));
  router.use(createGeneratedApiRouter(dependencies));

  return router;
};
