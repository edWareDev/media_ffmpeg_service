import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../infrastructure/services/jobQueueService.js', () => ({
    mediaQueue: { getJob: vi.fn() }
}));
vi.mock('../../domain/repositories/JobRepositoryImpl.js', () => ({
    JobRepositoryImpl: { findById: vi.fn(), updateById: vi.fn(), cancelIfRunning: vi.fn() }
}));

const { mediaQueue } = await import('../../infrastructure/services/jobQueueService.js');
const { JobRepositoryImpl } = await import('../../domain/repositories/JobRepositoryImpl.js');
const { cancelJob } = await import('./CancelJob.js');

const lockedError = () => new Error('Job q_1 could not be removed because it is locked by another worker');

describe('cancelJob', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        JobRepositoryImpl.findById.mockResolvedValue({ jobId: 'job_1', queueJobId: 'q_1', status: 'active' });
        JobRepositoryImpl.updateById.mockImplementation(async (jobId, data) => ({ jobId, ...data }));
        JobRepositoryImpl.cancelIfRunning.mockImplementation(async (jobId) => ({ jobId, queueJobId: 'q_1', status: 'cancelled' }));
    });

    it('marks an active job cancelled so the worker aborts it, even though the queue keeps it locked', async () => {
        const queueJob = { remove: vi.fn().mockRejectedValue(lockedError()), getState: vi.fn().mockResolvedValue('active') };
        mediaQueue.getJob.mockResolvedValue(queueJob);

        const result = await cancelJob('job_1');

        expect(result.status).toBe('cancelled');
        expect(JobRepositoryImpl.cancelIfRunning).toHaveBeenCalledWith('job_1');
    });

    it('removes a waiting job from the queue', async () => {
        const queueJob = { remove: vi.fn().mockResolvedValue(), getState: vi.fn().mockResolvedValue('waiting') };
        mediaQueue.getJob.mockResolvedValue(queueJob);

        const result = await cancelJob('job_1');

        expect(queueJob.remove).toHaveBeenCalled();
        expect(result.status).toBe('cancelled');
    });

    it('propagates queue errors that are not caused by an active job lock', async () => {
        const queueJob = { remove: vi.fn().mockRejectedValue(new Error('REDIS_DOWN')), getState: vi.fn().mockResolvedValue('waiting') };
        mediaQueue.getJob.mockResolvedValue(queueJob);

        await expect(cancelJob('job_1')).rejects.toThrow('REDIS_DOWN');
    });

    it('returns JOB_NOT_FOUND for an unknown job', async () => {
        JobRepositoryImpl.findById.mockResolvedValue(null);

        expect(await cancelJob('job_x')).toEqual({ error: 'JOB_NOT_FOUND' });
    });

    it.each(['completed', 'failed'])('rejects cancelling a %s job with JOB_NOT_CANCELLABLE and leaves it untouched', async (status) => {
        JobRepositoryImpl.findById.mockResolvedValue({ jobId: 'job_1', queueJobId: 'q_1', status });
        JobRepositoryImpl.cancelIfRunning.mockResolvedValue(null);

        const result = await cancelJob('job_1');

        expect(result).toEqual({ error: 'JOB_NOT_CANCELLABLE' });
        expect(JobRepositoryImpl.updateById).not.toHaveBeenCalled();
        expect(mediaQueue.getJob).not.toHaveBeenCalled();
    });

    it('returns an already cancelled job unchanged', async () => {
        JobRepositoryImpl.findById.mockResolvedValue({ jobId: 'job_1', queueJobId: 'q_1', status: 'cancelled' });

        const result = await cancelJob('job_1');

        expect(result).toMatchObject({ jobId: 'job_1', status: 'cancelled' });
        expect(JobRepositoryImpl.cancelIfRunning).not.toHaveBeenCalled();
        expect(mediaQueue.getJob).not.toHaveBeenCalled();
    });

    it('rejects the cancel when the job completed between reading it and cancelling it', async () => {
        JobRepositoryImpl.findById
            .mockResolvedValueOnce({ jobId: 'job_1', queueJobId: 'q_1', status: 'active' })
            .mockResolvedValueOnce({ jobId: 'job_1', queueJobId: 'q_1', status: 'completed' });
        JobRepositoryImpl.cancelIfRunning.mockResolvedValue(null);

        const result = await cancelJob('job_1');

        expect(result).toEqual({ error: 'JOB_NOT_CANCELLABLE' });
        expect(mediaQueue.getJob).not.toHaveBeenCalled();
    });
});
