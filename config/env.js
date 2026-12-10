import ffmpegPath from 'ffmpeg-static';
import ffprobeStatic from 'ffprobe-static';
import path from 'node:path';

const numberFromEnv = (value, fallback) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
};

// For settings where zero or a negative value would be dangerous (e.g. deleting every temp file).
export const positiveNumberFromEnv = (value, fallback) => {
    const parsed = Number(value);
    return value !== undefined && value !== '' && Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

const MIN_API_KEY_LENGTH = 32;

// API_KEYS holds comma-separated keys so a new key can be added before the old one is removed.
export const parseApiKeys = (value) => {
    const keys = (value || '').split(',').map((key) => key.trim()).filter(Boolean);
    if (keys.some((key) => key.length < MIN_API_KEY_LENGTH)) {
        throw new Error(`API_KEYS must contain keys of at least ${MIN_API_KEY_LENGTH} characters.`);
    }
    return keys;
};

export const env = {
    NODE_ENV: process.env.NODE_ENV || 'development',
    API_PORT: numberFromEnv(process.env.API_PORT, 3000),
    MONGODB_CNX_STR: process.env.MONGODB_CNX_STR || 'mongodb://localhost:27017/media_ffmpeg_service',
    REDIS_HOST: process.env.REDIS_HOST || 'localhost',
    REDIS_PORT: numberFromEnv(process.env.REDIS_PORT, 6379),
    REDIS_PASSWORD: process.env.REDIS_PASSWORD || undefined,
    MAX_UPLOAD_MB: numberFromEnv(process.env.MAX_UPLOAD_MB, 1024),
    API_KEYS: parseApiKeys(process.env.API_KEYS),
    JOB_CANCEL_POLL_MS: numberFromEnv(process.env.JOB_CANCEL_POLL_MS, 2000),
    TMP_DIR: path.resolve(process.env.TMP_DIR || 'tmp'),
    TMP_CLEANUP_MAX_AGE_HOURS: positiveNumberFromEnv(process.env.TMP_CLEANUP_MAX_AGE_HOURS, 6),
    PUBLIC_BASE_URL: process.env.PUBLIC_BASE_URL || `http://localhost:${numberFromEnv(process.env.API_PORT, 3000)}`,
    FFMPEG_PATH: process.env.FFMPEG_PATH || ffmpegPath,
    FFPROBE_PATH: process.env.FFPROBE_PATH || ffprobeStatic.path
};
