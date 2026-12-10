import { mediaQueue } from '../../infrastructure/services/jobQueueService.js';
import { JobRepositoryImpl } from '../../domain/repositories/JobRepositoryImpl.js';
import { ERROR_CODES } from '../../utils/error_codes.js';

// BullMQ cannot remove a job locked by a worker. The worker polls the job status and
// aborts FFmpeg itself once it sees the cancellation, so a lock is not an error here.
const removeQueuedJob = async (queueJobId) => {
    const queueJob = await mediaQueue.getJob(queueJobId);
    if (!queueJob) return;

    try {
        await queueJob.remove();
    } catch (error) {
        if ((await queueJob.getState()) !== 'active') throw error;
    }
};

// Only queued or active jobs can be cancelled; cancelling an already cancelled job is a no-op.
export const cancelJob = async (jobId) => {
    const job = await JobRepositoryImpl.findById(jobId);
    if (!job) return { error: ERROR_CODES.JOB_NOT_FOUND };
    if (job.status === 'cancelled') return job;

    // Persist the cancellation first so a worker picking the job up concurrently skips it.
    const cancelled = await JobRepositoryImpl.cancelIfRunning(jobId);
    if (!cancelled) {
        // The job left queued/active since it was read: report it unless another cancel won the race.
        const current = await JobRepositoryImpl.findById(jobId);
        return current?.status === 'cancelled' ? current : { error: ERROR_CODES.JOB_NOT_CANCELLABLE };
    }

    if (cancelled.queueJobId) await removeQueuedJob(cancelled.queueJobId);
    return cancelled;
};
