import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanStaleTmpEntries, TMP_DIR_MARKER } from './fileSystem.js';

const HOUR_MS = 60 * 60 * 1000;

const touch = (target, ageMs, { dir = false } = {}) => {
    if (dir) {
        fs.mkdirSync(target);
        fs.writeFileSync(path.join(target, 'partial.png'), 'x');
    } else {
        fs.writeFileSync(target, 'x');
    }
    const time = new Date(Date.now() - ageMs);
    fs.utimesSync(target, time, time);
};

describe('cleanStaleTmpEntries', () => {
    let dir;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmp-cleanup-'));
    });

    afterEach(() => {
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('claims an empty directory by writing the ownership marker', async () => {
        const result = await cleanStaleTmpEntries({ dir, maxAgeMs: HOUR_MS });

        expect(result).toEqual({ owned: true, removed: 0, failed: 0 });
        expect(fs.readdirSync(dir)).toEqual([TMP_DIR_MARKER]);
    });

    it('removes stale files and job directories but keeps recent entries and the marker', async () => {
        fs.writeFileSync(path.join(dir, TMP_DIR_MARKER), '');
        touch(path.join(dir, 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4'), 7 * HOUR_MS);
        touch(path.join(dir, 'job_abc-123456'), 7 * HOUR_MS, { dir: true });
        touch(path.join(dir, 'recent-upload'), 5 * 60 * 1000);

        const result = await cleanStaleTmpEntries({ dir, maxAgeMs: 6 * HOUR_MS });

        expect(result).toEqual({ owned: true, removed: 2, failed: 0 });
        expect(fs.readdirSync(dir).sort()).toEqual([TMP_DIR_MARKER, 'recent-upload'].sort());
    });

    it('skips entries that disappear while cleaning instead of failing', async () => {
        fs.writeFileSync(path.join(dir, TMP_DIR_MARKER), '');
        touch(path.join(dir, 'vanishing'), 7 * HOUR_MS);
        touch(path.join(dir, 'stale'), 7 * HOUR_MS);
        const realLstat = fs.promises.lstat;
        const lstatSpy = vi.spyOn(fs.promises, 'lstat').mockImplementation(async (target) => {
            if (target.endsWith('vanishing')) fs.rmSync(target);
            return realLstat(target);
        });

        try {
            const result = await cleanStaleTmpEntries({ dir, maxAgeMs: HOUR_MS });

            expect(result).toEqual({ owned: true, removed: 1, failed: 0 });
            expect(fs.readdirSync(dir)).toEqual([TMP_DIR_MARKER]);
        } finally {
            lstatSpy.mockRestore();
        }
    });

    it('keeps cleaning and reports entries it cannot remove instead of failing', async () => {
        fs.writeFileSync(path.join(dir, TMP_DIR_MARKER), '');
        touch(path.join(dir, 'locked'), 7 * HOUR_MS);
        touch(path.join(dir, 'stale'), 7 * HOUR_MS);
        const realRm = fs.promises.rm;
        const rmSpy = vi.spyOn(fs.promises, 'rm').mockImplementation(async (target, options) => {
            if (target.endsWith('locked')) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
            return realRm(target, options);
        });
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

        try {
            const result = await cleanStaleTmpEntries({ dir, maxAgeMs: HOUR_MS });

            expect(result).toEqual({ owned: true, removed: 1, failed: 1 });
            expect(fs.readdirSync(dir).sort()).toEqual([TMP_DIR_MARKER, 'locked'].sort());
            expect(JSON.stringify(warnSpy.mock.calls)).toContain('EBUSY');
        } finally {
            rmSpy.mockRestore();
            warnSpy.mockRestore();
        }
    });

    it('never deletes anything from a non-empty directory it does not own', async () => {
        touch(path.join(dir, 'someone-elses-file'), 30 * 24 * HOUR_MS);

        const result = await cleanStaleTmpEntries({ dir, maxAgeMs: HOUR_MS });

        expect(result).toEqual({ owned: false, removed: 0, failed: 0 });
        expect(fs.readdirSync(dir)).toEqual(['someone-elses-file']);
    });
});
