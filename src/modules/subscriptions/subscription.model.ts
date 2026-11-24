import { Schema, model, type InferSchemaType } from 'mongoose';

export const SUBSCRIPTION_STATUSES = [
  'active',
  'trialing',
  'expiring',
  'cancelled',
  'past_due',
  'expired',
  'refunded',
  'inactive'
] as const;

export const BILLING_PROVIDERS = ['apple', 'google', 'amazon', 'stripe', 'promotional', 'revenuecat', 'unknown'] as const;
export const BILLING_ENVIRONMENTS = ['production', 'sandbox'] as const;

const subscriptionSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    planName: { type: String, required: true, trim: true },
    verifiedPlan: { type: String, default: 'none', index: true },
    planInterval: { type: String, enum: ['monthly', 'yearly'], required: true, index: true },
    amountCents: { type: Number, required: true, min: 0, default: 0 },
    currency: { type: String, default: 'USD', uppercase: true },
    paymentMethodLabel: String,
    entitlements: { type: [String], default: [] },
    billingProvider: { type: String, enum: BILLING_PROVIDERS, default: 'unknown' },
    productId: String,
    status: { type: String, enum: SUBSCRIPTION_STATUSES, default: 'inactive', index: true },
    environment: { type: String, enum: BILLING_ENVIRONMENTS, default: 'production', index: true },
    startedAt: { type: Date, default: Date.now },
    renewsAt: Date,
    expiresAt: Date,
    cancelledAt: Date,
    lastVerifiedAt: Date,
    originalAppUserId: String
  },
  { timestamps: true }
);

subscriptionSchema.index({ userId: 1, environment: 1 }, { unique: true });
subscriptionSchema.index({ userId: 1, status: 1 });

export type SubscriptionAttrs = InferSchemaType<typeof subscriptionSchema>;
export const Subscription = model('Subscription', subscriptionSchema);
