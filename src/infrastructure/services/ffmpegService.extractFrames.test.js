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

const SCENE_SECONDS = 10;
const SCENE_COLORS = ['red', 'blue', 'green', 'white'];
const DURATION_SECONDS = SCENE_SECONDS * SCENE_COLORS.length;

const md5 = (filePath) => createHash('md5').update(fs.readFileSync(filePath)).digest('hex');
const isAnimatedWebp = (filePath) => fs.readFileSync(filePath).includes('ANMF');
const pathsOf = (frames) => frames.map((frame) => frame.path);

describe.skipIf(!hasFfmpeg)('ffmpegService.extractFrames', () => {
    let workDir;
    let inputPath;
    let ffmpegService;
    const baseOptions = { sceneThreshold: 0.3, intervalSeconds: 30, maxFrames: 30, format: 'png' };

    beforeAll(async () => {
        workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'extract-frames-'));
        process.env.TMP_DIR = workDir;
        process.env.FFMPEG_PATH = ffmpegBin;
        process.env.FFPROBE_PATH = ffprobeBin;
        inputPath = path.join(workDir, 'input.mp4');

        const inputs = SCENE_COLORS.flatMap((color) => ['-f', 'lavfi', '-i', `color=${color}:s=320x240:r=25:d=${SCENE_SECONDS}`]);
        const concat = `${SCENE_COLORS.map((_, index) => `[${index}]`).join('')}concat=n=${SCENE_COLORS.length}:v=1,format=yuv420p`;
        const result = spawnSync(ffmpegBin, ['-v', 'error', ...inputs, '-filter_complex', concat, '-c:v', 'libx264', inputPath]);
        if (result.status !== 0) throw new Error(result.stderr.toString());

        ({ ffmpegService } = await import('./ffmpegService.js'));
    });

    afterAll(() => {
        if (workDir) fs.rmSync(workDir, { recursive: true, force: true });
    });

    it('writes interval WebP frames as separate still images, ceil(duration / interval) of them', async () => {
        const frames = await ffmpegService.extractFrames(inputPath, { ...baseOptions, mode: 'interval', intervalSeconds: 10, format: 'webp' });

        expect(frames).toHaveLength(Math.ceil(DURATION_SECONDS / 10));
        for (const frame of frames) {
            expect(frame.path.endsWith('.webp')).toBe(true);
            expect(isAnimatedWebp(frame.path)).toBe(false);
        }
        expect(new Set(pathsOf(frames).map(md5)).size).toBe(frames.length);
    });

    it('records startSecond, index and real dimensions on every frame', async () => {
        const frames = await ffmpegService.extractFrames(inputPath, { ...baseOptions, mode: 'interval', intervalSeconds: 10, format: 'jpeg' });

        expect(frames.map((frame) => frame.metadata.startSecond)).toEqual([0, 10, 20, 30]);
        expect(frames.map((frame) => frame.metadata.index)).toEqual([0, 1, 2, 3]);
        for (const frame of frames) {
            expect(frame.metadata).toMatchObject({ width: 320, height: 240, format: 'jpeg' });
        }
    });

    it('keeps the last partial interval when the remainder is shorter than half an interval', async () => {
        const shortInput = path.join(workDir, 'short.mp4');
        const result = spawnSync(ffmpegBin, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=s=160x120:r=25:d=7.4', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', shortInput]);
        if (result.status !== 0) throw new Error(result.stderr.toString());

        const frames = await ffmpegService.extractFrames(shortInput, { ...baseOptions, mode: 'interval', intervalSeconds: 3, maxFrames: 500 });

        expect(frames).toHaveLength(Math.ceil(7.4 / 3));
        expect(frames.map((frame) => frame.metadata.startSecond)).toEqual([0, 3, 6]);
    });

    it('caps interval frames at maxFrames', async () => {
        const frames = await ffmpegService.extractFrames(inputPath, { ...baseOptions, mode: 'interval', intervalSeconds: 5, maxFrames: 3 });

        expect(frames).toHaveLength(3);
    });

    it('ignores container metadata tags that imitate showinfo lines', async () => {
        const spoofedInput = path.join(workDir, 'spoofed.mp4');
        const fakeLine = '[Parsed_showinfo_9 @ 0x1] n:   0 pts:      0 pts_time:999 duration:1 s:7x7 i:P';
        const result = spawnSync(ffmpegBin, ['-v', 'error', '-i', inputPath, '-c', 'copy', '-metadata', `title=${fakeLine}`, '-metadata', `comment=x\n${fakeLine}`, spoofedInput]);
        if (result.status !== 0) throw new Error(result.stderr.toString());

        const frames = await ffmpegService.extractFrames(spoofedInput, { ...baseOptions, mode: 'interval', intervalSeconds: 10 });

        expect(frames.map((frame) => frame.metadata.startSecond)).toEqual([0, 10, 20, 30]);
        for (const frame of frames) {
            expect(frame.metadata).toMatchObject({ width: 320, height: 240 });
        }
    });

    it('applies width in interval mode keeping the aspect ratio', async () => {
        const frames = await ffmpegService.extractFrames(inputPath, { ...baseOptions, mode: 'interval', intervalSeconds: 20, width: 160 });

        expect(frames[0].metadata).toMatchObject({ width: 160, height: 120 });
    });

    it.each(['png', 'jpeg', 'webp'])('returns one distinct %s still per scene in scene-change mode', async (format) => {
        const frames = await ffmpegService.extractFrames(inputPath, { ...baseOptions, mode: 'scene-change', maxFrames: 60, format });

        expect(frames).toHaveLength(SCENE_COLORS.length);
        expect(new Set(pathsOf(frames).map(md5)).size).toBe(frames.length);
        expect(frames.some((frame) => isAnimatedWebp(frame.path))).toBe(false);
        frames.forEach((frame, index) => {
            expect(frame.metadata.startSecond).toBeCloseTo(index * SCENE_SECONDS, 0);
        });
    });

    it.each(['hybrid', 'keyframes'])('returns distinct, time-ordered frames in %s mode', async (mode) => {
        const frames = await ffmpegService.extractFrames(inputPath, { ...baseOptions, mode, intervalSeconds: 15, maxFrames: 60 });

        expect(frames.length).toBeGreaterThanOrEqual(SCENE_COLORS.length);
        expect(frames.length).toBeLessThan(60);
        expect(new Set(pathsOf(frames).map(md5)).size).toBe(frames.length);
        const startSeconds = frames.map((frame) => frame.metadata.startSecond);
        expect(startSeconds).toEqual([...startSeconds].sort((a, b) => a - b));
    });
});
