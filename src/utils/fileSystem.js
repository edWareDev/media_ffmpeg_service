import fs from 'node:fs/promises';
import path from 'node:path';
import { env } from '../../config/env.js';

export const ensureTmpDir = async () => {
    await fs.mkdir(env.TMP_DIR, { recursive: true });
};

export const tmpPath = (filename) => path.join(env.TMP_DIR, filename);

export const removeFileIfExists = async (filePath) => {
    if (!filePath) return;

    try {
        await fs.unlink(filePath);
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }
};

// Marks TMP_DIR as owned by this service. Stale-file cleanup only runs in a directory carrying it,
// so pointing TMP_DIR at a shared directory (e.g. /tmp) can never delete other programs' files.
export const TMP_DIR_MARKER = '.media-ffmpeg-service-tmp';

export const getFreeTmpBytes = async () => {
    const stats = await fs.statfs(env.TMP_DIR);
    return stats.bavail * stats.bsize;
};

// TMP_DIR lives on a persistent volume, so files left by a crash survive restarts.
// Entries older than maxAgeMs are removed; younger ones may belong to another running instance.
export const cleanStaleTmpEntries = async ({ dir = env.TMP_DIR, maxAgeMs, now = Date.now() }) => {
    const entries = await fs.readdir(dir);

    if (!entries.includes(TMP_DIR_MARKER)) {
        if (entries.length > 0) return { owned: false, removed: 0, failed: 0 };
        await fs.writeFile(path.join(dir, TMP_DIR_MARKER), '');
        return { owned: true, removed: 0, failed: 0 };
    }

    let removed = 0;
    let failed = 0;
    for (const entry of entries) {
        if (entry === TMP_DIR_MARKER) continue;
        const target = path.join(dir, entry);
        try {
            const stats = await fs.lstat(target);
            if (now - stats.mtimeMs < maxAgeMs) continue;
            await fs.rm(target, { recursive: true, force: true });
            removed += 1;
        } catch (error) {
            // Another process may remove an entry between readdir and lstat; that is not a failure.
            if (error.code === 'ENOENT') continue;
            // Cleanup is housekeeping: one undeletable entry must not stop the others or the service.
            failed += 1;
            console.warn(`No se pudo limpiar ${target}: ${error.code || error.message}`);
        }
    }

    return { owned: true, removed, failed };
};
