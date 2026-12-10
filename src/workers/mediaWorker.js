import fs from 'node:fs/promises';
import path from 'node:path';
import mime from 'mime-types';
import { Worker } from 'bullmq';
import { env } from '../../config/env.js';
import { mediaQueueName } from '../infrastructure/services/jobQueueService.js';
import { redisConnection } from '../infrastructure/services/redis.client.js';
import { storageService } from '../infrastructure/services/gridFsStorageService.js';
import { ffmpegService } from '../infrastructure/services/ffmpegService.js';
import { MediaRepositoryImpl } from '../domain/repositories/MediaRepositoryImpl.js';
import { ArtifactRepositoryImpl } from '../domain/repositories/ArtifactRepositoryImpl.js';
import { JobRepositoryImpl } from '../domain/repositories/JobRepositoryImpl.js';
import { getFreeTmpBytes, removeFileIfExists } from '../utils/fileSystem.js';
import { ERROR_CODES } from '../utils/error_codes.js';

const artifactTypeByJobType = {
    'audio.transcode': 'audio_transcoded',
    'audio.chunk': 'audio_chunk',
    'audio.normalize': 'audio_normalized',
    'audio.removeSilence': 'audio_silence_removed',
    'video.extractAudio': 'audio_extract',
    'video.transcode': 'video_transcoded',
    'video.compress': 'video_compressed',
    'video.split': 'video_segment',
    'video.extractFrames': 'frame',
    'video.detectScenes': 'scene_detection',
    'video.generateThumbnails': 'thumbnail'
};

const processors = {
    'media.extractMetadata': null,
    'audio.transcode': ffmpegService.transcodeAudio,
    'audio.chunk': ffmpegService.chunkAudio,
    'audio.normalize': ffmpegService.normalizeAudio,
    'audio.removeSilence': ffmpegService.removeSilence,
    'video.extractAudio': ffmpegService.extractAudioFromVideo,
    'video.transcode': ffmpegService.transcodeVideo,
    'video.compress': ffmpegService.compressVideo,
    'video.split': ffmpegService.splitVideo,
    'video.extractFrames': ffmpegService.extractFrames,
    'video.detectScenes': ffmpegService.detectScenes,
    'video.generateThumbnails': ffmpegService.generateThumbnails
};

const resolveJobSource = async ({ mediaId, sourceType = 'media', sourceId }) => {
    const media = await MediaRepositoryImpl.findById(mediaId);
    if (!media) throw new Error('MEDIA_NOT_FOUND');

    if (sourceType === 'artifact') {
        const artifact = await ArtifactRepositoryImpl.findById(sourceId);
        if (!artifact) throw new Error('ARTIFACT_NOT_FOUND');
        return {
            media,
            sourceType,
            sourceId,
            sourceFileId: artifact.storage.fileId,
            sourceFilename: artifact.filename,
            sourceSizeBytes: artifact.sizeBytes,
            sourceArtifact: artifact
        };
    }

    return {
        media,
        sourceType: 'media',
        sourceId: sourceId || mediaId,
        sourceFileId: media.storage.fileId,
        sourceFilename: media.filename,
        sourceSizeBytes: media.sizeBytes
    };
};

const normalizeOutput = (output) => typeof output === 'string'
    ? { path: output, metadata: {} }
    : { path: output.path, metadata: output.metadata || {} };

const createArtifactFromOutput = async ({ output, mediaId, jobId, type, index, sourceType, sourceId, context }) => {
    const normalizedOutput = normalizeOutput(output);
    const filename = path.basename(normalizedOutput.path);
    const mimeType = mime.lookup(normalizedOutput.path) || (type === 'scene_detection' ? 'application/json' : 'application/octet-stream');
    const upload = await storageService.uploadLocalFile(normalizedOutput.path, {
        filename,
        mimeType,
        source: 'ffmpeg',
        jobId,
        mediaId,
        artifactType: type
    });

    if (upload.error) throw new Error(upload.error);

    let metadata = {};
    if (type !== 'scene_detection') {
        try {
            metadata = await ffmpegService.probe(normalizedOutput.path, context);
        } catch {
            metadata = {};
        }
    }

    return ArtifactRepositoryImpl.create({
        mediaId,
        sourceType,
        sourceId,
        parentArtifactId: sourceType === 'artifact' ? sourceId : undefined,
        jobId,
        type,
        filename,
        mimeType: upload.mimeType,
        sizeBytes: upload.sizeBytes,
        storage: {
            provider: 'gridfs',
            fileId: upload.fileId
        },
        metadata: {
            ...metadata,
            ...normalizedOutput.metadata,
            index
        }
    });
};

// Polls the persisted job status and aborts the running FFmpeg step once the job is cancelled.
const watchCancellation = (jobId, controller, intervalMs) => {
    const timer = setInterval(async () => {
        try {
            const job = await JobRepositoryImpl.findById(jobId);
            if (job?.status === 'cancelled') controller.abort();
        } catch {
            // A transient read error must not fail the job; the next tick retries.
        }
    }, intervalMs);
    timer.unref?.();
    return () => clearInterval(timer);
};

const discardArtifacts = async (artifacts) => {
    if (artifacts.length === 0) return;
    await Promise.all(artifacts.map((artifact) => storageService.deleteFile(artifact.storage.fileId)));
    await ArtifactRepositoryImpl.softDeleteManyByIds(artifacts.map((artifact) => artifact.artifactId));
};

// The job keeps the downloaded source plus FFmpeg outputs (a transcode can match the source size)
// in TMP_DIR; the extra margin leaves room for concurrent uploads.
const TMP_SPACE_FACTOR = 3;

const assertTmpSpaceFor = async (sourceSizeBytes) => {
    if (!sourceSizeBytes) return;
    if (await getFreeTmpBytes() < sourceSizeBytes * TMP_SPACE_FACTOR) {
        throw new Error(ERROR_CODES.INSUFFICIENT_TMP_SPACE);
    }
};

// Cleanup must not change the job outcome: a leftover directory is logged instead of failing a finished job.
const removeWorkDir = async (workDir) => {
    if (!workDir) return;
    try {
        await fs.rm(workDir, { recursive: true, force: true });
    } catch (error) {
        console.warn(`No se pudo eliminar el directorio temporal ${workDir}: ${error.code || error.message}`);
    }
};

export const processMediaJob = async (queueJob, { cancelPollMs = env.JOB_CANCEL_POLL_MS } = {}) => {
    const { jobId, mediaId, sourceType = 'media', sourceId = mediaId, type, options } = queueJob.data;

    const persistedJob = await JobRepositoryImpl.findById(jobId);
    if (persistedJob?.status === 'cancelled') return { cancelled: true };

    const source = await resolveJobSource({ mediaId, sourceType, sourceId });
    const controller = new AbortController();
    const context = { signal: controller.signal };
    const stopWatching = watchCancellation(jobId, controller, cancelPollMs);
    const outputPaths = [];
    const artifacts = [];
    let downloaded;

    try {
        // Every FFmpeg output of this run lives here, so removing it also drops partial files of a killed process.
        context.workDir = await fs.mkdtemp(path.join(env.TMP_DIR, `${jobId}-`));

        await JobRepositoryImpl.updateActiveById(jobId, {
            status: 'active',
            startedAt: new Date(),
            progress: 5,
            currentStep: 'downloading_source'
        });

        await assertTmpSpaceFor(source.sourceSizeBytes);
        downloaded = await storageService.downloadToLocalFile(source.sourceFileId, source.sourceFilename);
        if (downloaded.error) throw new Error(downloaded.error);
        controller.signal.throwIfAborted();

        await JobRepositoryImpl.updateActiveById(jobId, { progress: 15, currentStep: 'probing_source' });
        const sourceMetadata = await ffmpegService.probe(downloaded.path, context);
        if (source.sourceType === 'media') {
            await MediaRepositoryImpl.updateById(mediaId, {
                mediaType: sourceMetadata.mediaType,
                metadata: sourceMetadata
            });
        }

        if (type === 'media.extractMetadata') {
            await JobRepositoryImpl.updateActiveById(jobId, {
                status: 'completed',
                progress: 100,
                currentStep: 'completed',
                completedAt: new Date(),
                result: {
                    metadataUpdated: true
                }
            });
            return { metadataUpdated: true };
        }

        await JobRepositoryImpl.updateActiveById(jobId, { progress: 20, currentStep: 'processing_ffmpeg' });
        const processor = processors[type];
        const generated = await processor(downloaded.path, options, context);
        outputPaths.push(...generated);

        await JobRepositoryImpl.updateActiveById(jobId, { progress: 75, currentStep: 'saving_artifacts' });
        const artifactType = artifactTypeByJobType[type];
        for (const [index, output] of outputPaths.entries()) {
            controller.signal.throwIfAborted();
            artifacts.push(await createArtifactFromOutput({
                output,
                mediaId,
                jobId,
                type: artifactType,
                index,
                sourceType: source.sourceType,
                sourceId: source.sourceId,
                context
            }));
        }
        controller.signal.throwIfAborted();

        // A null result means the job was cancelled after the last poll: undo this run's artifacts.
        const completed = await JobRepositoryImpl.updateActiveById(jobId, {
            status: 'completed',
            progress: 100,
            currentStep: 'completed',
            completedAt: new Date(),
            result: {
                artifactCount: artifacts.length,
                artifactType
            }
        });
        if (!completed) {
            await discardArtifacts(artifacts);
            return { cancelled: true };
        }

        return { artifactCount: artifacts.length };
    } catch (error) {
        if (controller.signal.aborted) {
            await discardArtifacts(artifacts);
            return { cancelled: true };
        }

        await JobRepositoryImpl.updateActiveById(jobId, {
            status: 'failed',
            failedAt: new Date(),
            currentStep: 'failed',
            error: {
                message: 'No se pudo procesar el archivo.',
                code: error.message
            }
        });
        throw error;
    } finally {
        stopWatching();
        await removeFileIfExists(downloaded?.path);
        await removeWorkDir(context.workDir);
    }
};

export const startMediaWorker = () => new Worker(
    mediaQueueName,
    (queueJob) => processMediaJob(queueJob),
    { connection: redisConnection }
);
