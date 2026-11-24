import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { AppError } from '../src/utils/AppError';
import { TokenService } from '../src/services/TokenService';
import { User } from '../src/modules/users/user.model';
import { Child } from '../src/modules/children/child.model';
import { CareCircleMembership } from '../src/modules/care-circle/care-circle-membership.model';
import { Invitation } from '../src/modules/care-circle/invitation.model';
import { Subscription } from '../src/modules/subscriptions/subscription.model';
import { RevenueCatEvent } from '../src/modules/billing/revenuecat-event.model';
import { BillingService } from '../src/modules/billing/billing.service';
import { DevelopmentDomain } from '../src/modules/domains/development-domain.model';
import { Observation } from '../src/modules/observations/observation.model';

let mongo: MongoMemoryServer;
const app = createApp();

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});

beforeEach(async () => {
  await mongoose.connection.dropDatabase();
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

const makeParent = (email: string, fullName = email) =>
  User.create({
    fullName,
    email,
    passwordHash: 'hash',
    userType: 'caregiver',
    caregiverRole: 'parent'
  });

const futureDate = () => new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
const pastDate = () => new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

const activeSubscriber = (productId = 'kidport_family_yearly') => ({
  original_app_user_id: 'user',
  entitlements: {
    observation_access: { expires_date: futureDate(), product_identifier: productId },
    care_circle_access: { expires_date: futureDate(), product_identifier: productId }
  },
  subscriptions: {
    [productId]: {
      expires_date: futureDate(),
      purchase_date: new Date().toISOString(),
      original_purchase_date: new Date().toISOString(),
      store: 'app_store',
      period_type: 'normal'
    }
  }
});

describe('BillingService mapping and refresh', () => {
  it('maps a RevenueCat subscriber into verified subscription fields', () => {
    const mapped = BillingService.mapSubscriber(activeSubscriber(), 'production');
    expect(mapped.planName).toBe('Family');
    expect(mapped.verifiedPlan).toBe('care_circle_access');
    expect(mapped.entitlements).toEqual(['observation_access', 'care_circle_access']);
    expect(mapped.billingProvider).toBe('apple');
    expect(mapped.productId).toBe('kidport_family_yearly');
    expect(mapped.status).toBe('active');
    expect(mapped.planInterval).toBe('yearly');
    expect(mapped.expiresAt).toBeInstanceOf(Date);
  });

  it('saves verified state for the signed-in user and returns it from refresh', async () => {
    const user = await makeParent('parent@example.com', 'Ava Parent');
    const { subscription } = await BillingService.refreshUser(user._id.toString(), {
      environment: 'production',
      subscriber: activeSubscriber()
    });

    expect(subscription.userId.toString()).toBe(user._id.toString());
    expect(subscription.verifiedPlan).toBe('care_circle_access');
    expect(subscription.entitlements).toEqual(['observation_access', 'care_circle_access']);
    expect(subscription.billingProvider).toBe('apple');
    expect(subscription.productId).toBe('kidport_family_yearly');
    expect(subscription.status).toBe('active');
    expect(subscription.environment).toBe('production');
    expect(subscription.expiresAt).toBeInstanceOf(Date);
    expect(subscription.lastVerifiedAt).toBeInstanceOf(Date);
  });

  it('keeps sandbox webhook refreshes isolated from production', async () => {
    const user = await makeParent('parent@example.com');
    await BillingService.refreshUser(user._id.toString(), {
      environment: 'production',
      subscriber: activeSubscriber('kidport_family_yearly')
    });
    await BillingService.refreshUser(user._id.toString(), {
      environment: 'sandbox',
      subscriber: {
        original_app_user_id: user._id.toString(),
        entitlements: {},
        subscriptions: {
          kidport_family_yearly: {
            expires_date: pastDate(),
            purchase_date: pastDate(),
            refunded_at: pastDate(),
            store: 'app_store'
          }
        }
      }
    });

    const production = await Subscription.findOne({ userId: user._id, environment: 'production' });
    const sandbox = await Subscription.findOne({ userId: user._id, environment: 'sandbox' });
    expect(production?.status).toBe('active');
    expect(sandbox?.status).toBe('refunded');
  });

  it('rejects invalid webhook signatures', () => {
    expect(() => BillingService.verifyWebhookSignature(undefined, 'secret')).toThrow(AppError);
    expect(() => BillingService.verifyWebhookSignature('wrong', 'secret')).toThrow('Invalid webhook signature');
    expect(() => BillingService.verifyWebhookSignature('Bearer secret', 'secret')).not.toThrow();
  });

  it('deduplicates RevenueCat events by id and reuses refresh', async () => {
    const user = await makeParent('parent@example.com');
    vi.spyOn(BillingService, 'fetchSubscriber').mockResolvedValue(activeSubscriber());

    const event = {
      id: 'evt_1',
      type: 'RENEWAL',
      app_user_id: user._id.toString(),
      environment: 'PRODUCTION',
      product_id: 'kidport_family_yearly'
    };

    const first = await BillingService.handleWebhookEvent(event);
    const second = await BillingService.handleWebhookEvent(event);

    expect(first.duplicate).toBe(false);
    expect(second.duplicate).toBe(true);
    expect(await RevenueCatEvent.countDocuments({ eventId: 'evt_1' })).toBe(1);
    expect(BillingService.fetchSubscriber).toHaveBeenCalledTimes(1);
    const saved = await Subscription.findOne({ userId: user._id, environment: 'production' });
    expect(saved?.status).toBe('active');
  });
});

describe('billing HTTP routes', () => {
  it('requires a JWT for POST /billing/refresh and accepts an empty body', async () => {
    await request(app).post('/api/v1/billing/refresh').send({}).expect(401);

    const user = await makeParent('parent@example.com');
    vi.spyOn(BillingService, 'fetchSubscriber').mockResolvedValue(activeSubscriber());

    const response = await request(app)
      .post('/api/v1/billing/refresh')
      .set('Authorization', `Bearer ${TokenService.signAccessToken(user._id)}`)
      .send({})
      .expect(200);

    expect(response.body.success).toBe(true);
    expect(response.body.data.verifiedPlan).toBe('care_circle_access');
    expect(response.body.data.entitlements).toEqual(['observation_access', 'care_circle_access']);
    expect(response.body.data.billingProvider).toBe('apple');
    expect(response.body.data.productId).toBe('kidport_family_yearly');
    expect(response.body.data.status).toBe('active');
  });

  it('verifies the webhook signature then processes renewals', async () => {
    const user = await makeParent('parent@example.com');
    vi.spyOn(BillingService, 'verifyWebhookSignature').mockImplementation(() => undefined);
    vi.spyOn(BillingService, 'fetchSubscriber').mockResolvedValue(activeSubscriber());

    const response = await request(app)
      .post('/api/v1/webhooks/revenuecat')
      .send({
        event: {
          id: 'evt_renewal',
          type: 'RENEWAL',
          app_user_id: user._id.toString(),
          environment: 'PRODUCTION',
          product_id: 'kidport_family_yearly'
        }
      })
      .expect(200);

    expect(response.body.data.duplicate).toBe(false);
    expect(response.body.data.environment).toBe('production');
  });
});

describe('family limit and observation access', () => {
  it('enforces the three-person family limit including co-parents', async () => {
    const owner = await makeParent('owner@example.com', 'Owner');
    const coparent = await makeParent('coparent@example.com', 'Co Parent');
    const nanny = await makeParent('nanny@example.com', 'Nanny');
    const child = await Child.create({
      fullName: 'Ava',
      dateOfBirth: new Date('2022-01-01'),
      createdBy: owner._id,
      caregivers: [owner._id, coparent._id]
    });
    await CareCircleMembership.create({
      childId: child._id,
      userId: nanny._id,
      role: 'nanny',
      relationship: 'nanny',
      status: 'active'
    });

    expect(await BillingService.countFamilyMembers(child._id.toString())).toBe(3);
    await expect(BillingService.assertFamilyCapacity(child._id.toString())).rejects.toThrow(
      'This family already has the maximum of 3 people, including co-parents'
    );

    await request(app)
      .post(`/api/v1/children/${child._id}/care-circle/invite`)
      .set('Authorization', `Bearer ${TokenService.signAccessToken(owner._id)}`)
      .send({ email: 'fourth@example.com', role: 'relative' })
      .expect(403);
  });

  it('counts pending personal invitations toward the family cap', async () => {
    const owner = await makeParent('owner@example.com');
    const coparent = await makeParent('coparent@example.com');
    const child = await Child.create({
      fullName: 'Ava',
      dateOfBirth: new Date('2022-01-01'),
      createdBy: owner._id,
      caregivers: [owner._id, coparent._id]
    });
    await Invitation.create({
      type: 'care_circle',
      tokenHash: 'pending-token',
      email: 'pending@example.com',
      childId: child._id,
      invitedBy: owner._id,
      role: 'relative',
      status: 'pending',
      expiresAt: new Date(Date.now() + 86400000)
    });

    expect(await BillingService.countFamilyMembers(child._id.toString())).toBe(3);
  });

  it('requires a verified observation plan before creating or publishing observations', async () => {
    vi.spyOn(BillingService, 'entitlementsEnforced').mockReturnValue(true);
    const owner = await makeParent('owner@example.com');
    const child = await Child.create({
      fullName: 'Ava',
      dateOfBirth: new Date('2022-01-01'),
      createdBy: owner._id,
      caregivers: [owner._id]
    });
    const domain = await DevelopmentDomain.create({ name: 'Language & Literacy', slug: 'language-literacy' });
    const token = TokenService.signAccessToken(owner._id);

    await request(app)
      .post(`/api/v1/children/${child._id}/observations`)
      .set('Authorization', `Bearer ${token}`)
      .send({
        observation: 'Ava named a color.',
        keyword: 'steady',
        domain: domain._id.toString()
      })
      .expect(403);

    await BillingService.saveVerifiedState(owner._id.toString(), {
      planName: 'Observation',
      verifiedPlan: 'observation_access',
      planInterval: 'monthly',
      amountCents: 0,
      entitlements: ['observation_access'],
      billingProvider: 'apple',
      productId: 'kidport_observation_monthly',
      status: 'active',
      environment: BillingService.currentEnvironment()
    });

    const created = await request(app)
      .post(`/api/v1/children/${child._id}/observations`)
      .set('Authorization', `Bearer ${token}`)
      .send({
        observation: 'Draft note',
        status: 'draft'
      })
      .expect(201);

    await Subscription.updateOne(
      { userId: owner._id, environment: BillingService.currentEnvironment() },
      { $set: { status: 'expired', entitlements: [] } }
    );

    await request(app)
      .patch(`/api/v1/observations/${created.body.data.id}`)
      .set('Authorization', `Bearer ${token}`)
      .send({
        observation: 'Ava named a color.',
        keyword: 'steady',
        domain: domain._id.toString(),
        status: 'active'
      })
      .expect(403);

    expect(await Observation.countDocuments({ status: 'active' })).toBe(0);
  });

  it('requires care_circle_access before sending a personal invitation when billing is enforced', async () => {
    vi.spyOn(BillingService, 'entitlementsEnforced').mockReturnValue(true);
    const owner = await makeParent('owner@example.com');
    const child = await Child.create({
      fullName: 'Ava',
      dateOfBirth: new Date('2022-01-01'),
      createdBy: owner._id,
      caregivers: [owner._id]
    });

    await request(app)
      .post(`/api/v1/children/${child._id}/invitations`)
      .set('Authorization', `Bearer ${TokenService.signAccessToken(owner._id)}`)
      .send({ email: 'friend@example.com', role: 'relative' })
      .expect(403);

    await BillingService.saveVerifiedState(owner._id.toString(), {
      planName: 'Care Circle',
      verifiedPlan: 'care_circle_access',
      planInterval: 'monthly',
      amountCents: 0,
      entitlements: ['care_circle_access'],
      billingProvider: 'apple',
      productId: 'kidport_family_monthly',
      status: 'active',
      environment: BillingService.currentEnvironment()
    });

    await request(app)
      .post(`/api/v1/children/${child._id}/invitations`)
      .set('Authorization', `Bearer ${TokenService.signAccessToken(owner._id)}`)
      .send({ email: 'friend@example.com', role: 'relative' })
      .expect(201);
  });
});
