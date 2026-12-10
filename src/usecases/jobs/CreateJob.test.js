import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../infrastructure/services/jobQueueService.js', () => ({
    mediaQueue: { add: vi.fn() }
}));

vi.mock('../../domain/repositories/JobRepositoryImpl.js', () => ({
    JobRepositoryImpl: {
        create: vi.fn(),
        findById: vi.fn(),
        updateById: vi.fn()
    }
}));

vi.mock('../../domain/repositories/MediaRepositoryImpl.js', () => ({
    MediaRepositoryImpl: { findById: vi.fn() }
}));

vi.mock('../../domain/repositories/ArtifactRepositoryImpl.js', () => ({
    ArtifactRepositoryImpl: { findById: vi.fn() }
}));

const { mediaQueue } = await import('../../infrastructure/services/jobQueueService.js');
const { JobRepositoryImpl } = await import('../../domain/repositories/JobRepositoryImpl.js');
const { MediaRepositoryImpl } = await import('../../domain/repositories/MediaRepositoryImpl.js');
const { createJob } = await import('./CreateJob.js');
const { retryJob } = await import('./RetryJob.js');

describe('createJob options validation', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        MediaRepositoryImpl.findById.mockResolvedValue({ mediaId: 'med_1' });
        JobRepositoryImpl.create.mockImplementation(async (data) => ({ jobId: 'job_1', ...data }));
        JobRepositoryImpl.updateById.mockImplementation(async (jobId, data) => ({ jobId, ...data }));
        mediaQueue.add.mockResolvedValue({ id: 'q_1' });
    });

    it('rejects ffmpeg filter injection through generic job options', async () => {
        const result = await createJob({
            type: 'video.extractFrames',
            mediaId: 'med_1',
            options: {
                mode: 'interval',
                intervalSeconds: '10,drawtext=textfile=/proc/self/environ'
            }
        });

        expect(result.error).toBe('VALIDATION_FAILED');
        expect(result.details).toEqual(expect.arrayContaining([
            expect.objectContaining({ path: 'intervalSeconds' })
        ]));
        expect(JobRepositoryImpl.create).not.toHaveBeenCalled();
        expect(mediaQueue.add).not.toHaveBeenCalled();
    });

    it('rejects path traversal through an output format option', async () => {
        const result = await createJob({
            type: 'video.transcode',
            mediaId: 'med_1',
            options: { container: 'mp4/../../../app/src/app.js' }
        });

        expect(result.error).toBe('VALIDATION_FAILED');
        expect(mediaQueue.add).not.toHaveBeenCalled();
    });

    it('enqueues the validated options with schema defaults applied', async () => {
        const result = await createJob({
            type: 'video.extractFrames',
            mediaId: 'med_1',
            options: { mode: 'interval', intervalSeconds: 60, unexpected: 'dropped' }
        });

        const expectedOptions = {
            mode: 'interval',
            sceneThreshold: 0.3,
            intervalSeconds: 60,
            maxFrames: 30,
            format: 'png'
        };
        expect(result.error).toBeUndefined();
        expect(JobRepositoryImpl.create).toHaveBeenCalledWith(expect.objectContaining({ options: expectedOptions }));
        expect(mediaQueue.add).toHaveBeenCalledWith('video.extractFrames', expect.objectContaining({ options: expectedOptions }));
    });

    it('keeps accepting metadata jobs without options', async () => {
        const result = await createJob({ type: 'media.extractMetadata', mediaId: 'med_1', options: {} });

        expect(result.error).toBeUndefined();
        expect(mediaQueue.add).toHaveBeenCalledWith('media.extractMetadata', expect.objectContaining({ options: {} }));
    });
});

describe('retryJob options validation', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        JobRepositoryImpl.updateById.mockImplementation(async (jobId, data) => ({ jobId, ...data }));
        mediaQueue.add.mockResolvedValue({ id: 'q_2' });
    });

    it('does not requeue a stored job whose options fail validation', async () => {
        JobRepositoryImpl.findById.mockResolvedValue({
            jobId: 'job_1',
            mediaId: 'med_1',
            type: 'video.extractFrames',
            options: { mode: 'interval', intervalSeconds: '1,movie=/etc/passwd' }
        });

        const result = await retryJob('job_1');

        expect(result.error).toBe('VALIDATION_FAILED');
        expect(mediaQueue.add).not.toHaveBeenCalled();
    });

    it('requeues a stored job with valid options', async () => {
        JobRepositoryImpl.findById.mockResolvedValue({
            jobId: 'job_1',
            mediaId: 'med_1',
            type: 'video.extractFrames',
            options: { mode: 'interval', intervalSeconds: 60 }
        });

        const result = await retryJob('job_1');

        expect(result.status).toBe('queued');
        expect(mediaQueue.add).toHaveBeenCalledWith('video.extractFrames', expect.objectContaining({
            options: expect.objectContaining({ mode: 'interval', intervalSeconds: 60 })
        }));
    });
});
