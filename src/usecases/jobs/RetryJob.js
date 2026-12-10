import { randomUUID } from 'node:crypto';
import { mediaQueue } from '../../infrastructure/services/jobQueueService.js';
import { JobRepositoryImpl } from '../../domain/repositories/JobRepositoryImpl.js';
import { RETRYABLE_JOB_STATUSES } from '../../../config/mediaConstants.js';
import { ERROR_CODES } from '../../utils/error_codes.js';
import { validateSchema } from '../../utils/validateSchema.js';
import { jobOptionsSchemaByType } from '../../adapters/web/validators/jobOptionsValidators.js';

// Only failed or cancelled jobs can be retried: a queued or active job would run twice, and a
// completed one would duplicate its artifacts (create a new job to repeat finished work).
export const retryJob = async (jobId) => {
    const job = await JobRepositoryImpl.findById(jobId);
    if (!job) return { error: ERROR_CODES.JOB_NOT_FOUND };
    if (!RETRYABLE_JOB_STATUSES.includes(job.status)) return { error: ERROR_CODES.JOB_NOT_RETRYABLE };

    const optionsValidation = validateSchema(jobOptionsSchemaByType[job.type], job.options || {});
    if (optionsValidation.error) return { error: optionsValidation.error.code, details: optionsValidation.error.details };

    const runId = randomUUID();
    const claimed = await JobRepositoryImpl.claimForRetry(jobId, runId);
    if (!claimed) return { error: ERROR_CODES.JOB_NOT_RETRYABLE };

    let queueJob;
    try {
        queueJob = await mediaQueue.add(job.type, {
            jobId: job.jobId,
            runId,
            mediaId: job.mediaId,
            sourceType: job.sourceType || 'media',
            sourceId: job.sourceId || job.mediaId,
            type: job.type,
            options: optionsValidation.data
        });
    } catch (error) {
        // Without a queue entry the job would stay queued forever; leave it failed and retryable.
        await JobRepositoryImpl.updateById(jobId, {
            status: 'failed',
            currentStep: 'failed',
            failedAt: new Date(),
            error: { message: 'No se pudo encolar el job.', code: ERROR_CODES.PROCESSING_FAILED }
        });
        throw error;
    }

    return JobRepositoryImpl.updateById(jobId, { queueJobId: queueJob.id });
};
