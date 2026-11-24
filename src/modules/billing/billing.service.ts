import { timingSafeEqual } from 'crypto';
import { env } from '../../config/env';
import { AppError } from '../../utils/AppError';
import { User } from '../users/user.model';
import { Child } from '../children/child.model';
import { Invitation } from '../care-circle/invitation.model';
import { CareCircleMembership } from '../care-circle/care-circle-membership.model';
import { Subscription } from '../subscriptions/subscription.model';
import { RevenueCatEvent } from './revenuecat-event.model';

const REVENUECAT_API = 'https://api.revenuecat.com/v1/subscribers';
export const FAMILY_UNIQUE_PERSON_LIMIT = 3;
export const OBSERVATION_ENTITLEMENT = 'observation_access';
export const CARE_CIRCLE_ENTITLEMENT = 'care_circle_access';

export type BillingEnvironment = 'production' | 'sandbox';

type RevenueCatEntitlement = {
  expires_date?: string | null;
  product_identifier?: string | null;
  purchase_date?: string | null;
};

type RevenueCatSubscription = {
  expires_date?: string | null;
  purchase_date?: string | null;
  original_purchase_date?: string | null;
  unsubscribe_detected_at?: string | null;
  billing_issues_detected_at?: string | null;
  refunded_at?: string | null;
  period_type?: string | null;
  store?: string | null;
  product_plan_identifier?: string | null;
};

type RevenueCatSubscriber = {
  original_app_user_id?: string;
  entitlements?: Record<string, RevenueCatEntitlement>;
  subscriptions?: Record<string, RevenueCatSubscription>;
  first_seen?: string;
};

type RevenueCatSubscriberResponse = {
  subscriber?: RevenueCatSubscriber;
};

export type RevenueCatWebhookEvent = {
  id?: string;
  type?: string;
  event_timestamp_ms?: number;
  app_user_id?: string;
  original_app_user_id?: string;
  environment?: string;
  product_id?: string;
  expiration_at_ms?: number;
  store?: string;
};

type MappedSubscription = {
  planName: string;
  verifiedPlan: string;
  planInterval: 'monthly' | 'yearly';
  amountCents: number;
  entitlements: string[];
  billingProvider: 'apple' | 'google' | 'amazon' | 'stripe' | 'promotional' | 'revenuecat' | 'unknown';
  productId?: string;
  status: 'active' | 'trialing' | 'expiring' | 'cancelled' | 'past_due' | 'expired' | 'refunded' | 'inactive';
  environment: BillingEnvironment;
  startedAt?: Date;
  renewsAt?: Date;
  expiresAt?: Date;
  cancelledAt?: Date;
  originalAppUserId?: string;
};

const ACTIVE_STATUSES = new Set(['active', 'trialing', 'expiring', 'cancelled']);

export class BillingService {
  static currentEnvironment(): BillingEnvironment {
    return env.NODE_ENV === 'production' ? 'production' : 'sandbox';
  }

  static entitlementsEnforced() {
    return Boolean(env.REVENUECAT_SECRET_API_KEY);
  }

  static verifyWebhookSignature(authorizationHeader: string | undefined, secret = env.REVENUECAT_WEBHOOK_SECRET) {
    if (!secret) {
      throw new AppError('RevenueCat webhook secret is not configured', 503);
    }
    if (!authorizationHeader) {
      throw new AppError('Missing webhook signature', 401);
    }

    const presented = authorizationHeader.startsWith('Bearer ')
      ? authorizationHeader.slice('Bearer '.length).trim()
      : authorizationHeader.trim();

    const expected = Buffer.from(secret);
    const actual = Buffer.from(presented);
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
      throw new AppError('Invalid webhook signature', 401);
    }
  }

  static mapStore(store?: string | null): MappedSubscription['billingProvider'] {
    const value = (store || '').toLowerCase();
    if (value.includes('app_store') || value === 'apple' || value === 'mac_app_store') return 'apple';
    if (value.includes('play') || value === 'google') return 'google';
    if (value.includes('amazon')) return 'amazon';
    if (value.includes('stripe')) return 'stripe';
    if (value.includes('promotional')) return 'promotional';
    if (value) return 'revenuecat';
    return 'unknown';
  }

  static mapInterval(productId?: string | null): 'monthly' | 'yearly' {
    const value = (productId || '').toLowerCase();
    if (/(year|annual|yearly|12mo|12_month)/.test(value)) return 'yearly';
    return 'monthly';
  }

  static mapPlanName(entitlements: string[], productId?: string | null) {
    if (entitlements.includes(CARE_CIRCLE_ENTITLEMENT) && entitlements.includes(OBSERVATION_ENTITLEMENT)) {
      return 'Family';
    }
    if (entitlements.includes(CARE_CIRCLE_ENTITLEMENT)) return 'Care Circle';
    if (entitlements.includes(OBSERVATION_ENTITLEMENT)) return 'Observation';
    if (productId) return productId;
    return 'Free';
  }

  static activeEntitlements(subscriber: RevenueCatSubscriber, now = new Date()) {
    const entitlements: string[] = [];
    for (const [id, entitlement] of Object.entries(subscriber.entitlements || {})) {
      if (!entitlement?.expires_date || new Date(entitlement.expires_date) > now) {
        entitlements.push(id);
      }
    }
    return entitlements;
  }

  static mapSubscriber(
    subscriber: RevenueCatSubscriber,
    environment: BillingEnvironment,
    now = new Date()
  ): MappedSubscription {
    const entitlements = this.activeEntitlements(subscriber, now);
    const subscriptions = Object.entries(subscriber.subscriptions || {});
    const latest = subscriptions.sort((a, b) => {
      const aDate = Date.parse(a[1]?.purchase_date || a[1]?.original_purchase_date || '') || 0;
      const bDate = Date.parse(b[1]?.purchase_date || b[1]?.original_purchase_date || '') || 0;
      return bDate - aDate;
    })[0];

    const productId = latest?.[0];
    const details = latest?.[1];
    const expiresAt = details?.expires_date ? new Date(details.expires_date) : undefined;
    const startedAt = details?.original_purchase_date || details?.purchase_date
      ? new Date(details.original_purchase_date || details.purchase_date || '')
      : undefined;
    const cancelledAt = details?.unsubscribe_detected_at ? new Date(details.unsubscribe_detected_at) : undefined;
    const refundedAt = details?.refunded_at ? new Date(details.refunded_at) : undefined;

    let status: MappedSubscription['status'] = 'inactive';
    if (refundedAt) {
      status = 'refunded';
    } else if (details?.billing_issues_detected_at) {
      status = 'past_due';
    } else if (expiresAt && expiresAt <= now) {
      status = cancelledAt ? 'cancelled' : 'expired';
    } else if (details?.period_type === 'trial') {
      status = 'trialing';
    } else if (cancelledAt && expiresAt && expiresAt > now) {
      status = 'cancelled';
    } else if (entitlements.length > 0 || (expiresAt && expiresAt > now)) {
      status = 'active';
    }

    return {
      planName: this.mapPlanName(entitlements, productId),
      verifiedPlan: entitlements.includes(CARE_CIRCLE_ENTITLEMENT)
        ? CARE_CIRCLE_ENTITLEMENT
        : entitlements.includes(OBSERVATION_ENTITLEMENT)
          ? OBSERVATION_ENTITLEMENT
          : 'none',
      planInterval: this.mapInterval(productId),
      amountCents: 0,
      entitlements,
      billingProvider: this.mapStore(details?.store),
      productId,
      status,
      environment,
      startedAt,
      renewsAt: expiresAt,
      expiresAt,
      cancelledAt,
      originalAppUserId: subscriber.original_app_user_id
    };
  }

  static async fetchSubscriber(appUserId: string, environment: BillingEnvironment): Promise<RevenueCatSubscriber> {
    const apiKey = environment === 'sandbox' ? env.REVENUECAT_SANDBOX_API_KEY : env.REVENUECAT_SECRET_API_KEY;
    const key = apiKey || env.REVENUECAT_SECRET_API_KEY;
    if (!key) {
      throw new AppError('RevenueCat is not configured', 503);
    }

    const response = await fetch(`${REVENUECAT_API}/${encodeURIComponent(appUserId)}`, {
      headers: {
        Authorization: `Bearer ${key}`,
        Accept: 'application/json',
        'X-Platform': 'server',
        'X-Is-Sandbox': environment === 'sandbox' ? 'true' : 'false'
      }
    });

    if (response.status === 404) {
      return { original_app_user_id: appUserId, entitlements: {}, subscriptions: {} };
    }
    if (!response.ok) {
      throw new AppError('Unable to verify subscription with RevenueCat', 502);
    }

    const payload = (await response.json()) as RevenueCatSubscriberResponse;
    return payload.subscriber || { original_app_user_id: appUserId, entitlements: {}, subscriptions: {} };
  }

  static async saveVerifiedState(userId: string, mapped: MappedSubscription) {
    const values = {
      ...mapped,
      lastVerifiedAt: new Date()
    };
    const $set = Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined));
    return Subscription.findOneAndUpdate(
      { userId, environment: mapped.environment },
      { $set },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
  }

  static async refreshUser(
    userId: string,
    options: { environment?: BillingEnvironment; subscriber?: RevenueCatSubscriber } = {}
  ) {
    const environment = options.environment || this.currentEnvironment();
    const subscriber = options.subscriber || (await this.fetchSubscriber(userId, environment));
    const mapped = this.mapSubscriber(subscriber, environment);
    const subscription = await this.saveVerifiedState(userId, mapped);
    return { subscription, mapped };
  }

  static webhookEnvironment(value?: string): BillingEnvironment {
    return String(value || '').toUpperCase() === 'SANDBOX' ? 'sandbox' : 'production';
  }

  static async handleWebhookEvent(event: RevenueCatWebhookEvent) {
    const eventId = event.id?.trim();
    if (!eventId) {
      throw new AppError('Webhook event id is required', 400);
    }

    const environment = this.webhookEnvironment(event.environment);
    const existing = await RevenueCatEvent.findOne({ eventId });
    if (existing) {
      return { duplicate: true as const, eventId, environment };
    }

    const appUserId = event.app_user_id || event.original_app_user_id;
    if (appUserId) {
      const user = await User.findById(appUserId).select('_id');
      if (user) {
        await this.refreshUser(user._id.toString(), { environment });
      }
    }

    try {
      await RevenueCatEvent.create({
        eventId,
        type: event.type || 'UNKNOWN',
        environment,
        appUserId,
        productId: event.product_id
      });
    } catch (error) {
      if ((error as { code?: number }).code === 11000) {
        return { duplicate: true as const, eventId, environment };
      }
      throw error;
    }

    return { duplicate: false as const, eventId, environment };
  }

  static async getVerifiedSubscription(userId: string, environment = this.currentEnvironment()) {
    return Subscription.findOne({ userId, environment });
  }

  static hasEntitlement(subscription: { entitlements?: string[]; status?: string } | null, entitlement: string) {
    if (!subscription) return false;
    if (!ACTIVE_STATUSES.has(subscription.status || '')) return false;
    return (subscription.entitlements || []).includes(entitlement);
  }

  static async assertObservationAccess(userId: string) {
    if (!this.entitlementsEnforced()) return;
    const user = await User.findById(userId).select('userType');
    if (user?.userType === 'admin' || user?.userType === 'daycare') return;

    const subscription = await this.getVerifiedSubscription(userId);
    if (!this.hasEntitlement(subscription, OBSERVATION_ENTITLEMENT) && !this.hasEntitlement(subscription, CARE_CIRCLE_ENTITLEMENT)) {
      throw new AppError('An active observation plan is required', 403);
    }
  }

  static async assertCareCircleAccess(userId: string) {
    if (!this.entitlementsEnforced()) return;
    const user = await User.findById(userId).select('userType');
    if (user?.userType === 'admin' || user?.userType === 'daycare') return;

    const subscription = await this.getVerifiedSubscription(userId);
    if (!this.hasEntitlement(subscription, CARE_CIRCLE_ENTITLEMENT)) {
      throw new AppError('A care circle plan is required to send personal invitations', 403);
    }
  }

  static async countFamilyMembers(childId: string) {
    const child = await Child.findById(childId).select('createdBy caregivers');
    if (!child) return 0;

    const people = new Set<string>();
    people.add(child.createdBy.toString());
    for (const caregiverId of child.caregivers || []) {
      people.add(caregiverId.toString());
    }

    const memberships = await CareCircleMembership.find({ childId, status: 'active' }).select('userId');
    for (const membership of memberships) {
      people.add(membership.userId.toString());
    }

    const invitations = await Invitation.find({
      childId,
      status: 'pending',
      type: 'care_circle'
    }).select('email');

    const occupiedEmails = new Set(
      (
        await User.find({ _id: { $in: [...people] } })
          .select('email')
      ).map((user) => user.email)
    );

    let pendingUniques = 0;
    for (const invitation of invitations) {
      if (occupiedEmails.has(invitation.email)) continue;
      occupiedEmails.add(invitation.email);
      pendingUniques += 1;
    }

    return people.size + pendingUniques;
  }

  static async assertFamilyCapacity(childId: string) {
    const count = await this.countFamilyMembers(childId);
    if (count >= FAMILY_UNIQUE_PERSON_LIMIT) {
      throw new AppError('This family already has the maximum of 3 people, including co-parents', 403);
    }
  }
}
