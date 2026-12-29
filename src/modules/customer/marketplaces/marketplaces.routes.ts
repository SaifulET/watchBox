import { Router } from "express";
import { authenticate, authenticateOptional } from "../../../common/auth/authenticate.js";
import { asyncHandler } from "../../../common/middleware/async-handler.js";
import { validate } from "../../../common/middleware/validate.js";
import { MarketplaceController } from "./marketplaces.controller.js";
import { MarketplaceService } from "./marketplaces.service.js";
import {
  ebayAnalyticsQuerySchema,
  ebayLocationSearchSchema,
  ebayMarketInsightsQuerySchema,
  marketplaceAggregateSearchQuerySchema,
  ebaySellerVerificationQuerySchema,
  ebaySearchQuerySchema,
  ebayShareListingBodySchema,
  ebayShareListingParamsSchema
} from "./marketplaces.validation.js";
import { createChrono24Router } from "../../marketplaces/chrono24/chrono24.routes.js";
import type { RouteDependencies } from "../../../routes/index.js";

export const createMarketplacesRouter = (dependencies: RouteDependencies = {}): Router => {
  const router = Router();
  const controller = new MarketplaceController(new MarketplaceService(dependencies.redis));
  const customerAuth = authenticate("customer");

  router.use("/chrono24", createChrono24Router({ redis: dependencies.redis }));

  router.get(
    "/search",
    authenticateOptional("customer"),
    validate({ query: marketplaceAggregateSearchQuerySchema }),
    asyncHandler(controller.searchAll)
  );
  router.get("/ebay/search", validate({ query: ebaySearchQuerySchema }), asyncHandler(controller.searchEbay));
  router.post(
    "/ebay/search-by-location",
    validate({ body: ebayLocationSearchSchema }),
    asyncHandler(controller.searchEbayByLocation)
  );
  router.get(
    "/ebay/analytics",
    validate({ query: ebayAnalyticsQuerySchema }),
    asyncHandler(controller.ebayAnalytics)
  );
  router.get(
    "/ebay/seller-verification",
    validate({ query: ebaySellerVerificationQuerySchema }),
    asyncHandler(controller.verifyEbaySeller)
  );
  router.get(
    "/ebay/market-insights",
    validate({ query: ebayMarketInsightsQuerySchema }),
    asyncHandler(controller.ebayMarketInsights)
  );
  router.post(
    "/ebay/listings/:listingId/share",
    customerAuth,
    validate({ params: ebayShareListingParamsSchema, body: ebayShareListingBodySchema }),
    asyncHandler(controller.shareListingToEbay)
  );
  router.get("/ebay/connection", asyncHandler(controller.testEbayConnection));

  return router;
};
