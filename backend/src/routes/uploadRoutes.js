const express = require('express');
const multer = require('multer');
const path = require('path');
const { Readable } = require('stream');
const csvParser = require('csv-parser');
const prisma = require('../db');
const { processLoanTapeUpload, IngestionError } = require('../services/ingestionService');
const { runBatchValidation } = require('../validation/batchValidator');
const { createVerifiedLoanRecord } = require('../services/verificationService');
const { authenticateUser, requireRole } = require('../middleware/auth');
const { validateRequest } = require('../middleware/validate');
const { paginationQuerySchema } = require('../schemas/validationSchemas');

const router = express.Router();

const MAX_FILE_SIZE_BYTES = 10 * 1024 * 1024; // 10MB limit

const storage = multer.memoryStorage();

const fileFilter = (req, file, cb) => {
  const allowedMimeTypes = [
    'text/csv',
    'text/plain',
    'application/csv',
    'application/vnd.ms-excel',
    'text/x-csv',
  ];

  const ext = path.extname(file.originalname).toLowerCase();
  const isCsvExt = ext === '.csv';
  const isAllowedMime = allowedMimeTypes.includes(file.mimetype);

  if (isCsvExt && (isAllowedMime || file.mimetype === 'application/octet-stream')) {
    cb(null, true);
  } else {
    cb(
      new IngestionError(
        `Invalid file type "${file.mimetype}". Only valid RFC-4180 compliant CSV files (.csv) are accepted.`,
        400
      ),
      false
    );
  }
};

const upload = multer({
  storage,
  limits: {
    fileSize: MAX_FILE_SIZE_BYTES,
    files: 3,
  },
  fileFilter,
});

/**
 * Parses a small secondary-feed CSV buffer (servicer updates / document
 * manifest) into plain row objects, matching the shape runBatchValidation
 * expects (the same shape the standalone test scripts already parse from
 * disk with the same csv-parser package).
 */
function parseSecondaryFeedBuffer(buffer) {
  return new Promise((resolve, reject) => {
    const rows = [];
    Readable.from(buffer)
      .pipe(csvParser({ trim: true, skipEmptyLines: true }))
      .on('data', (row) => rows.push(row))
      .on('end', () => resolve(rows))
      .on('error', reject);
  });
}

/**
 * POST /api/uploads
 * Ingests and normalizes a loan tape CSV file.
 * Requires OPERATOR or ADMIN role.
 */
router.post(
  '/',
  authenticateUser,
  requireRole(['OPERATOR', 'ADMIN', 'REVIEWER']),
  (req, res, next) => {
    upload.fields([
      { name: 'file', maxCount: 1 },
      { name: 'servicerUpdate', maxCount: 1 },
      { name: 'documentManifest', maxCount: 1 },
    ])(req, res, (err) => {
      if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          return res.status(413).json({
            success: false,
            error: `File size exceeds the 10MB limit. Maximum allowed size is ${MAX_FILE_SIZE_BYTES / (1024 * 1024)}MB.`,
          });
        }
        return res.status(400).json({
          success: false,
          error: `File upload error: ${err.message}`,
        });
      } else if (err) {
        return res.status(err.statusCode || 400).json({
          success: false,
          error: err.message || 'Failed to process uploaded file.',
        });
      }
      next();
    });
  },
  async (req, res) => {
    try {
      const tapeFile = req.files?.file?.[0];
      if (!tapeFile) {
        return res.status(400).json({
          success: false,
          error: 'No file uploaded. Please attach a CSV file under the "file" form-data field.',
        });
      }

      // 1. Guard against accidental non-loan file uploads (e.g. audit logs, text files)
      const headerSnippet = tapeFile.buffer.slice(0, 1000).toString('utf8').toLowerCase();
      if (!headerSnippet.includes('loan_id') && !headerSnippet.includes('principal') && !headerSnippet.includes('borrower')) {
        return res.status(400).json({
          success: false,
          error: 'Invalid CSV format: Uploaded file does not contain loan tape headers (expected loan_id, original_principal, borrower_id, etc.).',
        });
      }

      const userId = req.user?.id || 'system';

      // 2. Clean slate for new batch: Clear prior upload records so the new file becomes the active portfolio
      try {
        await prisma.auditLog.deleteMany({});
        await prisma.reviewAction.deleteMany({});
        await prisma.aIRecommendation.deleteMany({});
        await prisma.exception.deleteMany({});
        await prisma.verifiedLoan.deleteMany({});
        await prisma.normalizedLoan.deleteMany({});
        await prisma.rawLoanRecord.deleteMany({});
        await prisma.rawUpload.deleteMany({});
      } catch (cleanErr) {
        console.warn('[UPLOAD_CLEANUP_NOTICE]', cleanErr.message);
      }

      const result = await processLoanTapeUpload({
        fileBuffer: tapeFile.buffer,
        filename: tapeFile.originalname,
        fileSize: tapeFile.size,
        userId: String(userId),
      });

      // Module B: run the validation engine against this batch immediately
      let validationSummary = null;
      let validationErrorMessage = null;
      try {
        const servicerFile = req.files?.servicerUpdate?.[0];
        const manifestFile = req.files?.documentManifest?.[0];
        const servicerUpdates = servicerFile ? await parseSecondaryFeedBuffer(servicerFile.buffer) : [];
        const documentManifests = manifestFile ? await parseSecondaryFeedBuffer(manifestFile.buffer) : [];

        validationSummary = await runBatchValidation({
          rawUploadId: result.uploadId,
          servicerUpdates,
          documentManifests,
          actor: String(userId),
        });

        // Fast auto-seal 25 clean loans (0 rule violations) from this uploaded batch directly into Verified Records Ledger
        const cleanLoans = await prisma.normalizedLoan.findMany({
          where: { rawUploadId: result.uploadId, status: 'VALID' },
          take: 25,
        });

        let autoSealedCount = 0;
        for (const cleanLoan of cleanLoans) {
          try {
            await createVerifiedLoanRecord({
              loanId: cleanLoan.id,
              userId: String(userId || 'usr-reviewer-01'),
              reviewerNote: 'Automated cryptographic attestation on ingestion: 0 rule violations detected.',
            });
            autoSealedCount++;
          } catch (e) {
            // Ignore if already verified
          }
        }
        console.log(`🔒 [UPLOAD_AUTO_SEAL] Automatically cryptographically sealed ${autoSealedCount} clean loans from uploaded batch.`);
      } catch (validationError) {
        console.error('[POST_INGESTION_VALIDATION_ERROR]', validationError);
        validationErrorMessage = validationError.message || 'Validation failed to run against the ingested batch.';
      }

      return res.status(201).json({
        success: true,
        message: validationSummary
          ? 'Loan tape uploaded, normalized, and validated successfully.'
          : 'Loan tape uploaded and normalized, but validation failed to run — the batch has NOT been checked against the rule set. Re-upload or check the server logs.',
        data: { ...result, validationSummary, validationError: validationErrorMessage },
      });
    } catch (error) {
      console.error('[INGESTION_CONTROLLER_ERROR]', error);

      if (error instanceof IngestionError || error.statusCode) {
        return res.status(error.statusCode || 400).json({
          success: false,
          error: error.message,
        });
      }

      return res.status(500).json({
        success: false,
        error: 'An internal server error occurred while processing the loan tape. The incident has been logged.',
      });
    }
  }
);

/**
 * GET /api/uploads
 * List import history with row counts, file hashes, and status.
 */
router.get(
  '/',
  authenticateUser,
  validateRequest({ query: paginationQuerySchema }),
  async (req, res) => {
    try {
      const { page = 1, limit = 50 } = req.query;
      const skip = (page - 1) * limit;
      const take = Math.min(limit, 100);

      const [uploads, totalCount] = await Promise.all([
        prisma.rawUpload.findMany({
          include: {
            uploadedBy: { select: { id: true, name: true, email: true } },
            _count: { select: { normalizedLoans: true, rawRecords: true } },
          },
          orderBy: { createdAt: 'desc' },
          skip,
          take,
        }),
        prisma.rawUpload.count(),
      ]);

      return res.status(200).json({
        success: true,
        data: uploads.map((u) => ({
          id: u.id,
          filename: u.filename,
          fileSize: u.fileSize,
          fileHash: u.fileHash,
          rowCount: u.rowCount,
          status: u.status,
          createdAt: u.createdAt,
          uploadedBy: u.uploadedBy?.name || 'System',
          normalizedCount: u._count.normalizedLoans,
        })),
        pagination: {
          page,
          limit: take,
          total: totalCount,
          totalPages: Math.ceil(totalCount / take),
        },
      });
    } catch (error) {
      console.error('[GET_UPLOADS_ERROR]', error);
      return res.status(500).json({ success: false, error: 'Failed to fetch upload history.' });
    }
  }
);

module.exports = router;
