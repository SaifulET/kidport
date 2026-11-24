import { Router } from 'express';
import { asyncHandler } from '../../utils/asyncHandler';
import { ok } from '../../utils/apiResponse';
import { AppError } from '../../utils/AppError';
import { BillingService, type RevenueCatWebhookEvent } from './billing.service';

export const revenueCatWebhookRouter = Router();

revenueCatWebhookRouter.post(
  '/revenuecat',
  asyncHandler(async (req, res) => {
    BillingService.verifyWebhookSignature(req.headers.authorization);
    const payload = req.body as { event?: RevenueCatWebhookEvent; id?: string; type?: string };
    const event =
      payload?.event && typeof payload.event === 'object'
        ? payload.event
        : payload?.id && payload?.type
          ? payload
          : null;
    if (!event) {
      throw new AppError('Webhook event is required', 400);
    }

    const result = await BillingService.handleWebhookEvent(event);
    ok(res, result.duplicate ? 'Duplicate webhook ignored' : 'Webhook processed', {
      received: true,
      duplicate: result.duplicate,
      eventId: result.eventId,
      environment: result.environment
    });
  })
);
