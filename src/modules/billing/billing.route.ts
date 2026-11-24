import { Router } from 'express';
import { asyncHandler } from '../../utils/asyncHandler';
import { ok } from '../../utils/apiResponse';
import { BillingService } from './billing.service';

export const billingRouter = Router();

billingRouter.post(
  '/refresh',
  asyncHandler(async (req, res) => {
    const { subscription } = await BillingService.refreshUser(req.user!._id.toString());
    ok(res, 'Subscription refreshed', {
      id: subscription._id,
      planName: subscription.planName,
      verifiedPlan: subscription.verifiedPlan,
      entitlements: subscription.entitlements,
      billingProvider: subscription.billingProvider,
      productId: subscription.productId,
      status: subscription.status,
      environment: subscription.environment,
      expiresAt: subscription.expiresAt,
      renewsAt: subscription.renewsAt,
      lastVerifiedAt: subscription.lastVerifiedAt
    });
  })
);
