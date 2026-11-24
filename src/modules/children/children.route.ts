import { Router } from 'express';
import { Types } from 'mongoose';
import { z } from 'zod';
import { requireAuth } from '../../middlewares/auth';
import { requireChildAccess, requireChildOwner } from '../../middlewares/authorization';
import { upload } from '../../middlewares/upload';
import { validate } from '../../middlewares/validate';
import { asyncHandler } from '../../utils/asyncHandler';
import { AppError } from '../../utils/AppError';
import { ok, paginated } from '../../utils/apiResponse';
import { paginationFromQuery } from '../../utils/pagination';
import { calculateAge } from '../../utils/date';
import { developmentalAgeDisplay } from '../../utils/developmentalAge';
import { randomToken, hashToken } from '../../utils/crypto';
import { DEVELOPMENT_STAGE_SCORE } from '../../constants/stages';
import { AccessibleChildrenService } from '../../services/AccessibleChildrenService';
import { DailyAiInsightService } from '../../services/DailyAiInsightService';
import { DevelopmentScoringService } from '../../services/DevelopmentScoringService';
import { ObservationService } from '../../services/ObservationService';
import { ReportService } from '../../services/ReportService';
import { EmailService } from '../../services/EmailService';
import { DaycareAccountService } from '../../services/DaycareAccountService';
import { StorageService } from '../../services/StorageService';
import { SocialResponseService } from '../../services/SocialResponseService';
import { NotificationService } from '../../services/NotificationService';
import { BillingService } from '../billing/billing.service';
import { Child } from './child.model';
import { CareCircleMembership } from '../care-circle/care-circle-membership.model';
import { User } from '../users/user.model';
import { Daycare } from '../daycare/daycare.model';
import { DaycareMember } from '../daycare/daycare-member.model';
import { DaycareChildAssignment } from '../daycare/daycare-child-assignment.model';
import { Invitation } from '../care-circle/invitation.model';
import { Observation } from '../observations/observation.model';

export const childrenRouter = Router();
childrenRouter.use(requireAuth);

const childResponse = (child: InstanceType<typeof Child>) => {
  const data = child.toObject();
  const { profilePhoto: _profilePhoto, ...rest } = data;
  return { ...rest, profileImage: child.profilePhoto?.url, age: calculateAge(child.dateOfBirth), developmentalAge: developmentalAgeDisplay(child.developmentalAge) };
};

const queryString = (value: unknown) => {
  const stringValue = Array.isArray(value) ? value[0] : value;
  return typeof stringValue === 'string' ? stringValue.trim() : undefined;
};

const childInvitationSchema = z.object({
  body: z
    .object({
      daycareId: z.string().optional(),
      email: z.string().email().optional(),
      role: z.string().optional(),
      message: z.string().optional()
    })
    .refine((body) => Boolean(body.daycareId) !== Boolean(body.email), 'Send either daycareId or email')
    .refine((body) => Boolean(body.daycareId || body.role), 'role is required for parent invitations')
});

const queueCareCircleInvitation = async (input: {
  childId: string;
  email: string;
  role: string;
  message?: string;
  invitedById: string;
  invitedByName?: string;
  invitedByEmail: string;
}) => {
  const email = input.email.toLowerCase().trim();
  if (email === input.invitedByEmail) throw new AppError('You cannot invite your own email', 400);
  if (['daycare', 'daycare_admin', 'daycare_employee'].includes(input.role)) {
    throw new AppError('Use daycareId for daycare invitations', 400);
  }

  const child = await Child.findById(input.childId);
  if (!child) throw new AppError('Child not found', 404);
  await BillingService.assertCareCircleAccess(input.invitedById);
  await BillingService.assertFamilyCapacity(input.childId);

  const invitedUser = await User.findOne({ email, status: 'active' });
  if (invitedUser) {
    const existingMember = await CareCircleMembership.findOne({ childId: input.childId, userId: invitedUser._id, status: 'active' });
    if (existingMember) throw new AppError('This caregiver is already in the care circle', 409);
  }

  const pendingInvitation = await Invitation.findOne({
    type: 'care_circle',
    childId: input.childId,
    email,
    status: 'pending',
    expiresAt: { $gt: new Date() }
  });
  if (pendingInvitation) throw new AppError('A pending invitation already exists for this email', 409);

  const token = randomToken();
  const invitation = await Invitation.create({
    type: 'care_circle',
    tokenHash: hashToken(token),
    email,
    childId: input.childId,
    invitedBy: input.invitedById,
    role: input.role,
    message: input.message,
    expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
  });
  void EmailService.careCircleInvite(email, token, child.fullName, input.role, input.message).catch(() => {});
  void NotificationService.createChildInvitationNotifications({
    childId: input.childId,
    invitationId: invitation._id.toString(),
    actorId: input.invitedById,
    actorName: input.invitedByName,
    childName: child.fullName,
    invitedEmail: email,
    invitationType: 'care_circle',
    role: input.role
  }).catch(() => {});

  return { invitationId: invitation._id, emailStatus: 'queued', type: 'care_circle' };
};

const resolveApprovedDaycare = async (daycareIdOrOwnerId: string) => {
  if (!Types.ObjectId.isValid(daycareIdOrOwnerId)) throw new AppError('Valid daycareId is required', 400);

  const daycare = await Daycare.findOne({ _id: daycareIdOrOwnerId, status: 'active' });
  if (daycare) {
    const daycareOwner = await User.findOne({ _id: daycare.ownerId, userType: 'daycare', status: 'active' });
    if (!daycareOwner) throw new AppError('Daycare account must be approved before invitation', 403);
    await DaycareAccountService.ensureOwnerDaycare(daycareOwner);
    const daycareAdmin = await DaycareMember.findOne({ daycareId: daycare._id, userId: daycareOwner._id, role: 'daycare_admin', status: 'active' });
    if (!daycareAdmin) throw new AppError('Daycare account must be approved before invitation', 403);
    return { daycare, daycareOwner };
  }

  const daycareOwner = await User.findOne({ _id: daycareIdOrOwnerId, userType: 'daycare' });
  if (!daycareOwner) throw new AppError('Daycare not found', 404);
  if (daycareOwner.status !== 'active') throw new AppError('Daycare account must be approved before invitation', 403);

  const ownerDaycare = await DaycareAccountService.ensureOwnerDaycare(daycareOwner);
  return { daycare: ownerDaycare, daycareOwner };
};

const queueDaycareInvitation = async (input: { childId: string; daycareId: string; message?: string; invitedById: string; invitedByName?: string }) => {
  const { daycare, daycareOwner } = await resolveApprovedDaycare(input.daycareId);
  const child = await Child.findById(input.childId);
  if (!child) throw new AppError('Child not found', 404);

  const existingAssignment = await DaycareChildAssignment.findOne({
    childId: input.childId,
    daycareId: daycare._id,
    status: { $in: ['pending', 'active'] }
  });
  if (existingAssignment) throw new AppError('This child is already invited or assigned to this daycare', 409);

  const pendingInvitation = await Invitation.findOne({
    type: 'daycare_child_assignment',
    childId: input.childId,
    daycareId: daycare._id,
    status: 'pending',
    expiresAt: { $gt: new Date() }
  });
  if (pendingInvitation) throw new AppError('A pending daycare invitation already exists for this child and daycare', 409);

  const token = randomToken();
  const invitation = await Invitation.create({
    type: 'daycare_child_assignment',
    tokenHash: hashToken(token),
    email: daycare.email ?? daycareOwner.email,
    childId: input.childId,
    daycareId: daycare._id,
    invitedBy: input.invitedById,
    message: input.message,
    expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
  });
  await DaycareChildAssignment.updateOne(
    { childId: input.childId, daycareId: daycare._id },
    { $set: { assignedBy: input.invitedById, status: 'active', acceptedAt: new Date() }, $unset: { classroomId: '', acceptedBy: '' } },
    { upsert: true }
  );
  void EmailService.daycareInvite(invitation.email, token, child.fullName).catch(() => {});
  void NotificationService.createChildInvitationNotifications({
    childId: input.childId,
    invitationId: invitation._id.toString(),
    daycareId: daycare._id.toString(),
    actorId: input.invitedById,
    actorName: input.invitedByName,
    childName: child.fullName,
    invitedEmail: invitation.email,
    invitationType: 'daycare_child_assignment'
  }).catch(() => {});

  return { invitationId: invitation._id, emailStatus: 'queued', type: 'daycare_child_assignment' };
};

const applyObservationFilters = async (filter: Record<string, unknown>, query: Record<string, unknown>) => {
  const domain = queryString(query.domainName) ?? queryString(query.domain) ?? queryString(query.domainId);
  const keyword = queryString(query.keyword) ?? queryString(query.stage);
  const startDate = queryString(query.startDate);
  const endDate = queryString(query.endDate);
  if (domain) filter.domainId = await ObservationService.resolveDomainId(domain);
  if (keyword) filter.stage = keyword;
  if (startDate || endDate) {
    filter.occurredAt = {
      ...(startDate ? { $gte: new Date(startDate) } : {}),
      ...(endDate ? { $lte: new Date(endDate) } : {})
    };
  }
  return filter;
};

const visibleObservationStatusFilter = (authorId: unknown) => ({
  $or: [{ status: 'active' }, { status: 'draft', authorId }]
});

const applyObservationStatusFilter = (filter: Record<string, unknown>, query: Record<string, unknown>) => {
  const status = queryString(query.status);
  if (!status) return filter;
  if (status !== 'active' && status !== 'draft') throw new AppError('Status must be active or draft', 400);
  filter.status = status;
  return filter;
};

const emptyKeywordCounts = () => ({
  emerging: 0,
  building: 0,
  steady: 0,
  confident: 0
});

const keywordCountsForObservationFilter = async (filter: Record<string, unknown>) => {
  const keywordFilter = { ...filter };
  delete keywordFilter.stage;
  const keywords = Object.keys(DEVELOPMENT_STAGE_SCORE) as Array<keyof typeof DEVELOPMENT_STAGE_SCORE>;
  const counts = await Promise.all(
    keywords.map(async (keyword) => [keyword, await Observation.countDocuments({ ...keywordFilter, stage: keyword })] as const)
  );
  return { ...emptyKeywordCounts(), ...Object.fromEntries(counts) };
};

type DomainAnalytics = {
  domainId: string | null;
  domain: string | null;
  total: number;
  milestones: number;
  keywords: ReturnType<typeof emptyKeywordCounts>;
  scoreSum: number;
  scoreCount: number;
};

const childObservationAnalytics = async (childId: string, query: Record<string, unknown>) => {
  const filter = await applyObservationFilters({ childId, status: 'active' }, query);
  const observations = await Observation.find(filter)
    .populate('domainId', 'name slug')
    .select('domainId type stage stageScore isMilestone occurredAt')
    .sort({ occurredAt: 1 });

  const byKeyword = emptyKeywordCounts();
  const byType = { text: 0, voice: 0, photo: 0, video: 0 };
  const byDomain = new Map<string, DomainAnalytics>();
  let firstObservedAt: Date | null = null;
  let lastObservedAt: Date | null = null;
  let totalMilestones = 0;
  let scoreSum = 0;
  let scoreCount = 0;

  for (const observation of observations) {
    const data = observation.toObject() as {
      domainId?: { _id?: unknown; name?: string } | string;
      type?: keyof typeof byType;
      stage?: keyof typeof DEVELOPMENT_STAGE_SCORE;
      stageScore?: number;
      isMilestone?: boolean;
      occurredAt?: Date;
    };
    const stage = data.stage;
    const stageScore = data.stageScore ?? (stage ? DEVELOPMENT_STAGE_SCORE[stage] : undefined);

    if (stage) byKeyword[stage] += 1;
    if (data.type && data.type in byType) byType[data.type] += 1;
    if (data.isMilestone) totalMilestones += 1;
    if (typeof stageScore === 'number') {
      scoreSum += stageScore;
      scoreCount += 1;
    }
    if (data.occurredAt) {
      firstObservedAt ??= data.occurredAt;
      lastObservedAt = data.occurredAt;
    }

    const domainId = typeof data.domainId === 'object' && data.domainId?._id ? String(data.domainId._id) : data.domainId ? String(data.domainId) : null;
    const domainName = typeof data.domainId === 'object' ? data.domainId.name ?? null : null;
    const domainKey = domainId ?? 'unknown';
    const domain = byDomain.get(domainKey) ?? {
      domainId,
      domain: domainName,
      total: 0,
      milestones: 0,
      keywords: emptyKeywordCounts(),
      scoreSum: 0,
      scoreCount: 0
    };

    domain.total += 1;
    if (data.isMilestone) domain.milestones += 1;
    if (stage) domain.keywords[stage] += 1;
    if (typeof stageScore === 'number') {
      domain.scoreSum += stageScore;
      domain.scoreCount += 1;
    }
    byDomain.set(domainKey, domain);
  }

  return {
    childId,
    totalObservations: observations.length,
    totalMilestones,
    averageStageScore: scoreCount ? Math.round((scoreSum / scoreCount) * 10) / 10 : null,
    averageProgress: scoreCount ? Math.round((scoreSum / (4 * scoreCount)) * 100) : null,
    firstObservedAt,
    lastObservedAt,
    byKeyword,
    byType,
    byDomain: Array.from(byDomain.values()).map(({ scoreSum: domainScoreSum, scoreCount: domainScoreCount, ...domain }) => ({
      ...domain,
      averageProgress: domainScoreCount ? Math.round((domainScoreSum / (4 * domainScoreCount)) * 100) : null
    })),
    filters: {
      domain: queryString(query.domainName) ?? queryString(query.domain) ?? queryString(query.domainId) ?? null,
      keyword: queryString(query.keyword) ?? queryString(query.stage) ?? null,
      startDate: queryString(query.startDate) ?? null,
      endDate: queryString(query.endDate) ?? null
    },
    lastCalculatedAt: new Date()
  };
};

type DevelopmentReport = Awaited<ReturnType<typeof ReportService.developmentReport>>;
type DomainReport = DevelopmentReport['domainReports'][number];
type FlagToDiscuss = DevelopmentReport['flagsToDiscuss']['items'][number];

const normalizeDomainName = (value?: string) => value?.trim().toLowerCase();

const fallbackDomainGuidance = (domain: DomainReport) => {
  const domainName = domain.domain.toLowerCase();
  if (domain.observationCount === 0 || domain.status === 'not-enough-data') {
    return `Add a few ${domainName} observations across different days so the guidance can reflect real patterns.`;
  }
  if (domain.status === 'needs-support') {
    return `Use short, repeatable ${domainName} activities during daily routines and watch for small changes in confidence.`;
  }
  if (domain.status === 'improving') {
    return `Continue the ${domainName} activities that are working, and add one slightly harder step when the child seems comfortable.`;
  }
  return `Keep everyday ${domainName} practice playful and notice one small change this week.`;
};

const domainGuidanceFromReport = (report: DevelopmentReport) => {
  const flagsByDomain = report.flagsToDiscuss.items.reduce((map, flag) => {
    const domainKey = normalizeDomainName(flag.domain);
    if (!domainKey) return map;
    map.set(domainKey, [...(map.get(domainKey) ?? []), flag]);
    return map;
  }, new Map<string, FlagToDiscuss[]>());

  return report.domainReports.map((domain) => {
    const domainKey = normalizeDomainName(domain.domain);
    const flagGuidance = (domainKey ? flagsByDomain.get(domainKey) : undefined)?.map((flag) => flag.recommendation).filter(Boolean) ?? [];
    const fallbackGuidance = fallbackDomainGuidance(domain);
    const guidance = [...flagGuidance, ...(fallbackGuidance ? [fallbackGuidance] : [])];

    return {
      domain: domain.domain,
      guidance: guidance.length > 0 ? guidance : null
    };
  });
};

const measurementSchema = z.union([
  z.coerce.number().positive(),
  z.object({ value: z.coerce.number().positive(), unit: z.string().optional(), measuredAt: z.coerce.date().optional() })
]);

const genderSchema = z.preprocess(
  (value) => (typeof value === 'string' ? value.trim().toLowerCase().replace(/[\s-]+/g, '_') : value),
  z.enum(['female', 'male', 'non_binary', 'prefer_not_to_say', 'other'])
);

const childSchema = z.object({
  body: z
    .object({
      fullName: z.string().min(1).optional(),
      name: z.string().min(1).optional(),
      nickname: z.string().optional(),
      dateOfBirth: z.coerce.date().optional(),
      dob: z.coerce.date().optional(),
      gender: genderSchema,
      bloodType: z.string().optional(),
      height: measurementSchema.optional(),
      weight: measurementSchema.optional()
    })
    .superRefine((body, ctx) => {
      if (!body.fullName && !body.name) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['name'], message: 'Name is required' });
      }
      if (!body.dateOfBirth && !body.dob) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['dob'], message: 'Date of birth is required' });
      }
    })
});

const updateChildSchema = z.object({
  body: z.object({
    fullName: z.string().min(1).optional(),
    name: z.string().min(1).optional(),
    nickname: z.string().optional(),
    dateOfBirth: z.coerce.date().optional(),
    dob: z.coerce.date().optional(),
    gender: genderSchema.optional(),
    bloodType: z.string().optional(),
    height: measurementSchema.optional(),
    weight: measurementSchema.optional()
  })
});

const measurement = (value: unknown, unit: string) => {
  if (value === undefined) return undefined;
  if (typeof value === 'number') return { value, unit, measuredAt: new Date() };
  return value;
};

const childPayload = (body: Record<string, unknown>) => ({
  fullName: body.fullName ?? body.name,
  nickname: body.nickname,
  dateOfBirth: body.dateOfBirth ?? body.dob,
  gender: body.gender,
  bloodType: body.bloodType,
  height: measurement(body.height, 'in'),
  weight: measurement(body.weight, 'lbs')
});

childrenRouter.post(
  '/children',
  upload.single('photo'),
  validate(childSchema),
  asyncHandler(async (req, res) => {
    const child = new Child({
      ...childPayload(req.body),
      createdBy: req.user!._id,
      caregivers: [req.user!._id]
    });
    if (req.file) child.profilePhoto = await StorageService.uploadBuffer(`children/${child._id}/profile`, req.file);
    await child.save();
    await CareCircleMembership.create({
      childId: child._id,
      userId: req.user!._id,
      role: req.user!.caregiverRole ?? 'parent',
      relationship: req.user!.caregiverRole ?? 'parent',
      permissions: { canView: true, canComment: true, canObserve: true, canInvite: true, canManage: true }
    });
    void NotificationService.createForAdmins('child_created', 'New child profile', `${child.fullName} was added by ${req.user!.fullName}.`, {
      childId: child._id.toString(),
      userId: req.user!._id.toString(),
      link: '/children'
    }).catch(() => {});
    ok(res, 'Child created', childResponse(child), 201);
  })
);

childrenRouter.get(
  '/children/selector',
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = paginationFromQuery(req.query);
    const ids = await AccessibleChildrenService.idsForUser(req.user!._id.toString());
    const filter = { _id: { $in: ids }, status: { $ne: 'deleted' } };
    const [total, children] = await Promise.all([
      Child.countDocuments(filter),
      Child.find(filter).select('fullName nickname profilePhoto dateOfBirth developmentalAge').sort({ fullName: 1 }).skip(skip).limit(limit)
    ]);
    paginated(
      res,
      'Child selector',
      children.map((child) => ({
        id: child._id,
        profileImage: child.profilePhoto?.url,
        name: child.nickname ?? child.fullName,
        age: calculateAge(child.dateOfBirth),
        developmentalAge: developmentalAgeDisplay(child.developmentalAge),
        active: req.user!.activeChildId?.toString() === child._id.toString()
      })),
      page,
      limit,
      total
    );
  })
);

childrenRouter.get(
  '/children',
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = paginationFromQuery(req.query);
    const ids = await AccessibleChildrenService.idsForUser(req.user!._id.toString());
    const filter = { _id: { $in: ids }, status: { $ne: 'deleted' } };
    const [total, children] = await Promise.all([
      Child.countDocuments(filter),
      Child.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit)
    ]);
    paginated(res, 'Children', children.map(childResponse), page, limit, total);
  })
);

childrenRouter.get('/children/:childId', requireChildAccess(), asyncHandler(async (req, res) => {
  const child = await Child.findById(req.params.childId);
  ok(res, 'Child', child ? childResponse(child) : null);
}));

childrenRouter.patch(
  '/children/:childId',
  requireChildOwner(),
  upload.single('photo'),
  validate(updateChildSchema),
  asyncHandler(async (req, res) => {
        const payload = Object.fromEntries(Object.entries(childPayload(req.body)).filter(([, value]) => value !== undefined));
    if (req.file) payload.profilePhoto = await StorageService.uploadBuffer(`children/${req.params.childId}/profile`, req.file);
        const child = await Child.findByIdAndUpdate(req.params.childId, { $set: payload }, { new: true });
    ok(res, 'Child updated', child ? childResponse(child) : null);
  })
);

childrenRouter.delete('/children/:childId', requireChildOwner(), asyncHandler(async (req, res) => {
  await Child.updateOne({ _id: req.params.childId }, { $set: { status: 'deleted', deletedAt: new Date() } });
  ok(res, 'Child deleted');
}));

childrenRouter.get('/children/:childId/development-progress', requireChildAccess(), asyncHandler(async (req, res) => {
  const [progress, todayInsight] = await Promise.all([
    DevelopmentScoringService.calculateChildProgress(req.params.childId),
    DailyAiInsightService.getTodayInsight(req.params.childId)
  ]);
  ok(res, 'Development progress', { ...progress, todayInsight });
}));

childrenRouter.get('/children/:childId/observation-summary', requireChildAccess(), asyncHandler(async (req, res) => {
  ok(res, 'Observation summary', await DevelopmentScoringService.calculateObservationSummary(req.params.childId));
}));

childrenRouter.get('/children/:childId/observations/analytics', requireChildAccess(), asyncHandler(async (req, res) => {
  ok(res, 'Observation analytics', await childObservationAnalytics(req.params.childId, req.query));
}));

childrenRouter.get('/children/:childId/dashboard', requireChildAccess(), asyncHandler(async (req, res) => {
  const child = await Child.findById(req.params.childId);
  const [progress, todayInsight, observationSummary, careCircle, recentActivities] = await Promise.all([
    DevelopmentScoringService.calculateChildProgress(req.params.childId),
    DailyAiInsightService.getTodayInsight(req.params.childId),
    DevelopmentScoringService.calculateObservationSummary(req.params.childId),
    CareCircleMembership.find({ childId: req.params.childId, status: 'active' }).populate('userId', 'fullName profilePhoto caregiverRole daycareRole'),
    Observation.find({ childId: req.params.childId, status: 'active' })
      .populate('childId domainId indicatorId', 'fullName nickname profilePhoto name slug title')
      .populate('authorId', 'fullName profilePhoto caregiverRole daycareRole userType')
      .sort({ createdAt: -1 })
      .limit(10)
  ]);
  const activityCounts = await SocialResponseService.observationCountMaps(recentActivities.map((item) => item._id));
  ok(res, 'Dashboard', {
    child: child ? childResponse(child) : null,
    todayInsight,
    developmentProgress: progress.domains,
    observationSummary,
    pediatricReport: {
      overallScore: DevelopmentScoringService.calculateOverallScore(progress.domains),
      developmentalAge: developmentalAgeDisplay(child?.developmentalAge)
    },
    careCircle,
    recentActivities: SocialResponseService.observations(recentActivities, activityCounts)
  });
}));

childrenRouter.get('/children/:childId/activities', requireChildAccess(), asyncHandler(async (req, res) => {
  const { page, limit, skip } = paginationFromQuery(req.query);
  const filter = applyObservationStatusFilter(
    await applyObservationFilters({ childId: req.params.childId, ...visibleObservationStatusFilter(req.user!._id) }, req.query),
    req.query
  );
  const [total, keywordCounts] = await Promise.all([
    Observation.countDocuments(filter),
    keywordCountsForObservationFilter(filter)
  ]);
  const activities = await Observation.find(filter)
    .populate('childId domainId indicatorId', 'fullName nickname profilePhoto name slug title')
    .populate('authorId', 'fullName profilePhoto caregiverRole daycareRole userType')
    .sort({ createdAt: -1 })
    .skip(skip)
    .limit(limit);
  const counts = await SocialResponseService.observationCountMaps(activities.map((item) => item._id));
  res.json({
    success: true,
    message: 'Activities',
    data: SocialResponseService.observations(activities, counts),
    keywordCounts,
    pagination: { page, limit, total, totalPages: Math.ceil(total / limit) }
  });
}));

childrenRouter.get('/children/:childId/activity-history', requireChildAccess(), asyncHandler(async (req, res) => {
  const { page, limit, skip } = paginationFromQuery(req.query);
  const filter = applyObservationStatusFilter(
    await applyObservationFilters({ childId: req.params.childId, ...visibleObservationStatusFilter(req.user!._id) }, req.query),
    req.query
  );
  const [total, activities, keywordCounts] = await Promise.all([
    Observation.countDocuments(filter),
    Observation.find(filter)
      .populate('childId domainId indicatorId', 'fullName nickname profilePhoto name slug title')
      .populate('authorId', 'fullName profilePhoto caregiverRole daycareRole userType')
      .sort({ occurredAt: -1 })
      .skip(skip)
      .limit(limit),
    keywordCountsForObservationFilter(filter)
  ]);
  const counts = await SocialResponseService.observationCountMaps(activities.map((item) => item._id));
  res.json({
    success: true,
    message: 'Activity history',
    data: SocialResponseService.observations(activities, counts),
    keywordCounts,
    pagination: { page, limit, total, totalPages: Math.ceil(total / limit) }
  });
}));

childrenRouter.get('/children/:childId/milestones', requireChildAccess(), asyncHandler(async (req, res) => {
  const { page, limit, skip } = paginationFromQuery(req.query);
  const filter: Record<string, unknown> = { childId: req.params.childId, isMilestone: true, status: 'active' };
  if (req.query.domain) filter.domainId = req.query.domain;
  const [total, milestones, analytics] = await Promise.all([
    Observation.countDocuments(filter),
    Observation.find(filter)
      .populate('childId', 'fullName nickname profilePhoto dateOfBirth gender')
      .populate('domainId indicatorId', 'name slug title')
      .populate('authorId', 'fullName email profilePhoto caregiverRole daycareRole userType')
      .sort({ occurredAt: -1 })
      .skip(skip)
      .limit(limit),
    childObservationAnalytics(req.params.childId, req.query)
  ]);
  const counts = await SocialResponseService.observationCountMaps(milestones.map((item) => item._id));
  res.json({
    success: true,
    message: 'Milestones',
    data: SocialResponseService.observations(milestones, counts),
    analytics,
    pagination: { page, limit, total, totalPages: Math.ceil(total / limit) }
  });
}));

childrenRouter.get('/children/:childId/achievements', requireChildAccess(), asyncHandler(async (req, res) => {
  const { page, limit, skip } = paginationFromQuery(req.query);
  const filter = { childId: req.params.childId, isMilestone: true, status: 'active' };
  const [total, achievements] = await Promise.all([
    Observation.countDocuments(filter),
    Observation.find(filter)
      .populate('childId', 'fullName nickname profilePhoto dateOfBirth gender')
      .populate('domainId indicatorId', 'name slug title')
      .populate('authorId', 'fullName email profilePhoto caregiverRole daycareRole userType')
      .sort({ occurredAt: -1 })
      .skip(skip)
      .limit(limit)
  ]);
  const counts = await SocialResponseService.observationCountMaps(achievements.map((item) => item._id));
  paginated(res, 'Achievements', SocialResponseService.observations(achievements, counts), page, limit, total);
}));

childrenRouter.get('/children/:childId/reports/development', requireChildAccess(), asyncHandler(async (req, res) => {
  ok(res, 'Development report', await ReportService.developmentReport(req.params.childId));
}));

childrenRouter.get('/children/:childId/reports/development/pdf', requireChildAccess(), asyncHandler(async (req, res) => {
  const pdf = await ReportService.developmentReportPdf(req.params.childId);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', 'attachment; filename="development-report.pdf"');
  res.send(pdf);
}));

childrenRouter.post('/children/:childId/reports/:reportId/share', requireChildOwner(), asyncHandler(async (_req, res) => {
  ok(res, 'Report share link requested', { status: 'pending_email_delivery' });
}));

childrenRouter.get('/children/:childId/expert-guidance', requireChildAccess(), asyncHandler(async (req, res) => {
  const [report, todayInsight] = await Promise.all([
    ReportService.developmentReport(req.params.childId),
    DailyAiInsightService.getTodayInsight(req.params.childId)
  ]);
  const domainGuidance = domainGuidanceFromReport(report);
  const parentTips = [
    ...(todayInsight.parentTips ?? []),
    ...domainGuidance.flatMap((item) => item.guidance ?? [])
  ].filter((tip, index, items) => tip && items.indexOf(tip) === index).slice(0, 6);
  ok(res, 'Expert guidance', {
    parentTips,
    domainGuidance
  });
}));

childrenRouter.patch('/children/:childId/profile-photo', requireChildOwner(), upload.single('photo'), asyncHandler(async (req, res) => {
  if (!req.file) throw new Error('Photo is required');
  const media = await import('../../services/StorageService').then((m) => m.StorageService.uploadBuffer(`children/${req.params.childId}/profile`, req.file!));
  const child = await Child.findByIdAndUpdate(req.params.childId, { $set: { profilePhoto: media } }, { new: true });
  ok(res, 'Child profile photo updated', { profileImage: child?.profilePhoto?.url ?? null });
}));

childrenRouter.post(
  '/children/:childId/invitations',
  requireChildOwner(),
  validate(childInvitationSchema),
  asyncHandler(async (req, res) => {
    const data = req.body.daycareId
      ? await queueDaycareInvitation({
          childId: req.params.childId,
          daycareId: req.body.daycareId,
          message: req.body.message,
          invitedById: req.user!._id.toString(),
          invitedByName: req.user!.fullName
        })
      : await queueCareCircleInvitation({
          childId: req.params.childId,
          email: req.body.email as string,
          role: req.body.role as string,
          message: req.body.message,
          invitedById: req.user!._id.toString(),
          invitedByName: req.user!.fullName,
          invitedByEmail: req.user!.email
        });

    ok(res, data.type === 'daycare_child_assignment' ? 'Daycare invitation queued' : 'Care circle invitation queued', data, 201);
  })
);

childrenRouter.post(
  '/children/:childId/daycare-invitations',
  requireChildOwner(),
  validate(z.object({ body: z.object({ daycareId: z.string(), message: z.string().optional() }) })),
  asyncHandler(async (req, res) => {
    const data = await queueDaycareInvitation({
      childId: req.params.childId,
      daycareId: req.body.daycareId,
      message: req.body.message,
      invitedById: req.user!._id.toString(),
      invitedByName: req.user!.fullName
    });
    ok(res, 'Daycare invitation queued', data, 201);
  })
);

