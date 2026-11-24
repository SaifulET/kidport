import { Types } from 'mongoose';
import { DEVELOPMENT_STAGE_SCORE, type DevelopmentStage } from '../constants/stages';
import { Invitation } from '../modules/care-circle/invitation.model';
import { CareCircleMembership } from '../modules/care-circle/care-circle-membership.model';
import { Child } from '../modules/children/child.model';
import { DaycareChildAssignment } from '../modules/daycare/daycare-child-assignment.model';
import { DaycareMember } from '../modules/daycare/daycare-member.model';
import { User } from '../modules/users/user.model';
import { DevelopmentDomain } from '../modules/domains/development-domain.model';
import { DevelopmentIndicator } from '../modules/domains/development-indicator.model';
import { Observation } from '../modules/observations/observation.model';
import { Report } from '../modules/reports/report.model';
import { NotificationService } from './NotificationService';
import { StorageService, type StoredMedia } from './StorageService';
import { AIAnalysisService } from './AIAnalysisService';
import { DevelopmentScoringService } from './DevelopmentScoringService';
import { ReportService } from './ReportService';
import { AuthorizationService } from './AuthorizationService';
import { BillingService } from '../modules/billing/billing.service';
import { AppError } from '../utils/AppError';

export type CreateObservationInput = {
  childId: string;
  authorId: string;
  authorRelationship?: string;
  daycareId?: string;
  type: 'text' | 'voice' | 'photo' | 'video';
  text?: string;
  domainId?: string;
  indicatorId?: string;
  stage?: DevelopmentStage;
  mood?: string;
  occurredAt?: Date;
  files?: Express.Multer.File[];
  storedMedia?: StoredMedia[];
  status?: 'active' | 'draft';
};

export type UpdateDraftObservationInput = {
  observationId: string;
  userId: string;
  type?: 'text' | 'voice' | 'photo' | 'video';
  text?: string;
  domainId?: string;
  indicatorId?: string;
  stage?: DevelopmentStage;
  mood?: string;
  occurredAt?: Date;
  status?: 'active' | 'draft';
};

export type DeleteObservationInput = {
  observationId: string;
  userId: string;
};

type MediaProcessingJob = {
  observationId: string;
  childId: string;
  providedText?: string;
  media: StoredMedia[];
  domainName?: string;
  indicatorTitle?: string;
  stage?: DevelopmentStage;
  stageScore?: number;
};

const GENERIC_PROCESSING_TEXT = 'Observation received. AI processing is in progress.';

const GENERIC_PROCESSING_DISPLAY = {
  title: 'Observation Processing',
  description: 'We are preparing this observation for the development record.',
  progress: 0,
  icon: 'sparkles'
};

const GENERIC_FAILED_TEXT = 'AI processing failed. The original observation was saved and can be reviewed.';

const aiErrorMessage = (error: unknown) => {
  if (!(error instanceof Error)) return 'Unknown AI processing error';
  if (error.message.includes('OPENAI_API_KEY')) return error.message;
  if (error.name === 'AuthenticationError' || /api key|auth|unauthorized|invalid/i.test(error.message)) {
    return 'OpenAI API key is invalid or unauthorized for this backend.';
  }
  if (error.name === 'APIConnectionTimeoutError' || /timeout/i.test(error.message)) {
    return 'OpenAI request timed out before processing completed.';
  }
  if (error.name === 'RateLimitError' || /rate limit|quota|billing/i.test(error.message)) {
    return 'OpenAI quota, billing, or rate limit prevented processing.';
  }
  return error.message;
};

export class ObservationService {
  static isMilestoneStage(stage?: DevelopmentStage) {
    return stage === 'confident';
  }

  static async resolveDomainId(domain?: string) {
    if (!domain) return undefined;
    const query = Types.ObjectId.isValid(domain)
      ? { _id: domain, status: 'active' }
      : {
          status: 'active',
          $or: [
            { name: new RegExp(`^${domain.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') },
            { slug: domain.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') }
          ]
        };
    const doc = await DevelopmentDomain.findOne(query);
    if (!doc) throw new AppError('Development domain not found', 404);
    return doc._id.toString();
  }

  static async validateDomainIndicator(domainId?: string, indicatorId?: string) {
    if (!domainId && !indicatorId) return;
    const domain = domainId ? await DevelopmentDomain.findOne({ _id: domainId, status: 'active' }) : null;
    if (domainId && !domain) throw new AppError('Development domain not found', 404);
    if (indicatorId) {
      const indicator = await DevelopmentIndicator.findOne({ _id: indicatorId, status: 'active' });
      if (!indicator) throw new AppError('Development indicator not found', 404);
      if (domainId && indicator.domainId.toString() !== domainId) {
        throw new AppError('Indicator does not belong to the selected domain', 400);
      }
    }
  }

  private static mediaFallbackText(media: StoredMedia[]) {
    return `Media observation uploaded: ${media.map((file) => file.originalName ?? file.key.split('/').pop() ?? 'media').join(', ')}`;
  }

  private static queueMediaProcessing(job: MediaProcessingJob) {
    setImmediate(() => {
      void this.processMediaObservation(job).catch((error) => {
        console.error(`[ObservationService] Background AI processing failed for observation ${job.observationId}:`, error);
      });
    });
  }

  private static async refreshDevelopmentOutputs(childId: string) {
    await DevelopmentScoringService.refreshChildDevelopmentSnapshot(childId);
    await Report.deleteMany({ childId, type: 'development' });
    void ReportService.developmentReport(childId, {}, true).catch(() => {});
  }

  private static async processMediaObservation(job: MediaProcessingJob) {
    try {
      await Observation.updateOne(
        { _id: job.observationId },
        {
          $set: {
            'aiMetadata.observationProcessing.status': 'processing',
            'aiMetadata.observationProcessing.startedAt': new Date()
          }
        }
      );

      const mediaText = job.media.length ? await AIAnalysisService.generateObservationTextFromStoredMedia(job.media, { throwOnError: true }) : null;
      const text =
        (await AIAnalysisService.generateObservationText({
          providedText: job.providedText,
          mediaText: mediaText ?? (job.media.length ? this.mediaFallbackText(job.media) : undefined),
          domain: job.domainName,
          indicatorTitle: job.indicatorTitle,
          stage: job.stage,
          stageScore: job.stageScore
        }, { throwOnError: true })) ??
        job.providedText?.trim() ??
        (job.media.length ? this.mediaFallbackText(job.media) : GENERIC_PROCESSING_TEXT);
      const display = await AIAnalysisService.generateObservationDisplay({
        text,
        domain: job.domainName,
        indicatorTitle: job.indicatorTitle,
        stage: job.stage,
        stageScore: job.stageScore
      }, { throwOnError: true });

      await Observation.updateOne(
        { _id: job.observationId },
        {
          $set: {
            text,
            title: display.title,
            description: display.description,
            progress: display.progress,
            icon: display.icon,
            'aiMetadata.observationProcessing.status': 'completed',
            'aiMetadata.observationProcessing.completedAt': new Date(),
            'aiMetadata.observationProcessing.mediaTextGenerated': Boolean(mediaText),
            'aiMetadata.observationProcessing.mediaCount': job.media.length
          }
        }
      );

      void this.refreshDevelopmentOutputs(job.childId).catch(() => {});
    } catch (error) {
      const message = aiErrorMessage(error);
      await Observation.updateOne(
        { _id: job.observationId },
        {
          $set: {
            text: GENERIC_FAILED_TEXT,
            title: 'AI Processing Failed',
            description: message,
            progress: 0,
            icon: 'alert-circle',
            'aiMetadata.observationProcessing.status': 'failed',
            'aiMetadata.observationProcessing.failedAt': new Date(),
            'aiMetadata.observationProcessing.error': message
          }
        }
      );
      throw error;
    }
  }

  static async assertCanWriteObservation(userId: string, childId: string, options: { requirePlan?: boolean } = {}) {
    const access = await AuthorizationService.getChildAccess(userId, childId);
    if (!access) throw new AppError('You do not have access to this child', 403);
    if (options.requirePlan !== false) {
      await BillingService.assertObservationAccess(userId);
    }
    return access;
  }

  static async create(input: CreateObservationInput) {
    await this.assertCanWriteObservation(input.authorId, input.childId);
    const status = input.status ?? 'active';
    const isDraft = status === 'draft';
    const domainId = await this.resolveDomainId(input.domainId);
    await this.validateDomainIndicator(domainId, input.indicatorId);
    const [child, domain, indicator, author] = await Promise.all([
      Child.findById(input.childId),
      domainId ? DevelopmentDomain.findById(domainId).select('name') : null,
      input.indicatorId ? DevelopmentIndicator.findById(input.indicatorId).select('title description') : null,
      User.findById(input.authorId).select('fullName userType')
    ]);
    if (!child) throw new AppError('Child not found', 404);
    const assignment = await DaycareChildAssignment.findOne({
      childId: input.childId,
      ...(input.daycareId ? { daycareId: input.daycareId } : {}),
      status: 'active'
    }).select('daycareId classroomId');
    const daycareId = input.daycareId ?? child.daycare?.toString() ?? assignment?.daycareId?.toString();
    const classroomId =
      child.classroom?.toString() ??
      (daycareId && assignment?.daycareId?.toString() === daycareId ? assignment.classroomId?.toString() : undefined);

    let media: StoredMedia[] = [];
    if (input.files?.length) {
      const folder =
        input.type === 'voice'
          ? 'audio'
          : input.type === 'video'
            ? 'videos'
            : input.type === 'photo'
              ? 'images'
              : 'files';
      media = await Promise.all(input.files.map((file) => StorageService.uploadBuffer(`children/${input.childId}/observations/${folder}`, file)));
    }
    if (input.storedMedia?.length) {
      media = media.concat(input.storedMedia.map((item) => ({ ...item, url: item.url ?? StorageService.publicUrl(item.key) })));
    }

    const providedText = input.text?.trim();
    const stageScore = input.stage ? DEVELOPMENT_STAGE_SCORE[input.stage] : undefined;
    const shouldProcessInBackground = !isDraft && (media.length > 0 || Boolean(providedText));
    const fallbackMediaText = media.length ? this.mediaFallbackText(media) : undefined;
    const generatedText =
      isDraft
        ? providedText || fallbackMediaText
        : shouldProcessInBackground
          ? media.length > 0
            ? GENERIC_PROCESSING_TEXT
            : providedText
          : undefined;
    const text = generatedText ?? undefined;

    const display = isDraft
      ? null
      : media.length > 0
        ? GENERIC_PROCESSING_DISPLAY
        : AIAnalysisService.fallbackObservationDisplay({
            text,
            domain: domain?.name,
            indicatorTitle: indicator?.title,
            stage: input.stage,
            stageScore
          });

    const isMilestone = !isDraft && this.isMilestoneStage(input.stage);
    const observation = await Observation.create({
      childId: input.childId,
      authorId: input.authorId,
      authorRelationship: input.authorRelationship ?? 'caregiver',
      daycareId,
      classroomId,
      type: input.type,
      text,
      title: display?.title,
      description: display?.description,
      progress: display?.progress,
      media,
      icon: display?.icon,
      domainId,
      indicatorId: input.indicatorId,
      stage: input.stage,
      stageScore,
      mood: input.mood,
      occurredAt: input.occurredAt ?? new Date(),
      isMilestone,
      status,
      aiMetadata: shouldProcessInBackground
        ? {
            originalInput: {
              text: providedText,
              media,
              savedAt: new Date()
            },
            observationProcessing: {
              status: 'queued',
              queuedAt: new Date(),
              mediaCount: media.length
            }
          }
        : undefined
    });

    if (!isDraft) {
      await NotificationService.createObservationNotifications({
        childId: input.childId,
        observationId: observation._id.toString(),
        daycareId,
        actorId: input.authorId,
        actorName: author?.fullName,
        childName: child.fullName,
        domainName: domain?.name,
        observationType: input.type
      });
    }

    if (isMilestone) {
      await NotificationService.createMilestoneNotifications({
        childId: input.childId,
        observationId: observation._id.toString(),
        daycareId,
        actorId: input.authorId,
        childName: child.fullName,
        domainName: domain?.name
      });
      await NotificationService.createForAdmins('milestone_achieved', 'New milestone achieved', `${child.fullName} reached a confident milestone.`, {
        childId: input.childId,
        observationId: observation._id.toString(),
        link: '/observations'
      });
    }

    if (shouldProcessInBackground) {
      this.queueMediaProcessing({
        observationId: observation._id.toString(),
        childId: input.childId,
        providedText,
        media,
        domainName: domain?.name,
        indicatorTitle: indicator?.title,
        stage: input.stage,
        stageScore
      });
    }

    return observation;
  }

  static async updateDraft(input: UpdateDraftObservationInput) {
    const observation = await Observation.findById(input.observationId);
    if (!observation) throw new AppError('Observation not found', 404);
    if (observation.status === 'deleted') throw new AppError('Observation not found', 404);
    if (observation.authorId.toString() !== input.userId) throw new AppError('Only the observation author can edit this observation', 403);

    const currentStatus = observation.status === 'draft' ? 'draft' : 'active';
    const status = input.status ?? currentStatus;
    await this.assertCanWriteObservation(input.userId, observation.childId.toString(), {
      requirePlan: currentStatus === 'draft' && status === 'active'
    });
    if (currentStatus === 'active' && status === 'draft') throw new AppError('Active observations cannot be changed back to draft', 400);
    const domainId = input.domainId !== undefined ? await this.resolveDomainId(input.domainId) : observation.domainId?.toString();
    const indicatorId = input.indicatorId !== undefined ? input.indicatorId : observation.indicatorId?.toString();
    await this.validateDomainIndicator(domainId, indicatorId);

    const [child, domain, indicator, author] = await Promise.all([
      Child.findById(observation.childId),
      domainId ? DevelopmentDomain.findById(domainId).select('name') : null,
      indicatorId ? DevelopmentIndicator.findById(indicatorId).select('title description') : null,
      User.findById(input.userId).select('fullName userType')
    ]);
    if (!child) throw new AppError('Child not found', 404);

    const text = input.text !== undefined ? input.text?.trim() : observation.text ?? undefined;
    const stage = input.stage !== undefined ? input.stage : observation.stage ?? undefined;
    const stageScore = stage ? DEVELOPMENT_STAGE_SCORE[stage] : undefined;
    const media = observation.media ?? [];

    if (status === 'active') {
      if (!text && media.length === 0) throw new AppError('Observation text or media is required', 400);
      if (!stage) throw new AppError('Keyword is required', 400);
      if (!domainId) throw new AppError('Domain is required', 400);
    }

    const shouldProcessInBackground = status === 'active' && (media.length > 0 || Boolean(text));
    const generatedObservationText =
      currentStatus === 'draft' && status === 'active'
        ? shouldProcessInBackground
          ? media.length > 0
            ? GENERIC_PROCESSING_TEXT
            : text
          : undefined
        : text;
    const observationText = generatedObservationText ?? text ?? undefined;

    const display =
      currentStatus === 'draft' && status === 'active'
        ? media.length > 0
          ? GENERIC_PROCESSING_DISPLAY
          : AIAnalysisService.fallbackObservationDisplay({
              text: observationText,
              domain: domain?.name,
              indicatorTitle: indicator?.title,
              stage,
              stageScore
            })
        : undefined;
    const isMilestone = status === 'active' && this.isMilestoneStage(stage);

    observation.set({
      ...(input.type ? { type: input.type } : {}),
      ...(input.text !== undefined || (currentStatus === 'draft' && status === 'active') ? { text: observationText } : {}),
      ...(input.domainId !== undefined ? { domainId } : {}),
      ...(input.indicatorId !== undefined ? { indicatorId } : {}),
      ...(input.stage !== undefined || status === 'active' ? { stage, stageScore } : {}),
      ...(input.mood !== undefined ? { mood: input.mood } : {}),
      ...(input.occurredAt !== undefined ? { occurredAt: input.occurredAt } : {}),
      ...(display ? { title: display.title, description: display.description, progress: display.progress, icon: display.icon } : {}),
      status,
      isMilestone,
      ...(currentStatus === 'draft' && shouldProcessInBackground
        ? {
            aiMetadata: {
              originalInput: {
                text,
                media,
                savedAt: new Date()
              },
              observationProcessing: {
                status: 'queued',
                queuedAt: new Date(),
                mediaCount: media.length
              }
            }
          }
        : {})
    });
    await observation.save();

    if (currentStatus === 'draft' && status === 'active') {
      await NotificationService.createObservationNotifications({
        childId: observation.childId.toString(),
        observationId: observation._id.toString(),
        daycareId: observation.daycareId?.toString(),
        actorId: input.userId,
        actorName: author?.fullName,
        childName: child.fullName,
        domainName: domain?.name,
        observationType: input.type ?? observation.type
      });

      if (isMilestone) {
        await NotificationService.createMilestoneNotifications({
          childId: observation.childId.toString(),
          observationId: observation._id.toString(),
          daycareId: observation.daycareId?.toString(),
          actorId: input.userId,
          childName: child.fullName,
          domainName: domain?.name
        });
        await NotificationService.createForAdmins('milestone_achieved', 'New milestone achieved', `${child.fullName} reached a confident milestone.`, {
          childId: observation.childId.toString(),
          observationId: observation._id.toString(),
          link: '/observations'
        });
      }

      if (shouldProcessInBackground) {
        this.queueMediaProcessing({
          observationId: observation._id.toString(),
          childId: observation.childId.toString(),
          providedText: text,
          media: media as StoredMedia[],
          domainName: domain?.name,
          indicatorTitle: indicator?.title,
          stage,
          stageScore
        });
      }

    }

    if (status === 'active') {
      void this.refreshDevelopmentOutputs(observation.childId.toString()).catch(() => {});
    }

    return observation;
  }

  static async delete(input: DeleteObservationInput) {
    const observation = await Observation.findById(input.observationId);
    if (!observation || observation.status === 'deleted') throw new AppError('Observation not found', 404);
    if (observation.authorId.toString() !== input.userId) throw new AppError('Only the observation author can delete this observation', 403);

    observation.status = 'deleted';
    await observation.save();
    void this.refreshDevelopmentOutputs(observation.childId.toString()).catch(() => {});

    return observation;
  }
}

export class InvitationWorkflowService {
  static async acceptPendingCareCircleInvitationsForUser(userId: string) {
    const user = await User.findOne({ _id: userId, status: 'active' });
    if (!user || user.userType !== 'caregiver') return [];

    const invitations = await Invitation.find({
      type: 'care_circle',
      email: user.email,
      status: 'pending',
      expiresAt: { $gt: new Date() }
    });

    const accepted = [];
    for (const invitation of invitations) {
      await CareCircleMembership.updateOne(
        { childId: invitation.childId, userId },
        {
          $set: {
            childId: invitation.childId,
            userId,
            role: invitation.role ?? user.caregiverRole ?? 'parent',
            relationship: invitation.relationship ?? invitation.role ?? 'caregiver',
            invitedBy: invitation.invitedBy,
            acceptedAt: new Date(),
            status: 'active'
          }
        },
        { upsert: true }
      );
      invitation.status = 'accepted';
      invitation.acceptedBy = new Types.ObjectId(userId);
      invitation.acceptedAt = new Date();
      await invitation.save();
      accepted.push(invitation);
    }

    return accepted;
  }

  static async acceptCareCircleInvitation(tokenHash: string, userId: string) {
    const invitation = await Invitation.findOne({ tokenHash, type: 'care_circle', status: 'pending' });
    if (!invitation || invitation.expiresAt < new Date()) throw new AppError('Invitation is invalid or expired', 400);
    const user = await User.findOne({ _id: userId, status: 'active' });
    if (!user) throw new AppError('Authentication required', 401);
    if (user.email !== invitation.email) throw new AppError('This invitation belongs to another email', 403);
    await CareCircleMembership.updateOne(
      { childId: invitation.childId, userId },
      {
        $set: {
          childId: invitation.childId,
          userId,
          role: invitation.role ?? 'other',
          relationship: invitation.relationship ?? 'caregiver',
          invitedBy: invitation.invitedBy,
          acceptedAt: new Date(),
          status: 'active'
        }
      },
      { upsert: true }
    );
    invitation.status = 'accepted';
    invitation.acceptedBy = new Types.ObjectId(userId);
    invitation.acceptedAt = new Date();
    await invitation.save();
    return invitation;
  }

  static async acceptDaycareAssignment(tokenHash: string, userId: string) {
    const invitation = await Invitation.findOne({ tokenHash, type: 'daycare_child_assignment', status: 'pending' });
    if (!invitation || invitation.expiresAt < new Date() || !invitation.childId || !invitation.daycareId) {
      throw new AppError('Daycare invitation is invalid or expired', 400);
    }
    const member = await DaycareMember.findOne({ daycareId: invitation.daycareId, userId, status: 'active' });
    if (!member) throw new AppError('Only an authorized daycare member can accept this assignment', 403);
    const assignment = await DaycareChildAssignment.findOneAndUpdate(
      { childId: invitation.childId, daycareId: invitation.daycareId },
      { $set: { status: 'active', acceptedBy: userId, acceptedAt: new Date() } },
      { new: true, upsert: true }
    );
    await Child.updateOne({ _id: invitation.childId }, { $set: { daycare: invitation.daycareId } });
    invitation.status = 'accepted';
    invitation.acceptedBy = new Types.ObjectId(userId);
    invitation.acceptedAt = new Date();
    await invitation.save();
    return assignment;
  }
}
