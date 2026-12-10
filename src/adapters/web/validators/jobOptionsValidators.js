import { extractMetadataSchema } from './mediaValidators.js';
import {
    audioChunkSchema,
    audioNormalizeSchema,
    audioRemoveSilenceSchema,
    audioTranscodeSchema
} from './audioValidators.js';
import {
    videoCompressSchema,
    videoDetectScenesSchema,
    videoExtractAudioSchema,
    videoExtractFramesSchema,
    videoGenerateThumbnailsSchema,
    videoSplitSchema,
    videoTranscodeSchema
} from './videoValidators.js';

// Options reach FFmpeg arguments and filter graphs, so every job type must be validated
// against its own schema regardless of the endpoint that created or retried the job.
export const jobOptionsSchemaByType = {
    'media.extractMetadata': extractMetadataSchema,
    'audio.transcode': audioTranscodeSchema,
    'audio.chunk': audioChunkSchema,
    'audio.normalize': audioNormalizeSchema,
    'audio.removeSilence': audioRemoveSilenceSchema,
    'video.extractAudio': videoExtractAudioSchema,
    'video.transcode': videoTranscodeSchema,
    'video.compress': videoCompressSchema,
    'video.split': videoSplitSchema,
    'video.extractFrames': videoExtractFramesSchema,
    'video.detectScenes': videoDetectScenesSchema,
    'video.generateThumbnails': videoGenerateThumbnailsSchema
};
