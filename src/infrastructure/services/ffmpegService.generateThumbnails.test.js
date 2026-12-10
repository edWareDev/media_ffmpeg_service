import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Integration tests against a real FFmpeg binary. Set FFMPEG_PATH/FFPROBE_PATH to override.
const ffmpegBin = process.env.FFMPEG_PATH || 'ffmpeg';
const ffprobeBin = process.env.FFPROBE_PATH || 'ffprobe';
const hasFfmpeg = spawnSync(ffmpegBin, ['-version']).status === 0 && spawnSync(ffprobeBin, ['-version']).status === 0;

const md5 = (filePath) => createHash('md5').update(fs.readFileSync(filePath)).digest('hex');
const isAnimatedWebp = (filePath) => fs.readFileSync(filePath).includes('ANMF');
const imageSize = (filePath) => spawnSync(ffprobeBin, ['-v', 'error', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', filePath])
    .stdout.toString().trim();

describe.skipIf(!hasFfmpeg)('ffmpegService.generateThumbnails', () => {
    let workDir;
    let inputPath;
    let ffmpegService;

    beforeAll(async () => {
        workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbnails-'));
        process.env.TMP_DIR = workDir;
        process.env.FFMPEG_PATH = ffmpegBin;
        process.env.FFPROBE_PATH = ffprobeBin;
        inputPath = path.join(workDir, 'input.mp4');

        // testsrc changes every frame, so the thumbnail filter picks a different image per batch.
        const result = spawnSync(ffmpegBin, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=s=320x240:r=25:d=30', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', inputPath]);
        if (result.status !== 0) throw new Error(result.stderr.toString());

        ({ ffmpegService } = await import('./ffmpegService.js'));
    });

    afterAll(() => {
        if (workDir) fs.rmSync(workDir, { recursive: true, force: true });
    });

    it.each(['webp', 'png', 'jpeg'])('writes count distinct %s still images', async (format) => {
        const thumbnails = await ffmpegService.generateThumbnails(inputPath, { count: 5, width: 160, format });

        expect(thumbnails).toHaveLength(5);
        expect(thumbnails.every((thumbnail) => thumbnail.endsWith(`.${format}`))).toBe(true);
        expect(thumbnails.some(isAnimatedWebp)).toBe(false);
        expect(new Set(thumbnails.map(md5)).size).toBe(5);
        expect(imageSize(thumbnails[0])).toBe('160,120');
    });
});
