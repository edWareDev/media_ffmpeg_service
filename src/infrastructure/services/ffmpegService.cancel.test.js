import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Integration test against a real FFmpeg binary. Set FFMPEG_PATH/FFPROBE_PATH to override.
const ffmpegBin = process.env.FFMPEG_PATH || 'ffmpeg';
const ffprobeBin = process.env.FFPROBE_PATH || 'ffprobe';
const hasFfmpeg = spawnSync(ffmpegBin, ['-version']).status === 0 && spawnSync(ffprobeBin, ['-version']).status === 0;

describe.skipIf(!hasFfmpeg)('ffmpegService cancellation', () => {
    let workDir;
    let inputPath;
    let ffmpegService;
    const workDir0 = () => workDir;

    beforeAll(async () => {
        workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffmpeg-cancel-'));
        process.env.TMP_DIR = workDir;
        process.env.FFMPEG_PATH = ffmpegBin;
        process.env.FFPROBE_PATH = ffprobeBin;
        inputPath = path.join(workDir, 'input.mp4');

        const result = spawnSync(ffmpegBin, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=30:d=120', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', inputPath]);
        if (result.status !== 0) throw new Error(result.stderr.toString());

        ({ ffmpegService } = await import('./ffmpegService.js'));
    }, 120000);

    afterAll(() => {
        if (workDir) fs.rmSync(workDir, { recursive: true, force: true });
    });

    it('kills the running FFmpeg process when the signal aborts', async () => {
        const controller = new AbortController();
        const startedAt = Date.now();
        const running = ffmpegService.compressVideo(inputPath, { crf: 18, preset: 'veryslow' }, { signal: controller.signal });
        setTimeout(() => controller.abort(), 300);

        await expect(running).rejects.toMatchObject({ name: 'AbortError' });
        expect(Date.now() - startedAt).toBeLessThan(5000);
    });

    it('writes every output inside the job working directory when one is given', async () => {
        const workDir = fs.mkdtempSync(path.join(workDir0(), 'job-'));
        const frames = await ffmpegService.extractFrames(inputPath, { mode: 'interval', intervalSeconds: 60, maxFrames: 2, format: 'png' }, { workDir });
        const thumbnails = await ffmpegService.generateThumbnails(inputPath, { count: 2, width: 160, format: 'png' }, { workDir });

        for (const output of [...frames.map((frame) => frame.path), ...thumbnails]) {
            expect(path.dirname(output)).toBe(workDir);
        }
        expect(fs.readdirSync(workDir0()).filter((file) => file.endsWith('.png'))).toEqual([]);
    });

    it('does not start FFmpeg when the signal is already aborted', async () => {
        const controller = new AbortController();
        controller.abort();

        await expect(ffmpegService.extractFrames(inputPath, { mode: 'interval', intervalSeconds: 10, maxFrames: 5, format: 'png' }, { signal: controller.signal }))
            .rejects.toMatchObject({ name: 'AbortError' });
        expect(fs.readdirSync(workDir).filter((file) => file.endsWith('.png'))).toHaveLength(0);
    });
});
