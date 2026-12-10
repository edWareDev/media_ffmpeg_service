import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'media-worker-'));
process.env.TMP_DIR = tmpRoot;

vi.mock('../infrastructure/services/redis.client.js', () => ({ redisConnection: {} }));
vi.mock('../infrastructure/services/jobQueueService.js', () => ({ mediaQueueName: 'media-processing' }));
vi.mock('../infrastructure/services/gridFsStorageService.js', () => ({
    storageService: {
        downloadToLocalFile: vi.fn(),
        uploadLocalFile: vi.fn(),
        deleteFile: vi.fn()
    }
}));
vi.mock('../infrastructure/services/ffmpegService.js', () => ({
    ffmpegService: {
        probe: vi.fn(),
        extractFrames: vi.fn()
    }
}));
vi.mock('../domain/repositories/MediaRepositoryImpl.js', () => ({
    MediaRepositoryImpl: { findById: vi.fn(), updateById: vi.fn() }
}));
vi.mock('../domain/repositories/ArtifactRepositoryImpl.js', () => ({
    ArtifactRepositoryImpl: { findById: vi.fn(), create: vi.fn(), softDeleteManyByIds: vi.fn() }
}));
vi.mock('../utils/fileSystem.js', async (importOriginal) => ({
    ...(await importOriginal()),
    getFreeTmpBytes: vi.fn(async () => Number.MAX_SAFE_INTEGER)
}));
vi.mock('../domain/repositories/JobRepositoryImpl.js', () => ({
    JobRepositoryImpl: { findById: vi.fn(), updateActiveById: vi.fn() }
}));

const { storageService } = await import('../infrastructure/services/gridFsStorageService.js');
const { ffmpegService } = await import('../infrastructure/services/ffmpegService.js');
const { MediaRepositoryImpl } = await import('../domain/repositories/MediaRepositoryImpl.js');
const { ArtifactRepositoryImpl } = await import('../domain/repositories/ArtifactRepositoryImpl.js');
const { JobRepositoryImpl } = await import('../domain/repositories/JobRepositoryImpl.js');
const { getFreeTmpBytes } = await import('../utils/fileSystem.js');
const { processMediaJob } = await import('./mediaWorker.js');

const queueJob = {
    data: { jobId: 'job_1', mediaId: 'med_1', type: 'video.extractFrames', options: { mode: 'interval' } }
};
const pollOptions = { cancelPollMs: 5 };
const workDirOf = (mockFn) => mockFn.mock.calls[0][2].workDir;
const statusUpdates = () => JobRepositoryImpl.updateActiveById.mock.calls.map(([, data]) => data.status).filter(Boolean);

// Resolves only when the worker aborts the signal, like a long FFmpeg run being killed.
const waitForAbort = (signal) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
});

afterAll(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('processMediaJob cancellation', () => {
    let jobStatus;

    beforeEach(() => {
        vi.clearAllMocks();
        jobStatus = 'queued';
        JobRepositoryImpl.findById.mockImplementation(async () => ({ jobId: 'job_1', status: jobStatus }));
        JobRepositoryImpl.updateActiveById.mockImplementation(async (jobId, data) => ({ jobId, ...data }));
        MediaRepositoryImpl.findById.mockResolvedValue({ mediaId: 'med_1', filename: 'in.mp4', storage: { fileId: 'file_src' } });
        storageService.downloadToLocalFile.mockResolvedValue({ path: '/nonexistent/in.mp4' });
        storageService.uploadLocalFile.mockImplementation(async (localPath) => ({ fileId: `file_${localPath}`, mimeType: 'image/png', sizeBytes: 1 }));
        ffmpegService.probe.mockResolvedValue({ mediaType: 'video', width: 320, height: 240 });
        ArtifactRepositoryImpl.create.mockImplementation(async (data) => ({ artifactId: `art_${data.metadata.index}`, ...data }));
    });

    it('aborts the running FFmpeg step when the job is cancelled and keeps the cancelled status', async () => {
        ffmpegService.extractFrames.mockImplementation(async (inputPath, options, { signal }) => {
            jobStatus = 'cancelled';
            return waitForAbort(signal);
        });

        const result = await processMediaJob(queueJob, pollOptions);

        expect(result).toEqual({ cancelled: true });
        expect(ffmpegService.extractFrames).toHaveBeenCalledWith('/nonexistent/in.mp4', queueJob.data.options, expect.objectContaining({ signal: expect.any(AbortSignal) }));
        expect(statusUpdates()).not.toContain('failed');
        expect(statusUpdates()).not.toContain('completed');
        expect(ArtifactRepositoryImpl.create).not.toHaveBeenCalled();
    });

    it('removes the partial files FFmpeg wrote before it was killed', async () => {
        ffmpegService.extractFrames.mockImplementation(async (inputPath, options, { signal, workDir }) => {
            fs.writeFileSync(path.join(workDir, 'partial-001.png'), 'partial');
            fs.writeFileSync(path.join(workDir, 'partial-002.png'), 'partial');
            jobStatus = 'cancelled';
            return waitForAbort(signal);
        });

        const result = await processMediaJob(queueJob, pollOptions);
        const workDir = workDirOf(ffmpegService.extractFrames);

        expect(result).toEqual({ cancelled: true });
        expect(path.dirname(workDir)).toBe(tmpRoot);
        expect(fs.existsSync(workDir)).toBe(false);
        expect(fs.readdirSync(tmpRoot)).toEqual([]);
    });

    it('removes the job working directory after a successful or failed run', async () => {
        ffmpegService.extractFrames.mockImplementationOnce(async (inputPath, options, { workDir }) => {
            const output = path.join(workDir, 'frame-001.png');
            fs.writeFileSync(output, 'frame');
            return [output];
        });
        await processMediaJob(queueJob, pollOptions);
        const completedWorkDir = workDirOf(ffmpegService.extractFrames);

        ffmpegService.extractFrames.mockClear();
        ffmpegService.extractFrames.mockRejectedValueOnce(new Error('FFMPEG_FAILED'));
        await expect(processMediaJob(queueJob, pollOptions)).rejects.toThrow('FFMPEG_FAILED');
        const failedWorkDir = workDirOf(ffmpegService.extractFrames);

        expect(fs.existsSync(completedWorkDir)).toBe(false);
        expect(fs.existsSync(failedWorkDir)).toBe(false);
        expect(fs.readdirSync(tmpRoot)).toEqual([]);
    });

    it('discards artifacts already saved when the job is cancelled while saving them', async () => {
        ffmpegService.extractFrames.mockResolvedValue(['/nonexistent/a.png', '/nonexistent/b.png', '/nonexistent/c.png']);
        ArtifactRepositoryImpl.create.mockImplementation(async (data) => {
            jobStatus = 'cancelled';
            await new Promise((resolve) => setTimeout(resolve, 30));
            return { artifactId: `art_${data.metadata.index}`, storage: data.storage };
        });

        const result = await processMediaJob(queueJob, pollOptions);

        expect(result).toEqual({ cancelled: true });
        expect(ArtifactRepositoryImpl.create).toHaveBeenCalledTimes(1);
        expect(ArtifactRepositoryImpl.softDeleteManyByIds).toHaveBeenCalledWith(['art_0']);
        expect(storageService.deleteFile).toHaveBeenCalledWith('file_/nonexistent/a.png');
        expect(statusUpdates()).not.toContain('completed');
    });

    it('discards saved artifacts when the cancellation lands between the last poll and the completion write', async () => {
        ffmpegService.extractFrames.mockResolvedValue(['/nonexistent/a.png', '/nonexistent/b.png']);
        JobRepositoryImpl.updateActiveById.mockImplementation(async (jobId, data) => (data.status === 'completed' ? null : { jobId, ...data }));

        const result = await processMediaJob(queueJob, { cancelPollMs: 60000 });

        expect(result).toEqual({ cancelled: true });
        expect(ArtifactRepositoryImpl.softDeleteManyByIds).toHaveBeenCalledWith(['art_0', 'art_1']);
        expect(storageService.deleteFile).toHaveBeenCalledTimes(2);
    });

    it('does not download or process a job that was cancelled before the worker picked it up', async () => {
        jobStatus = 'cancelled';

        const result = await processMediaJob(queueJob, pollOptions);

        expect(result).toEqual({ cancelled: true });
        expect(storageService.downloadToLocalFile).not.toHaveBeenCalled();
        expect(ffmpegService.extractFrames).not.toHaveBeenCalled();
    });

    it('still completes a job that is not cancelled', async () => {
        ffmpegService.extractFrames.mockResolvedValue(['/nonexistent/a.png', '/nonexistent/b.png']);

        const result = await processMediaJob(queueJob, pollOptions);

        expect(result).toEqual({ artifactCount: 2 });
        expect(statusUpdates()).toEqual(['active', 'completed']);
        expect(ArtifactRepositoryImpl.softDeleteManyByIds).not.toHaveBeenCalled();
    });

    it('keeps a completed job completed when removing its working directory fails', async () => {
        ffmpegService.extractFrames.mockResolvedValue(['/nonexistent/a.png']);
        const rmSpy = vi.spyOn(fsPromises, 'rm').mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'EBUSY' }));
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

        try {
            const result = await processMediaJob(queueJob, pollOptions);

            expect(result).toEqual({ artifactCount: 1 });
            expect(statusUpdates()).toEqual(['active', 'completed']);
            expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('EBUSY'));
        } finally {
            rmSpy.mockRestore();
            warnSpy.mockRestore();
            fs.rmSync(workDirOf(ffmpegService.extractFrames), { recursive: true, force: true });
        }
    });

    it('keeps the original processing error when removing the working directory also fails', async () => {
        ffmpegService.extractFrames.mockRejectedValue(new Error('FFMPEG_FAILED'));
        const rmSpy = vi.spyOn(fsPromises, 'rm').mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'EBUSY' }));
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

        try {
            await expect(processMediaJob(queueJob, pollOptions)).rejects.toThrow('FFMPEG_FAILED');
            expect(statusUpdates()).toEqual(['active', 'failed']);
        } finally {
            rmSpy.mockRestore();
            warnSpy.mockRestore();
            fs.rmSync(workDirOf(ffmpegService.extractFrames), { recursive: true, force: true });
        }
    });

    it('fails fast with INSUFFICIENT_TMP_SPACE when the temp volume cannot hold the job', async () => {
        MediaRepositoryImpl.findById.mockResolvedValue({ mediaId: 'med_1', filename: 'in.mp4', sizeBytes: 1000, storage: { fileId: 'file_src' } });
        getFreeTmpBytes.mockResolvedValueOnce(2999);

        await expect(processMediaJob(queueJob, pollOptions)).rejects.toThrow('INSUFFICIENT_TMP_SPACE');
        expect(storageService.downloadToLocalFile).not.toHaveBeenCalled();
        expect(JobRepositoryImpl.updateActiveById).toHaveBeenLastCalledWith('job_1', expect.objectContaining({
            status: 'failed',
            error: expect.objectContaining({ code: 'INSUFFICIENT_TMP_SPACE' })
        }), null);
        expect(fs.readdirSync(tmpRoot)).toEqual([]);
    });

    it('processes the job when the temp volume has room for it', async () => {
        MediaRepositoryImpl.findById.mockResolvedValue({ mediaId: 'med_1', filename: 'in.mp4', sizeBytes: 1000, storage: { fileId: 'file_src' } });
        getFreeTmpBytes.mockResolvedValueOnce(3000);
        ffmpegService.extractFrames.mockResolvedValue(['/nonexistent/a.png']);

        expect(await processMediaJob(queueJob, pollOptions)).toEqual({ artifactCount: 1 });
    });

    it('skips a queued run that a retry already replaced', async () => {
        JobRepositoryImpl.findById.mockResolvedValue({ jobId: 'job_1', status: 'queued', runId: 'run_new' });

        const result = await processMediaJob({ data: { ...queueJob.data, runId: 'run_old' } }, pollOptions);

        expect(result).toEqual({ superseded: true });
        expect(storageService.downloadToLocalFile).not.toHaveBeenCalled();
        expect(JobRepositoryImpl.updateActiveById).not.toHaveBeenCalled();
    });

    it('aborts and discards its artifacts when a retry replaces the run while it is running', async () => {
        let runId = 'run_old';
        JobRepositoryImpl.findById.mockImplementation(async () => ({ jobId: 'job_1', status: 'queued', runId }));
        ffmpegService.extractFrames.mockResolvedValue(['/nonexistent/a.png', '/nonexistent/b.png']);
        ArtifactRepositoryImpl.create.mockImplementation(async (data) => {
            if (data.metadata.index === 1) {
                runId = 'run_new';
                await new Promise((resolve) => setTimeout(resolve, 30));
            }
            return { artifactId: `art_${data.metadata.index}`, storage: { fileId: 'f' }, ...data };
        });

        const result = await processMediaJob({ data: { ...queueJob.data, runId: 'run_old' } }, pollOptions);

        expect(result).toEqual({ superseded: true });
        expect(ArtifactRepositoryImpl.softDeleteManyByIds).toHaveBeenCalledWith(['art_0', 'art_1']);
        expect(statusUpdates()).not.toContain('completed');
        expect(statusUpdates()).not.toContain('failed');
    });

    it('scopes every job write to its own run', async () => {
        JobRepositoryImpl.findById.mockResolvedValue({ jobId: 'job_1', status: 'queued', runId: 'run_1' });
        ffmpegService.extractFrames.mockResolvedValue(['/nonexistent/a.png']);

        await processMediaJob({ data: { ...queueJob.data, runId: 'run_1' } }, pollOptions);

        expect(JobRepositoryImpl.updateActiveById.mock.calls.length).toBeGreaterThan(0);
        for (const call of JobRepositoryImpl.updateActiveById.mock.calls) {
            expect(call[2]).toBe('run_1');
        }
    });

    it('discards artifacts saved before a processing failure so a retry does not duplicate them', async () => {
        ffmpegService.extractFrames.mockResolvedValue(['/nonexistent/a.png', '/nonexistent/b.png']);
        ArtifactRepositoryImpl.create.mockImplementation(async (data) => {
            if (data.metadata.index === 1) throw new Error('STORAGE_WRITE_FAILED');
            return { artifactId: `art_${data.metadata.index}`, storage: { fileId: 'f' }, ...data };
        });

        await expect(processMediaJob(queueJob, pollOptions)).rejects.toThrow('STORAGE_WRITE_FAILED');
        expect(ArtifactRepositoryImpl.softDeleteManyByIds).toHaveBeenCalledWith(['art_0']);
        expect(statusUpdates()).toContain('failed');
    });

    it('marks a job failed when processing fails without a cancellation', async () => {
        ffmpegService.extractFrames.mockRejectedValue(new Error('FFMPEG_FAILED'));

        await expect(processMediaJob(queueJob, pollOptions)).rejects.toThrow('FFMPEG_FAILED');
        expect(statusUpdates()).toEqual(['active', 'failed']);
    });
});
