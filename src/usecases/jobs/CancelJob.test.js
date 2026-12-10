import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../infrastructure/services/jobQueueService.js', () => ({
    mediaQueue: { getJob: vi.fn() }
}));
vi.mock('../../domain/repositories/JobRepositoryImpl.js', () => ({
    JobRepositoryImpl: { findById: vi.fn(), updateById: vi.fn() }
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
    });

    it('marks an active job cancelled so the worker aborts it, even though the queue keeps it locked', async () => {
        const queueJob = { remove: vi.fn().mockRejectedValue(lockedError()), getState: vi.fn().mockResolvedValue('active') };
        mediaQueue.getJob.mockResolvedValue(queueJob);

        const result = await cancelJob('job_1');

        expect(result.status).toBe('cancelled');
        expect(JobRepositoryImpl.updateById).toHaveBeenCalledWith('job_1', expect.objectContaining({ status: 'cancelled' }));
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
});
