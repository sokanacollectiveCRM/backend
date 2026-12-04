import { Response } from 'express';
import { File as MulterFile } from 'multer';

import { logger } from '../../../common/utils/logger';
import { sanitizeDoulaRaceEthnicity } from '../../../constants/doulaDemographics';
import {
  MAX_DOCUMENT_SIZE_BYTES,
  UPLOADABLE_DOULA_DOCUMENT_TYPES,
  allowsMultipleDoulaDocuments,
  doulaDocumentUploadRejection,
  isRetiredDoulaDocumentType,
} from '../../../constants/doulaDocuments';
import { getPool } from '../../../db/cloudSqlPool';
import { NotFoundError, ValidationError } from '../../../domains/errors';
import {
  MAX_DOULA_DOCUMENT_FILE_NAME_LENGTH,
  renameDoulaDocumentSchema,
} from '../../../dto/request/RenameDoulaDocumentRequestDTO';
import { ActivityDTO } from '../../../dto/response/ActivityDTO';
import { ActivityMapper } from '../../../mappers/ActivityMapper';
import { DoulaDocumentRepository } from '../../../repositories/doulaDocumentRepository';
import { ActivityRepository } from '../../../repositories/interface/activityRepository';
import { validateDocumentFile } from '../../../security/documentUpload';
import { CloudSqlTeamService } from '../../../services/cloudSqlTeamService';
import type { TeamMemberDto } from '../../../services/cloudSqlTeamService';
import { DoulaAvailabilityService } from '../../../services/doulaAvailabilityService';
import { DoulaDocumentCompletenessService } from '../../../services/doulaDocumentCompletenessService';
import { DoulaDocumentIdResolver } from '../../../services/doulaDocumentIdResolver';
import { DoulaDocumentUploadService } from '../../../services/doulaDocumentUploadService';
import { CloudSqlIdentityUserService } from '../../../services/identityPlatform/cloudSqlIdentityUserService';
import { AuthRequest } from '../../../types';
import { ClientUseCase } from '../../../usecase/clientUseCase';
import { UserUseCase } from '../../../usecase/userUseCase';
import {
  buildHourSummary,
  parseHourFilter,
  parseHourType,
} from '../../../utils/hourTypes';
import {
  getCredentialingSettings,
  getDoulaCredentialing,
  refreshCredentialing,
} from '../../medicaid-credentialing/store';
import {
  canManageHrDocuments,
  findTenantDoula,
  isSensitiveDocument,
  readBackgroundCheck,
} from '../application/backgroundCheck';
import {
  sendDocumentReplacementEmails,
  sendDocumentReviewEmail,
} from '../application/documentReviewEmail';
import { submitDoulaProfile } from '../application/submitDoulaProfile';
import {
  GUSTO_DOULA_DOCUMENT_TYPES,
  PROFILE_REQUIREMENTS,
  isGustoDoulaDocumentType,
} from '../domain/documentPolicy';
import {
  type Certification,
  normalizePhone,
  normalizeUnitNumber,
  serializeCertifications,
  validateCertifications,
} from '../domain/profile';
import { doulaProfileFieldsSchema, isDateOnly } from '../domain/profileFields';

export class DoulaController {
  private documentRepository: DoulaDocumentRepository;
  private activityRepository: ActivityRepository;
  private uploadService: DoulaDocumentUploadService;
  private completenessService: DoulaDocumentCompletenessService;
  private userUseCase: UserUseCase;
  private clientUseCase: ClientUseCase;
  private cloudSqlTeamService: CloudSqlTeamService;
  private documentIdResolver: DoulaDocumentIdResolver;
  private doulaAvailabilityService: DoulaAvailabilityService;

  constructor(
    documentRepository: DoulaDocumentRepository,
    _assignmentRepository: unknown,
    _userRepository: unknown,
    activityRepository: ActivityRepository,
    uploadService: DoulaDocumentUploadService,
    userUseCase: UserUseCase,
    clientUseCase: ClientUseCase
  ) {
    this.documentRepository = documentRepository;
    this.activityRepository = activityRepository;
    this.uploadService = uploadService;
    this.completenessService = new DoulaDocumentCompletenessService(
      documentRepository
    );
    this.userUseCase = userUseCase;
    this.clientUseCase = clientUseCase;
    this.cloudSqlTeamService = new CloudSqlTeamService();
    this.documentIdResolver = new DoulaDocumentIdResolver(
      this.cloudSqlTeamService
    );
    this.doulaAvailabilityService = new DoulaAvailabilityService();
  }

  private async resolveDocumentDoulaId(
    req: AuthRequest
  ): Promise<string | null> {
    const userId = req.user?.id;
    if (!userId) return null;
    if (req.tenant?.id) {
      const { rows } = await getPool().query(
        `SELECT d.id FROM public.doulas d WHERE d.tenant_id=$1::uuid
        AND (d.id::text=$2 OR d.identity_platform_uid=$2 OR lower(d.email)=lower($3))
        AND NOT EXISTS(SELECT 1 FROM public.memberships m WHERE m.tenant_id=d.tenant_id AND m.principal_id=d.id AND m.status='inactive')
        ORDER BY CASE WHEN d.id::text=$2 THEN 0 ELSE 1 END LIMIT 1`,
        [req.tenant.id, String(userId), req.user?.email ?? null]
      );
      return rows[0]?.id ?? null;
    }
    return this.documentIdResolver.resolveStorageDoulaId(
      String(userId),
      req.user?.email
    );
  }

  private getFileExtension(fileName: string): string {
    const index = fileName.lastIndexOf('.');
    if (index <= 0 || index === fileName.length - 1) {
      return '';
    }
    return fileName.slice(index).toLowerCase();
  }

  private isMissingRelationError(error: any, relationName: string): boolean {
    const message = String(error?.message || '').toLowerCase();
    return (
      message.includes(
        `relation "${relationName.toLowerCase()}" does not exist`
      ) || message.includes(`public.${relationName.toLowerCase()}`)
    );
  }

  private async enrichCreatorNames(
    dtos: ActivityDTO[]
  ): Promise<ActivityDTO[]> {
    const unresolvedIds = Array.from(
      new Set(
        dtos
          .filter(
            (d) =>
              d.created_by &&
              (!d.created_by_name || d.created_by_name === 'Staff member')
          )
          .map((d) => d.created_by as string)
      )
    );
    if (!unresolvedIds.length) return dtos;

    const identityUsers = new CloudSqlIdentityUserService();
    const resolved = new Map<string, { name: string; role?: string }>();

    await Promise.all(
      unresolvedIds.map(async (id) => {
        try {
          const staff = await identityUsers.findStaffByIdentifier(id);
          if (!staff) return;
          resolved.set(id, { name: staff.name, role: staff.role });
        } catch {
          // leave as Staff member on lookup failures
        }
      })
    );

    return dtos.map((d) => {
      if (!d.created_by) return d;
      const hit = resolved.get(d.created_by);
      if (!hit) return d;
      return {
        ...d,
        created_by_name: hit.name || d.created_by_name || 'Staff member',
        created_by_role: d.created_by_role || hit.role,
      };
    });
  }

  /**
   * Upload a document (background check, license, etc.)
   * POST /api/doulas/documents
   */
  async uploadDocument(
    req: AuthRequest,
    res: Response,
    adminTargetId?: string
  ): Promise<void> {
    try {
      if (adminTargetId) {
        if (req.user?.role !== 'admin') {
          res.status(403).json({ error: 'Forbidden' });
          return;
        }
        if (!req.tenant?.id) {
          res.status(403).json({ error: 'An organization is required.' });
          return;
        }
        const { rows } = await getPool().query(
          'SELECT id FROM public.doulas WHERE id::text = $1 AND tenant_id = $2::uuid',
          [adminTargetId, req.tenant.id]
        );
        if (!rows[0]) {
          res.status(404).json({ error: 'Doula not found' });
          return;
        }
      }
      const doulaId = adminTargetId || (await this.resolveDocumentDoulaId(req));

      if (!doulaId) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }

      const file = req.file as MulterFile;
      if (!file) {
        res.status(400).json({ error: 'No file uploaded' });
        return;
      }

      const { document_type, expires_at, notes } = req.body;
      if (!document_type) {
        res.status(400).json({ error: 'document_type is required' });
        return;
      }

      if (
        adminTargetId &&
        isSensitiveDocument(String(document_type)) &&
        !(await canManageHrDocuments(req))
      ) {
        res.status(403).json({ error: 'HR/payroll access required.' });
        return;
      }
      const typeRejection = doulaDocumentUploadRejection(String(document_type));
      if (typeRejection) {
        res.status(400).json({ error: typeRejection });
        return;
      }

      if (
        (expires_at &&
          (typeof expires_at !== 'string' || !isDateOnly(expires_at))) ||
        (['liability_insurance_certificate', 'siu_med_certificate'].includes(
          document_type
        ) &&
          !expires_at)
      ) {
        res.status(400).json({ error: 'Enter a valid expiration date.' });
        return;
      }

      // Validate file size (backend enforcement - never trust client)
      if (file.size > MAX_DOCUMENT_SIZE_BYTES) {
        res.status(400).json({
          error: `File size exceeds ${MAX_DOCUMENT_SIZE_BYTES / (1024 * 1024)}MB limit`,
        });
        return;
      }
      const validationError = validateDocumentFile(file);
      if (validationError) {
        res.status(400).json({ error: validationError });
        return;
      }

      // Keep the old document until its replacement is durably stored.
      const existingDoc = !allowsMultipleDoulaDocuments(String(document_type))
        ? await this.documentRepository.getCurrentDocumentByType(
            doulaId,
            document_type
          )
        : null;

      const uploadedDoc = await this.uploadService.uploadDocument(
        file,
        doulaId,
        document_type
      );

      // Save document record with the service-role client. Session auth is Firebase.
      const metadata = {
        doulaId,
        documentType: document_type,
        fileName: uploadedDoc.fileName,
        filePath: uploadedDoc.filePath,
        fileSize: uploadedDoc.fileSize,
        mimeType: uploadedDoc.mimeType,
        expiresAt: expires_at ? new Date(expires_at) : undefined,
        notes: notes || undefined,
      };
      let document;
      let replaced = false;
      try {
        const versioned = [
          'background_check',
          'siu_med_certificate',
          'impact_approval_letter',
          'liability_insurance_certificate',
        ].includes(document_type);
        document = versioned
          ? await this.documentRepository.replaceCurrentDocument(metadata)
          : await this.documentRepository.createDocument(metadata);
        replaced = versioned && Boolean(existingDoc);
        if (!versioned && existingDoc) {
          replaced = await this.documentRepository.deleteDocument(
            existingDoc.id
          );
          await this.uploadService
            .deleteDocument(existingDoc.filePath)
            .catch(() => undefined);
        }
      } catch (error) {
        await this.uploadService
          .deleteDocument(uploadedDoc.filePath)
          .catch(() => undefined);
        throw error;
      }
      if (replaced && existingDoc?.status === 'rejected' && !adminTargetId) {
        await sendDocumentReplacementEmails({
          doulaId,
          email: req.user?.email,
          fullName:
            `${req.user?.firstname ?? ''} ${req.user?.lastname ?? ''}`.trim(),
          tenantId: req.tenant?.id,
        });
      }
      if (
        [
          'siu_med_certificate',
          'impact_approval_letter',
          'liability_insurance_certificate',
        ].includes(document_type)
      ) {
        await refreshCredentialing(req.tenant?.id, doulaId, true);
      }

      // Generate signed URL for the response (valid for 1 hour)
      const signedUrl = await this.documentRepository.getSignedUrl(
        document.filePath,
        3600
      );

      res.status(201).json({
        success: true,
        document: {
          id: document.id,
          documentType: document.documentType,
          fileName: document.fileName,
          fileUrl: signedUrl, // Return signed URL for frontend
          fileSize: document.fileSize,
          uploadedAt: document.uploadedAt,
          expiresAt: document.expiresAt,
          status: document.status,
        },
      });
    } catch (error: any) {
      console.error('Error uploading document:', error);
      res.status(500).json({
        error: error.message || 'Failed to upload document',
      });
    }
  }

  /**
   * Get all documents and completeness for the authenticated doula
   * GET /api/doulas/documents
   */
  async getMyDocuments(req: AuthRequest, res: Response): Promise<void> {
    try {
      const doulaId = await this.resolveDocumentDoulaId(req);
      if (!doulaId) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }

      const documents = (
        await this.documentRepository.getDocumentsByDoulaId(doulaId)
      ).filter((doc) => !isRetiredDoulaDocumentType(doc.documentType));
      const completeness =
        await this.completenessService.getCompleteness(doulaId);

      // Generate signed URLs for each document (valid for 1 hour)
      const documentsWithUrls = await Promise.all(
        documents.map(async (doc) => {
          try {
            const signedUrl = await this.documentRepository.getSignedUrl(
              doc.filePath,
              3600
            );
            return {
              id: doc.id,
              documentType: doc.documentType,
              document_type: doc.documentType,
              fileName: doc.fileName,
              file_name: doc.fileName,
              fileUrl: signedUrl,
              fileSize: doc.fileSize,
              file_size: doc.fileSize,
              mimeType: doc.mimeType,
              mime_type: doc.mimeType,
              uploadedAt: doc.uploadedAt?.toISOString?.() ?? doc.uploadedAt,
              uploaded_at: doc.uploadedAt?.toISOString?.() ?? doc.uploadedAt,
              expiresAt: doc.expiresAt,
              status: doc.status,
              notes: doc.notes,
              rejectionReason: doc.rejectionReason,
              rejection_reason: doc.rejectionReason,
            };
          } catch (error: any) {
            console.error(
              `Error generating signed URL for document ${doc.id}:`,
              error
            );
            return {
              id: doc.id,
              documentType: doc.documentType,
              document_type: doc.documentType,
              fileName: doc.fileName,
              file_name: doc.fileName,
              fileUrl: null,
              fileSize: doc.fileSize,
              file_size: doc.fileSize,
              mimeType: doc.mimeType,
              uploadedAt: doc.uploadedAt?.toISOString?.(),
              status: doc.status,
              notes: doc.notes,
              rejectionReason: doc.rejectionReason,
            };
          }
        })
      );

      res.json({
        success: true,
        documents: documentsWithUrls,
        policy: PROFILE_REQUIREMENTS,
        backgroundCheck: await readBackgroundCheck(doulaId, req.tenant!.id),
        completeness: {
          total_required: completeness.totalRequired,
          total_complete: completeness.totalComplete,
          missing_types: completeness.missingTypes,
          has_all_required_documents: completeness.hasAllRequiredDocuments,
          can_be_active: completeness.canBeActive,
          items: completeness.items.map((i) => ({
            document_type: i.documentType,
            status: i.status,
            document_id: i.documentId,
            file_name: i.fileName,
            uploaded_at: i.uploadedAt,
            rejection_reason: i.rejectionReason,
          })),
        },
      });
    } catch (error: any) {
      console.error('Error fetching documents:', error);
      const message = String(error?.message || '');
      const lowered = message.toLowerCase();
      const isMissingDocumentsTable =
        message.includes("Could not find the table 'public.doula_documents'") ||
        (lowered.includes('public.doula_documents') &&
          lowered.includes('schema')) ||
        (lowered.includes('doula_documents') &&
          (lowered.includes('does not exist') ||
            lowered.includes('schema cache') ||
            lowered.includes('could not find the table')));
      if (isMissingDocumentsTable) {
        res.json({
          success: true,
          documents: [],
          degraded: true,
          source: 'cloud_sql',
          reason: 'doula_documents_table_missing',
        });
        return;
      }
      res.status(500).json({
        error: error.message || 'Failed to fetch documents',
      });
    }
  }

  /**
   * Get documents and completeness for a doula (admin only)
   * GET /api/admin/doulas/:doulaId/documents
   */
  async setBackgroundCheck(req: AuthRequest, res: Response): Promise<void> {
    try {
      if (!(await canManageHrDocuments(req))) {
        res.status(403).json({ error: 'HR/payroll access required.' });
        return;
      }
      const { doulaId } = req.params;
      if (!(await findTenantDoula(req, doulaId))) {
        res.status(404).json({ error: 'Doula not found' });
        return;
      }
      const status = req.body?.status;
      if (!['not_cleared', 'cleared'].includes(status)) {
        res
          .status(400)
          .json({ error: 'Status must be not_cleared or cleared.' });
        return;
      }
      const result = await getPool().query(
        `WITH updated AS (
          UPDATE public.doulas SET background_check_status=$3, background_check_set_at=now(),
          background_check_set_by=$4, updated_at=now()
          WHERE id::text=$1 AND tenant_id=$2::uuid
          RETURNING id, background_check_status AS status, background_check_set_at AS "setAt", background_check_set_by AS "setBy"
        ), event AS (
          INSERT INTO public.doula_background_check_events(tenant_id,doula_id,status,actor_id)
          SELECT $2::uuid,id,$3,$4 FROM updated
        ) SELECT status,"setAt","setBy" FROM updated`,
        [doulaId, req.tenant!.id, status, req.user!.id]
      );
      res.json({ success: true, backgroundCheck: result.rows[0] });
    } catch {
      res.status(500).json({ error: 'Could not update background check.' });
    }
  }

  async getDoulaDocumentsAdmin(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { doulaId } = req.params;
      if (!(await findTenantDoula(req, doulaId))) {
        res.status(404).json({ error: 'Doula not found' });
        return;
      }
      const hrAccess = await canManageHrDocuments(req);

      if (!doulaId) {
        res.status(400).json({ error: 'Missing doula ID' });
        return;
      }

      let documents =
        await this.documentRepository.getDocumentsByDoulaId(doulaId);
      let effectiveDocDoulaId = doulaId;

      if (documents.length === 0) {
        const resolvedId =
          await this.documentIdResolver.getEffectiveDocumentDoulaId(doulaId);
        if (resolvedId !== doulaId) {
          documents =
            await this.documentRepository.getDocumentsByDoulaId(resolvedId);
          effectiveDocDoulaId = resolvedId;
        }
      }

      const completeness =
        await this.completenessService.getCompleteness(effectiveDocDoulaId);

      documents = documents.filter(
        (doc) => hrAccess || !isSensitiveDocument(doc.documentType)
      );
      completeness.items = completeness.items.filter(
        (item) => hrAccess || !isSensitiveDocument(item.documentType)
      );
      completeness.missingTypes = completeness.missingTypes.filter(
        (type) => hrAccess || !isSensitiveDocument(type)
      );
      const documentsWithUrls = await Promise.all(
        documents.map(async (doc) => {
          try {
            const signedUrl = await this.documentRepository.getSignedUrl(
              doc.filePath,
              3600
            );
            return {
              id: doc.id,
              documentType: doc.documentType,
              document_type: doc.documentType,
              fileName: doc.fileName,
              file_name: doc.fileName,
              fileUrl: signedUrl,
              fileSize: doc.fileSize,
              file_size: doc.fileSize,
              mimeType: doc.mimeType,
              mime_type: doc.mimeType,
              uploadedAt: doc.uploadedAt?.toISOString?.() ?? doc.uploadedAt,
              uploaded_at: doc.uploadedAt?.toISOString?.() ?? doc.uploadedAt,
              status: doc.status,
              notes: doc.notes,
              rejectionReason: doc.rejectionReason,
              rejection_reason: doc.rejectionReason,
              reviewedAt: doc.reviewedAt?.toISOString?.() ?? doc.reviewedAt,
              reviewed_at: doc.reviewedAt?.toISOString?.() ?? doc.reviewedAt,
              reviewedBy: doc.reviewedBy,
              reviewed_by: doc.reviewedBy,
            };
          } catch {
            return {
              id: doc.id,
              documentType: doc.documentType,
              document_type: doc.documentType,
              fileName: doc.fileName,
              file_name: doc.fileName,
              fileUrl: null,
              fileSize: doc.fileSize,
              file_size: doc.fileSize,
              mimeType: doc.mimeType,
              mime_type: doc.mimeType,
              uploadedAt: doc.uploadedAt?.toISOString?.() ?? doc.uploadedAt,
              uploaded_at: doc.uploadedAt?.toISOString?.() ?? doc.uploadedAt,
              status: doc.status,
              notes: doc.notes,
              rejectionReason: doc.rejectionReason,
              rejection_reason: doc.rejectionReason,
              reviewedAt: doc.reviewedAt?.toISOString?.() ?? doc.reviewedAt,
              reviewed_at: doc.reviewedAt?.toISOString?.() ?? doc.reviewedAt,
              reviewedBy: doc.reviewedBy,
              reviewed_by: doc.reviewedBy,
            };
          }
        })
      );

      res.json({
        success: true,
        policy: PROFILE_REQUIREMENTS,
        visibleDocumentTypes: [
          ...UPLOADABLE_DOULA_DOCUMENT_TYPES,
          ...GUSTO_DOULA_DOCUMENT_TYPES,
        ].filter((type) => hrAccess || !isSensitiveDocument(type)),
        ...(hrAccess
          ? {
              backgroundCheck: await readBackgroundCheck(
                doulaId,
                req.tenant!.id
              ),
              canManageBackgroundCheck: true,
            }
          : {}),
        documents: documentsWithUrls,
        completeness: {
          total_required: completeness.totalRequired,
          total_complete: completeness.totalComplete,
          missing_types: completeness.missingTypes,
          has_all_required_documents: completeness.hasAllRequiredDocuments,
          can_be_active: completeness.canBeActive,
          items: completeness.items,
        },
      });
    } catch (error: any) {
      console.error('Error fetching doula documents (admin):', error);
      res
        .status(500)
        .json({ error: error.message || 'Failed to fetch documents' });
    }
  }

  /**
   * Review (approve/reject) a document (admin only)
   * PATCH /api/admin/doulas/:doulaId/documents/:documentId/review
   */
  async reviewDocument(req: AuthRequest, res: Response): Promise<void> {
    try {
      const adminId = req.user?.id;
      const { doulaId, documentId } = req.params;
      if (!(await findTenantDoula(req, doulaId))) {
        res.status(404).json({ error: 'Doula not found' });
        return;
      }
      const hrAccess = await canManageHrDocuments(req);

      const { status, rejection_reason } = req.body;

      if (!adminId || !doulaId || !documentId) {
        res.status(400).json({ error: 'Missing required parameters' });
        return;
      }
      if (!['approved', 'rejected'].includes(status)) {
        res
          .status(400)
          .json({ error: 'status must be "approved" or "rejected"' });
        return;
      }

      if (
        status === 'rejected' &&
        (typeof rejection_reason !== 'string' ||
          !rejection_reason.trim() ||
          rejection_reason.trim().length > 2000)
      ) {
        res
          .status(400)
          .json({ error: 'Provide a rejection reason (1–2000 characters).' });
        return;
      }
      const scoped = await getPool().query(
        'SELECT id FROM public.doulas WHERE id=$1::uuid AND tenant_id=$2::uuid',
        [doulaId, req.tenant?.id ?? null]
      );
      if (!scoped.rowCount) {
        res
          .status(404)
          .json({ error: 'Doula not found in your organization.' });
        return;
      }

      const document =
        await this.documentRepository.getDocumentById(documentId);
      if (!document) {
        res.status(404).json({ error: 'Document not found' });
        return;
      }
      if (isSensitiveDocument(document.documentType) && !hrAccess) {
        res.status(403).json({ error: 'HR/payroll access required.' });
        return;
      }
      const isOwned = await this.documentIdResolver.isDocumentOwnedByDoula(
        doulaId,
        document.doulaId
      );
      if (!isOwned) {
        res
          .status(403)
          .json({ error: 'Document does not belong to this doula' });
        return;
      }

      const updated = await this.documentRepository.updateDocumentStatus(
        documentId,
        status,
        adminId,
        status === 'rejected' ? rejection_reason : undefined
      );

      const { rows: doulaRows } = await getPool().query<{
        email: string;
        full_name: string;
      }>(
        'SELECT email, full_name FROM public.doulas WHERE id=$1::uuid AND tenant_id=$2::uuid',
        [doulaId, req.tenant?.id ?? null]
      );
      const doula = doulaRows[0];
      if (doula?.email) {
        await sendDocumentReviewEmail({
          email: doula.email,
          fullName: doula.full_name,
          status,
          rejectionReason:
            status === 'rejected' ? rejection_reason.trim() : undefined,
        });
      }

      res.json({
        success: true,
        document: {
          id: updated.id,
          documentType: updated.documentType,
          status: updated.status,
          rejectionReason: updated.rejectionReason,
        },
      });
    } catch (error: any) {
      console.error('Error reviewing document:', error);
      res
        .status(500)
        .json({ error: error.message || 'Failed to review document' });
    }
  }

  /**
   * Get signed URL for a document (admin only)
   * GET /api/admin/doulas/:doulaId/documents/:documentId/url
   */
  async getDocumentUrl(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { doulaId, documentId } = req.params;
      if (!(await findTenantDoula(req, doulaId))) {
        res.status(404).json({ error: 'Doula not found' });
        return;
      }
      const hrAccess = await canManageHrDocuments(req);

      const document =
        await this.documentRepository.getDocumentById(documentId);
      if (!document) {
        res.status(404).json({ error: 'Document not found' });
        return;
      }
      if (isSensitiveDocument(document.documentType) && !hrAccess) {
        res.status(403).json({ error: 'HR/payroll access required.' });
        return;
      }
      const isOwned = await this.documentIdResolver.isDocumentOwnedByDoula(
        doulaId,
        document.doulaId
      );
      if (!isOwned) {
        res
          .status(403)
          .json({ error: 'Document does not belong to this doula' });
        return;
      }

      const signedUrl = await this.documentRepository.getSignedUrl(
        document.filePath,
        3600
      );

      res.json({
        success: true,
        url: signedUrl,
        expiresIn: 3600,
      });
    } catch (error: any) {
      console.error('Error getting document URL:', error);
      res
        .status(500)
        .json({ error: error.message || 'Failed to get document URL' });
    }
  }

  /**
   * Update doula document metadata (display name and/or document type)
   * PATCH /api/doulas/documents/:documentId
   *
   * Policy: keep existing file extension. Request may omit extension; when omitted, existing extension is appended.
   */
  async renameDocument(req: AuthRequest, res: Response): Promise<void> {
    try {
      const doulaId = await this.resolveDocumentDoulaId(req);
      const { documentId } = req.params;

      if (!doulaId) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }

      if (!documentId) {
        res.status(400).json({ error: 'Missing document ID' });
        return;
      }

      if (typeof req.body?.document_type === 'string') {
        if (
          [
            'background_check',
            'siu_med_certificate',
            'impact_approval_letter',
            'liability_insurance_certificate',
          ].includes(req.body.document_type)
        ) {
          res
            .status(400)
            .json({
              error: 'Upload a new file to change to this document type.',
            });
          return;
        }
        const typeRejection = doulaDocumentUploadRejection(
          req.body.document_type
        );
        if (typeRejection) {
          res.status(400).json({ error: typeRejection });
          return;
        }
      }

      const parsed = renameDoulaDocumentSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: parsed.error.issues[0]?.message || 'Invalid request body',
        });
        return;
      }

      logger.info(
        {
          context: 'DoulaController.renameDocument',
          doulaId,
          documentId,
          requestedFileNameLength: parsed.data.file_name?.length,
          requestedDocumentType: parsed.data.document_type,
          outcome: 'attempt',
        },
        'Doula document rename requested'
      );

      const document =
        await this.documentRepository.getDocumentById(documentId);
      if (!document) {
        logger.warn(
          {
            context: 'DoulaController.renameDocument',
            doulaId,
            documentId,
            outcome: 'not_found',
          },
          'Doula document rename failed: document not found'
        );
        res.status(404).json({ error: 'Document not found' });
        return;
      }

      if (document.doulaId !== doulaId) {
        logger.warn(
          {
            context: 'DoulaController.renameDocument',
            doulaId,
            documentId,
            outcome: 'forbidden',
          },
          'Doula document rename forbidden'
        );
        res.status(403).json({
          error: 'You do not have permission to rename this document',
        });
        return;
      }

      if (isGustoDoulaDocumentType(document.documentType)) {
        res
          .status(403)
          .json({ error: 'Payroll documents are managed through Gusto.' });
        return;
      }

      let normalizedFileName: string | undefined;
      if (typeof parsed.data.file_name === 'string') {
        const existingExtension = this.getFileExtension(document.fileName);
        const requestedExtension = this.getFileExtension(parsed.data.file_name);

        if (
          existingExtension &&
          requestedExtension &&
          existingExtension !== requestedExtension
        ) {
          res.status(400).json({
            error: `file_name extension must remain "${existingExtension}"`,
          });
          return;
        }

        normalizedFileName =
          existingExtension && !requestedExtension
            ? `${parsed.data.file_name}${existingExtension}`
            : parsed.data.file_name;
        if (normalizedFileName.length > MAX_DOULA_DOCUMENT_FILE_NAME_LENGTH) {
          res.status(400).json({
            error: `file_name must be ${MAX_DOULA_DOCUMENT_FILE_NAME_LENGTH} characters or fewer`,
          });
          return;
        }
      }

      const updated = await this.documentRepository.updateDocumentMetadata(
        documentId,
        {
          fileName: normalizedFileName,
          documentType: parsed.data.document_type,
        }
      );
      if (!updated) {
        res.status(404).json({ error: 'Document not found' });
        return;
      }

      logger.info(
        {
          context: 'DoulaController.renameDocument',
          doulaId,
          documentId,
          outcome: 'success',
        },
        'Doula document renamed'
      );

      res.status(200).json({
        success: true,
        document: {
          id: updated.id,
          documentType: updated.documentType,
          document_type: updated.documentType,
          fileName: updated.fileName,
          file_name: updated.fileName,
          status: updated.status,
          uploadedAt: updated.uploadedAt?.toISOString?.() ?? updated.uploadedAt,
          uploaded_at:
            updated.uploadedAt?.toISOString?.() ?? updated.uploadedAt,
          updatedAt: updated.updatedAt?.toISOString?.() ?? updated.updatedAt,
          updated_at: updated.updatedAt?.toISOString?.() ?? updated.updatedAt,
        },
      });
    } catch (error: any) {
      logger.error(
        {
          context: 'DoulaController.renameDocument',
          errorMessage: error?.message,
          documentId: req.params?.documentId,
          doulaId: req.user?.id,
          outcome: 'error',
        },
        'Error renaming doula document'
      );
      res
        .status(500)
        .json({ error: error.message || 'Failed to rename document' });
    }
  }

  /**
   * Delete a document
   * DELETE /api/doulas/documents/:documentId
   */
  async deleteDocument(req: AuthRequest, res: Response): Promise<void> {
    try {
      const doulaId = await this.resolveDocumentDoulaId(req);
      const { documentId } = req.params;

      if (!doulaId) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }

      if (!documentId) {
        res.status(400).json({ error: 'Missing document ID' });
        return;
      }

      // Verify doula owns the document
      const isOwner = await this.documentRepository.isDocumentOwner(
        documentId,
        doulaId
      );
      if (!isOwner) {
        res.status(403).json({
          error: 'You do not have permission to delete this document',
        });
        return;
      }

      // Get document to get file path for deletion
      const document =
        await this.documentRepository.getDocumentById(documentId);
      if (!document) {
        res.status(404).json({ error: 'Document not found' });
        return;
      }

      if (isGustoDoulaDocumentType(document.documentType)) {
        res
          .status(403)
          .json({ error: 'Payroll documents are managed through Gusto.' });
        return;
      }

      // Delete from storage using file path
      await this.uploadService.deleteDocument(document.filePath);

      // Delete from database
      await this.documentRepository.deleteDocument(documentId);
      await refreshCredentialing(req.tenant?.id, doulaId);

      res.json({
        success: true,
        message: 'Document deleted successfully',
      });
    } catch (error: any) {
      console.error('Error deleting document:', error);
      res.status(500).json({
        error: error.message || 'Failed to delete document',
      });
    }
  }

  /**
   * Get all assigned clients for the authenticated doula
   * GET /api/doulas/clients
   */
  async getMyClients(req: AuthRequest, res: Response): Promise<void> {
    try {
      const doulaId = req.user?.id;
      if (!doulaId) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }

      // Use ClientUseCase which properly handles the client repository with user joins
      const clients = await this.clientUseCase.getClientsLite(doulaId, 'doula');

      res.json({
        success: true,
        clients: clients.map((client) => client.toJson()),
      });
    } catch (error: any) {
      console.error('Error fetching assigned clients:', error);
      if (this.isMissingRelationError(error, 'assignments')) {
        res.json({
          success: true,
          clients: [],
          degraded: true,
          source: 'cloud_sql',
          reason: 'assignments_table_missing',
        });
        return;
      }
      res.status(500).json({
        error: error.message || 'Failed to fetch clients',
      });
    }
  }

  /**
   * Get client details (only if assigned to doula)
   * GET /api/doulas/clients/:clientId
   */
  async getClientDetails(req: AuthRequest, res: Response): Promise<void> {
    try {
      const doulaId = req.user?.id;
      const { clientId } = req.params;

      if (!doulaId) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }

      if (!clientId) {
        res.status(400).json({ error: 'Missing client ID' });
        return;
      }

      // Verify client is assigned to doula using Cloud SQL-backed client list.
      const assignedClients = await this.clientUseCase.getClientsLite(
        doulaId,
        'doula'
      );
      const hasAssignment = assignedClients.some(
        (client) => client.id === clientId
      );
      if (!hasAssignment) {
        res.status(404).json({ error: 'Client not found' });
        return;
      }

      // Get client details
      const client = await this.clientUseCase.getClientDetailed(clientId);
      if (!client) {
        res.status(404).json({ error: 'Client not found' });
        return;
      }

      res.json({
        success: true,
        client: client.toJson(),
      });
    } catch (error: any) {
      console.error('Error fetching client details:', error);
      res.status(500).json({
        error: error.message || 'Failed to fetch client details',
      });
    }
  }

  /**
   * Log hours for an assigned client
   * POST /api/doulas/hours
   */
  async logHours(req: AuthRequest, res: Response): Promise<void> {
    try {
      const doulaId = req.user?.id;
      const clientId = req.body?.client_id ?? req.body?.clientId;
      const startTime = req.body?.start_time ?? req.body?.startTime;
      const endTime = req.body?.end_time ?? req.body?.endTime;
      const note = req.body?.note ?? req.body?.notes ?? req.body?.description;
      const normalizedType = parseHourType(req.body?.type);

      if (!doulaId) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }

      if (!normalizedType) {
        res.status(400).json({
          error: 'type is required and must be either prenatal or postpartum',
        });
        return;
      }

      if (!clientId || !startTime || !endTime) {
        res.status(400).json({
          error:
            'Missing required fields: client_id/clientId, start_time/startTime, end_time/endTime',
        });
        return;
      }

      // Verify client is assigned to doula using Cloud SQL-backed assignment join.
      const assignedClients = await this.clientUseCase.getClientsLite(
        doulaId,
        'doula'
      );
      const hasAssignment = assignedClients.some(
        (client) => client.id === clientId
      );
      if (!hasAssignment) {
        res.status(403).json({
          error: 'You can only log hours for clients assigned to you',
        });
        return;
      }

      // Log hours
      const workEntry = await this.userUseCase.addNewHours(
        doulaId,
        clientId,
        new Date(startTime),
        new Date(endTime),
        note || '',
        normalizedType
      );

      res.status(201).json({
        success: true,
        workEntry,
      });
    } catch (error: any) {
      console.error('Error logging hours:', error);
      res.status(500).json({
        error: error.message || 'Failed to log hours',
      });
    }
  }

  /**
   * Get hours logs for the authenticated doula (only for assigned clients)
   * GET /api/doulas/hours
   */
  async getMyHours(req: AuthRequest, res: Response): Promise<void> {
    try {
      const doulaId = req.user?.id;
      const hourTypeFilter = parseHourFilter(req.query.type);
      if (!doulaId) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }

      if (req.query.type && !hourTypeFilter) {
        res.status(400).json({
          error:
            'Invalid hour type filter. Must be prenatal, postpartum, or unknown',
        });
        return;
      }

      // Get all hours for this doula
      const allHours = await this.userUseCase.getHoursById(doulaId);

      // Filter to only include hours for clients assigned in Cloud SQL.
      const assignedClients = await this.clientUseCase.getClientsLite(
        doulaId,
        'doula'
      );
      const assignedClientIds = new Set(
        assignedClients.map((client) => client.id)
      );
      const filteredHours = allHours.filter((entry: any) => {
        // Handle both possible client structures: entry.client?.id or entry.client?.user?.id
        const clientId = entry.client?.id || entry.client?.user?.id;
        const matchesType =
          !hourTypeFilter || (entry.type ?? 'unknown') === hourTypeFilter;
        return clientId && assignedClientIds.has(clientId) && matchesType;
      });

      // Avoid 304/no-body caching behavior for frequently changing dashboard data.
      res.set(
        'Cache-Control',
        'no-store, no-cache, must-revalidate, proxy-revalidate'
      );
      res.set('Pragma', 'no-cache');
      res.set('Expires', '0');

      res.json({
        success: true,
        hours: filteredHours,
        summary: buildHourSummary(filteredHours),
      });
    } catch (error: any) {
      console.error('Error fetching hours:', error);
      if (this.isMissingRelationError(error, 'hours')) {
        res.json({
          success: true,
          hours: [],
          degraded: true,
          source: 'cloud_sql',
          reason: 'hours_table_missing',
        });
        return;
      }
      res.status(500).json({
        error: error.message || 'Failed to fetch hours',
      });
    }
  }

  /**
   * Update the type for a logged hour
   * PATCH /api/doulas/hours/:hourId
   */
  async updateHour(req: AuthRequest, res: Response): Promise<void> {
    try {
      const doulaId = req.user?.id;
      const hourId = req.params.hourId;
      const normalizedType = parseHourType(req.body?.type);

      if (!doulaId) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }

      if (!hourId) {
        res.status(400).json({ error: 'Missing hourId' });
        return;
      }

      if (!normalizedType) {
        res.status(400).json({
          error: 'type is required and must be either prenatal or postpartum',
        });
        return;
      }

      const workEntry = await this.userUseCase.updateHourType(
        hourId,
        normalizedType,
        doulaId
      );

      res.json({
        success: true,
        workEntry,
      });
    } catch (error: any) {
      console.error('Error updating hour:', error);
      res.status(500).json({
        error: error.message || 'Failed to update hour',
      });
    }
  }

  /**
   * Add activity/note for an assigned client
   * POST /api/doulas/clients/:clientId/activities
   */
  async addClientActivity(req: AuthRequest, res: Response): Promise<void> {
    try {
      const doulaId = req.user?.id;
      const { clientId } = req.params;
      const {
        type,
        description,
        metadata,
        visibleToClient,
        visible_to_client,
      } = req.body;

      if (!doulaId) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }

      if (!clientId) {
        res.status(400).json({ error: 'Missing client ID' });
        return;
      }

      if (!type || !description) {
        res.status(400).json({
          error: 'Missing required fields: type, description',
        });
        return;
      }

      // Verify client is assigned to doula using Cloud SQL-backed assignment join.
      const assignedClients = await this.clientUseCase.getClientsLite(
        doulaId,
        'doula'
      );
      const hasAssignment = assignedClients.some(
        (client) => client.id === clientId
      );
      if (!hasAssignment) {
        res.status(403).json({
          error: 'You can only add activities for clients assigned to you',
        });
        return;
      }

      const visible =
        visibleToClient === true ||
        visible_to_client === true ||
        visibleToClient === 'true' ||
        visible_to_client === 'true';
      const creatorName =
        `${req.user?.firstname || ''} ${req.user?.lastname || ''}`.trim() ||
        (req.user?.email || '').trim() ||
        'Staff member';
      const creatorRole = req.user?.role ? String(req.user.role) : 'staff';
      const baseMeta =
        metadata && typeof metadata === 'object' && !Array.isArray(metadata)
          ? { ...metadata }
          : {};
      const mergedMetadata = {
        ...baseMeta,
        visibleToClient: visible,
        createdByName: creatorName,
        createdByRole: creatorRole,
      };

      // Create activity
      const activity = await this.activityRepository.createActivity({
        clientId,
        type,
        description,
        metadata: mergedMetadata,
        timestamp: new Date(),
        createdBy: doulaId,
      });

      res.status(201).json({
        success: true,
        activity: ActivityMapper.fromCloudActivity(activity),
      });
    } catch (error: any) {
      console.error('Error adding activity:', error);
      if (this.isMissingRelationError(error, 'client_activities')) {
        res.status(503).json({
          error:
            'Activities feature not available - client_activities table pending migration',
          degraded: true,
          source: 'cloud_sql',
          reason: 'client_activities_table_missing',
        });
        return;
      }
      res.status(500).json({
        error: error.message || 'Failed to add activity',
      });
    }
  }

  /**
   * Get activities for an assigned client
   * GET /api/doulas/clients/:clientId/activities
   */
  async getClientActivities(req: AuthRequest, res: Response): Promise<void> {
    try {
      const doulaId = req.user?.id;
      const { clientId } = req.params;

      if (!doulaId) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }

      if (!clientId) {
        res.status(400).json({ error: 'Missing client ID' });
        return;
      }

      // Verify client is assigned to doula using Cloud SQL-backed assignment join.
      const assignedClients = await this.clientUseCase.getClientsLite(
        doulaId,
        'doula'
      );
      const hasAssignment = assignedClients.some(
        (client) => client.id === clientId
      );
      if (!hasAssignment) {
        res.status(404).json({ error: 'Client not found' });
        return;
      }

      // Get activities
      const activities =
        await this.activityRepository.getActivitiesByClientId(clientId);

      const dtos = activities.map((activity) =>
        ActivityMapper.fromCloudActivity(activity)
      );
      const enriched = await this.enrichCreatorNames(dtos);

      res.json({
        success: true,
        activities: enriched,
      });
    } catch (error: any) {
      console.error('Error fetching activities:', error);
      if (this.isMissingRelationError(error, 'client_activities')) {
        res.json({
          success: true,
          activities: [],
          degraded: true,
          source: 'cloud_sql',
          reason: 'client_activities_table_missing',
        });
        return;
      }
      res.status(500).json({
        error: error.message || 'Failed to fetch activities',
      });
    }
  }

  /**
   * Toggle whether an existing activity is visible on the client portal
   * PATCH /api/doulas/clients/:clientId/activities/:activityId
   */
  async patchClientActivity(req: AuthRequest, res: Response): Promise<void> {
    try {
      const doulaId = req.user?.id;
      const { clientId, activityId } = req.params;
      const { visibleToClient, visible_to_client } = req.body ?? {};

      if (!doulaId) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }

      if (!clientId || !activityId) {
        res.status(400).json({ error: 'Missing client ID or activity ID' });
        return;
      }

      let nextVisible: boolean;
      if (typeof visibleToClient === 'boolean') {
        nextVisible = visibleToClient;
      } else if (typeof visible_to_client === 'boolean') {
        nextVisible = visible_to_client;
      } else if (visibleToClient === 'true' || visible_to_client === 'true') {
        nextVisible = true;
      } else if (visibleToClient === 'false' || visible_to_client === 'false') {
        nextVisible = false;
      } else {
        res.status(400).json({
          error:
            'Provide visibleToClient (boolean) to update portal visibility',
        });
        return;
      }

      const assignedClients = await this.clientUseCase.getClientsLite(
        doulaId,
        'doula'
      );
      const hasAssignment = assignedClients.some(
        (client) => client.id === clientId
      );
      if (!hasAssignment) {
        res.status(403).json({
          error: 'You do not have access to this client',
        });
        return;
      }

      const updated = await this.activityRepository.updateActivityMetadataMerge(
        activityId,
        clientId,
        {
          visibleToClient: nextVisible,
        }
      );

      if (!updated) {
        res.status(404).json({ error: 'Activity not found' });
        return;
      }

      res.json({
        success: true,
        activity: ActivityMapper.fromCloudActivity(updated),
      });
    } catch (error: any) {
      console.error('Error patching activity:', error);
      if (this.isMissingRelationError(error, 'client_activities')) {
        res.status(503).json({
          error:
            'Activities feature not available - client_activities table pending migration',
          degraded: true,
          source: 'cloud_sql',
          reason: 'client_activities_table_missing',
        });
        return;
      }
      res.status(500).json({
        error: error.message || 'Failed to update activity',
      });
    }
  }

  /**
   * Upload doula's profile picture (headshot)
   * POST /api/doulas/profile/picture
   */
  async uploadProfilePicture(req: AuthRequest, res: Response): Promise<void> {
    try {
      const doulaId = req.user?.id;
      if (!doulaId) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }
      const file = req.file as MulterFile;
      if (!file) {
        res.status(400).json({ error: 'No file uploaded' });
        return;
      }
      const allowedMimes = [
        'image/jpeg',
        'image/jpg',
        'image/png',
        'image/webp',
      ];
      if (!allowedMimes.includes(file.mimetype)) {
        res
          .status(400)
          .json({ error: 'Invalid file type. Allowed: JPEG, PNG, WebP' });
        return;
      }
      const maxSize = 5 * 1024 * 1024; // 5MB
      if (file.size > maxSize) {
        res.status(400).json({ error: 'File size exceeds 5MB limit' });
        return;
      }
      const user = req.user!;
      const imageUrl = await this.userUseCase.uploadProfilePicture(user, file);
      const updated = await this.cloudSqlTeamService.updateDoulaProfilePicture(
        doulaId,
        imageUrl
      );
      if (!updated) {
        res.status(404).json({ error: 'Doula profile not found' });
        return;
      }
      const cloudSqlMember =
        await this.cloudSqlTeamService.getTeamMemberById(doulaId);
      const profile =
        cloudSqlMember && cloudSqlMember.role === 'doula'
          ? this.buildDoulaProfilePayload(cloudSqlMember, {
              profilePictureFallback:
                cloudSqlMember.profile_picture ?? imageUrl,
            })
          : { profile_picture: imageUrl };
      res.json({ success: true, profile });
    } catch (error: any) {
      console.error('Error uploading doula profile picture:', error);
      res.status(500).json({
        error: error?.message || 'Failed to upload profile picture',
      });
    }
  }

  async getMyAvailability(req: AuthRequest, res: Response): Promise<void> {
    try {
      const doulaId = req.user?.id;
      if (!doulaId) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }

      const records =
        await this.doulaAvailabilityService.listAvailabilityByDoulaId(doulaId);
      const currentStatus =
        await this.doulaAvailabilityService.getCurrentAvailabilityStatus(
          doulaId
        );

      res.json({
        success: true,
        availabilityStatus: currentStatus,
        records,
      });
    } catch (error: any) {
      res
        .status(500)
        .json({ error: error.message || 'Failed to fetch availability' });
    }
  }

  async createMyAvailability(req: AuthRequest, res: Response): Promise<void> {
    try {
      const doulaId = req.user?.id;
      if (!doulaId) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }

      const record = await this.doulaAvailabilityService.createAvailability({
        doulaId,
        startAt: req.body?.startAt ?? req.body?.start_at,
        endAt: req.body?.endAt ?? req.body?.end_at,
        availabilityStatus:
          req.body?.availabilityStatus ?? req.body?.availability_status,
        reason: req.body?.reason,
      });

      res.status(201).json({
        success: true,
        record,
      });
    } catch (error: any) {
      const status = error?.status ?? 400;
      res.status(status).json({
        error: error.message || 'Failed to create availability record',
      });
    }
  }

  async updateMyAvailability(req: AuthRequest, res: Response): Promise<void> {
    try {
      const doulaId = req.user?.id;
      const availabilityId = req.params.availabilityId;
      if (!doulaId) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }
      if (!availabilityId) {
        res.status(400).json({ error: 'availabilityId is required' });
        return;
      }

      const record = await this.doulaAvailabilityService.updateAvailability({
        availabilityId,
        doulaId,
        startAt: req.body?.startAt ?? req.body?.start_at,
        endAt: req.body?.endAt ?? req.body?.end_at,
        availabilityStatus:
          req.body?.availabilityStatus ?? req.body?.availability_status,
        reason: Object.prototype.hasOwnProperty.call(req.body || {}, 'reason')
          ? req.body?.reason
          : undefined,
      });

      res.json({
        success: true,
        record,
      });
    } catch (error: any) {
      const status = error?.status ?? 400;
      res.status(status).json({
        error: error.message || 'Failed to update availability record',
      });
    }
  }

  async deleteMyAvailability(req: AuthRequest, res: Response): Promise<void> {
    try {
      const doulaId = req.user?.id;
      const availabilityId = req.params.availabilityId;
      if (!doulaId) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }
      if (!availabilityId) {
        res.status(400).json({ error: 'availabilityId is required' });
        return;
      }

      const removed = await this.doulaAvailabilityService.deleteAvailability(
        availabilityId,
        doulaId
      );
      if (!removed) {
        res.status(404).json({ error: 'Availability record not found' });
        return;
      }

      res.json({
        success: true,
        message: 'Availability record deleted',
      });
    } catch (error: any) {
      res.status(500).json({
        error: error.message || 'Failed to delete availability record',
      });
    }
  }

  /**
   * Get doula's own profile
   * GET /api/doulas/profile
   */
  async getMyProfile(req: AuthRequest, res: Response): Promise<void> {
    try {
      const doulaId = req.user?.id;
      if (!doulaId) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }
      const cloudSqlMember =
        await this.cloudSqlTeamService.getTeamMemberById(doulaId);
      if (cloudSqlMember && cloudSqlMember.role === 'doula') {
        const reqUserJson = req.user?.toJSON?.() as any;
        const currentAvailability =
          await this.doulaAvailabilityService.getCurrentAvailabilityStatus(
            doulaId
          );
        const profile = this.buildDoulaProfilePayload(cloudSqlMember, {
          reqUserJson,
          currentAvailability,
        });
        res.json({
          success: true,
          profile,
        });
        return;
      }

      let user;
      try {
        user = await this.userUseCase.getUserById(doulaId);
      } catch (error) {
        if (error instanceof NotFoundError && req.user) {
          user = req.user;
        } else {
          throw error;
        }
      }

      res.json({
        success: true,
        profile: user.toJSON(),
      });
    } catch (error: any) {
      console.error('Error fetching profile:', error);
      res.status(500).json({
        error: error.message || 'Failed to fetch profile',
      });
    }
  }

  /**
   * Update doula's own profile
   * PUT /api/doulas/profile
   */
  async updateMyProfile(req: AuthRequest, res: Response): Promise<void> {
    try {
      if (
        Object.keys(req.body || {}).some(
          (key) =>
            key.startsWith('background_check') || key === 'backgroundCheck'
        )
      ) {
        res.status(403).json({
          error: 'Only HR/payroll can change background check status.',
        });
        return;
      }

      const doulaId = req.user?.id;
      if (!doulaId) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }
      const isAutosave = req.get?.('x-profile-autosave') === 'true';
      // Validate before filtering nulls: explicit clearing of required address
      // fields must fail for ordinary saves as well as review submissions.
      if (!isAutosave) {
        for (const [field, label] of [
          ['address', 'Address'],
          ['city', 'City'],
          ['state', 'State'],
          ['zip_code', 'ZIP code'],
        ] as const) {
          if (Object.prototype.hasOwnProperty.call(req.body || {}, field)) {
            const value = req.body[field];
            if (typeof value !== 'string' || !value.trim()) {
              throw new ValidationError(`${label} is required.`);
            }
          }
        }
      }
      // Filter out undefined/null values but keep empty strings for explicit clearing.
      const fieldsToUpdate = Object.entries(req.body || {}).reduce(
        (acc, [key, value]) => {
          if (value !== undefined && value !== null) {
            (acc as any)[key] = value;
          }
          return acc;
        },
        {} as Record<string, any>
      );

      const extra = doulaProfileFieldsSchema
        .omit({ certifications: true })
        .safeParse(req.body ?? {});
      if (!extra.success)
        throw new ValidationError(extra.error.issues[0].message);
      if (
        extra.data.medicaid_gender &&
        (!req.tenant?.id ||
          !(
            await getCredentialingSettings(req.tenant.id)
          ).gender_options.includes(extra.data.medicaid_gender))
      ) {
        throw new ValidationError(
          'Choose a roster gender from the configured options.'
        );
      }
      const cloudSqlUpdateData: typeof extra.data & {
        firstname?: string;
        lastname?: string;
        fullName?: string;
        email?: string;
        phone?: string | null;
        phone_number?: string | null;
        address?: string | null;
        unit_number?: string | null;
        city?: string | null;
        state?: string | null;
        country?: string | null;
        zip_code?: string | null;
        account_status?: string;
        certifications?: Certification[];
        bio?: string | null;
        gender?: string | null;
        pronouns?: string | null;
        race_ethnicity?: string[] | null;
        languages_other_than_english?: string[] | null;
        race_ethnicity_other?: string | null;
        other_demographic_details?: string | null;
        scheduling_url?: string | null;
      } = { ...extra.data };

      const sanitizeStringArray = (input: unknown): string[] => {
        if (!Array.isArray(input)) return [];
        const seen = new Set<string>();
        const out: string[] = [];
        for (const item of input) {
          if (typeof item !== 'string') continue;
          const v = item.trim();
          if (!v) continue;
          const key = v.toLowerCase();
          if (seen.has(key)) continue;
          seen.add(key);
          out.push(v);
        }
        return out;
      };

      if (fieldsToUpdate.firstname !== undefined)
        cloudSqlUpdateData.firstname = String(fieldsToUpdate.firstname);
      if (fieldsToUpdate.lastname !== undefined)
        cloudSqlUpdateData.lastname = String(fieldsToUpdate.lastname);
      if (fieldsToUpdate.fullName !== undefined)
        cloudSqlUpdateData.fullName = String(fieldsToUpdate.fullName);
      if (fieldsToUpdate.email !== undefined)
        cloudSqlUpdateData.email = String(fieldsToUpdate.email);
      // Autosave accepts an incomplete phone while the doula is still typing.
      // Explicit saves and review submission continue to require ten digits.
      const phoneValue = Object.prototype.hasOwnProperty.call(
        req.body || {},
        'phone_number'
      )
        ? req.body.phone_number
        : req.body?.phone;
      if (isAutosave) {
        if (phoneValue !== undefined) {
          const phoneDraft = String(phoneValue).trim();
          if (phoneDraft.length > 20 || !/^[0-9-]*$/.test(phoneDraft)) {
            throw new ValidationError('Enter a 10-digit phone number');
          }
          cloudSqlUpdateData.phone_number = phoneDraft.replace(/-/g, '');
        }
      } else {
        // Profile saves require a phone even for accounts created before P-15.
        // Login and read endpoints remain compatible with a missing phone.
        cloudSqlUpdateData.phone_number = normalizePhone(phoneValue);
      }
      if (fieldsToUpdate.address !== undefined)
        cloudSqlUpdateData.address = fieldsToUpdate.address;
      if (fieldsToUpdate.city !== undefined)
        cloudSqlUpdateData.city = fieldsToUpdate.city;
      if (fieldsToUpdate.state !== undefined)
        cloudSqlUpdateData.state = fieldsToUpdate.state;
      // Country is defaulted/preserved by CloudSqlTeamService, including older clients.
      if (Object.prototype.hasOwnProperty.call(req.body || {}, 'unit_number'))
        cloudSqlUpdateData.unit_number = normalizeUnitNumber(
          req.body.unit_number
        );
      if (fieldsToUpdate.zip_code !== undefined)
        cloudSqlUpdateData.zip_code = fieldsToUpdate.zip_code;

      if (
        Object.prototype.hasOwnProperty.call(req.body || {}, 'certifications')
      ) {
        cloudSqlUpdateData.certifications = validateCertifications(
          req.body.certifications
        );
      }
      if (fieldsToUpdate.bio !== undefined) {
        if (
          !isAutosave &&
          (typeof fieldsToUpdate.bio !== 'string' || !fieldsToUpdate.bio.trim())
        ) {
          throw new ValidationError('Bio is required.');
        }
        cloudSqlUpdateData.bio = String(fieldsToUpdate.bio).trim();
      }
      if (fieldsToUpdate.gender !== undefined) {
        const g = String(fieldsToUpdate.gender).trim();
        cloudSqlUpdateData.gender = g.length ? g : null;
      }
      if (fieldsToUpdate.pronouns !== undefined) {
        const p = String(fieldsToUpdate.pronouns).trim();
        cloudSqlUpdateData.pronouns = p.length ? p : null;
      }
      if (fieldsToUpdate.race_ethnicity !== undefined) {
        cloudSqlUpdateData.race_ethnicity = sanitizeDoulaRaceEthnicity(
          fieldsToUpdate.race_ethnicity
        );
      }
      const languagesRaw =
        fieldsToUpdate.languages_other_than_english ??
        fieldsToUpdate.languagesOtherThanEnglish ??
        fieldsToUpdate.languages_spoken ??
        fieldsToUpdate.languages_spoken_other_than_english;
      if (languagesRaw !== undefined) {
        const langs = sanitizeStringArray(languagesRaw);
        cloudSqlUpdateData.languages_other_than_english = langs.length
          ? langs
          : [];
      }
      if (fieldsToUpdate.race_ethnicity_other !== undefined) {
        const t = String(fieldsToUpdate.race_ethnicity_other).trim();
        cloudSqlUpdateData.race_ethnicity_other = t.length ? t : null;
      }
      if (fieldsToUpdate.other_demographic_details !== undefined) {
        const t = String(fieldsToUpdate.other_demographic_details).trim();
        cloudSqlUpdateData.other_demographic_details = t.length ? t : null;
      }
      if (
        fieldsToUpdate.scheduling_url !== undefined ||
        fieldsToUpdate.schedulingUrl !== undefined
      ) {
        const t = String(
          fieldsToUpdate.scheduling_url ?? fieldsToUpdate.schedulingUrl ?? ''
        ).trim();
        cloudSqlUpdateData.scheduling_url = t.length ? t : null;
      }

      const updatedMember = await this.cloudSqlTeamService.updateTeamMember(
        doulaId,
        cloudSqlUpdateData
      );
      await refreshCredentialing(req.tenant?.id, doulaId);
      if (!updatedMember || updatedMember.role !== 'doula') {
        res.status(404).json({ error: 'Profile not found' });
        return;
      }

      const reqUserJson = req.user?.toJSON?.() as any;
      const currentAvailability =
        await this.doulaAvailabilityService.getCurrentAvailabilityStatus(
          doulaId
        );
      const profile = this.buildDoulaProfilePayload(updatedMember, {
        reqUserJson,
        currentAvailability,
      });

      res.json({
        success: true,
        profile,
      });
    } catch (error: any) {
      if (error instanceof ValidationError) {
        res.status(400).json({ error: error.message });
        return;
      }
      console.error(
        `Error updating profile for doula ${req.user?.id}:`,
        error?.message || error
      );
      res.status(500).json({
        error: error.message || 'Failed to update profile',
      });
    }
  }

  async getMyCredentialing(req: AuthRequest, res: Response): Promise<void> {
    if (!req.tenant?.id || !req.user?.id) {
      res.status(403).json({
        error: 'Select an organization to access Medicaid credentialing.',
      });
      return;
    }
    try {
      const status = await getDoulaCredentialing(req.tenant.id, req.user.id);
      if (!status) res.status(404).json({ error: 'Doula profile not found.' });
      else res.set('Cache-Control', 'no-store').json(status);
    } catch {
      res.status(500).json({ error: 'Could not load Medicaid credentialing.' });
    }
  }

  async submitMyProfile(req: AuthRequest, res: Response): Promise<void> {
    if (!req.user?.id || !req.tenant?.id) {
      res
        .status(403)
        .json({ error: 'A tenant-scoped doula account is required.' });
      return;
    }
    try {
      const submittedAt = await submitDoulaProfile(req.user.id, req.tenant.id);
      res.json({ success: true, profile_submitted_at: submittedAt });
    } catch (error) {
      const status =
        error instanceof ValidationError
          ? 400
          : error instanceof NotFoundError
            ? 404
            : 500;
      res.status(status).json({
        error:
          status === 500
            ? 'Could not submit your profile. Please try again.'
            : (error as Error).message,
      });
    }
  }

  private buildDoulaProfilePayload(
    member: TeamMemberDto,
    opts: {
      reqUserJson?: Record<string, unknown>;
      profilePictureFallback?: string | null;
      currentAvailability?: {
        status: 'available' | 'unavailable';
        reason: string | null;
        startAt: string | null;
        endAt: string | null;
      };
    } = {}
  ) {
    const reqUserJson = opts.reqUserJson;
    const currentAvailability = opts.currentAvailability ?? {
      status: 'available' as const,
      reason: null,
      startAt: null,
      endAt: null,
    };
    const race = Array.isArray(member.race_ethnicity)
      ? member.race_ethnicity
      : [];
    const languages = Array.isArray(member.languages_other_than_english)
      ? member.languages_other_than_english
      : [];
    return {
      id: member.id,
      email: member.email,
      firstname: member.firstname,
      lastname: member.lastname,
      fullName: member.fullName,
      role: 'doula' as const,
      phone_number: member.phone_number,
      address: member.address ?? '',
      unit_number: member.unit_number ?? null,
      city: member.city ?? '',
      state: member.state ?? '',
      country: member.country ?? '',
      zip_code: member.zip_code ?? '',
      certifications: serializeCertifications(member.certifications),
      date_of_birth: member.date_of_birth ?? null,
      npi: member.npi ?? null,
      business_name: member.business_name ?? null,
      first_session_completed_at: member.first_session_completed_at ?? null,
      profile_submitted_at: member.profile_submitted_at ?? null,
      profile_review_status: member.profile_review_status,
      profile_review_reason: member.profile_review_reason,
      profile_review_version: member.profile_review_version,
      bio: member.bio ?? '',
      gender: member.gender ?? '',
      pronouns: member.pronouns ?? '',
      race_ethnicity: race,
      languages_other_than_english: languages,
      race_ethnicity_other: member.race_ethnicity_other ?? '',
      other_demographic_details: member.other_demographic_details ?? '',
      scheduling_url: member.scheduling_url ?? '',
      availability_status: currentAvailability.status,
      availability_note: currentAvailability.reason,
      unavailable_from: currentAvailability.startAt,
      unavailable_until: currentAvailability.endAt,
      account_status: member.account_status,
      profile_picture:
        opts.profilePictureFallback ??
        member.profile_picture ??
        (reqUserJson?.profile_picture as string | null | undefined) ??
        null,
      created_at: member.created_at,
      updatedAt: member.updated_at,
    };
  }
}
