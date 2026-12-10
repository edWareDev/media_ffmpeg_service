import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs/promises';
import { nanoid } from 'nanoid';
import { env } from '../../../config/env.js';
import { tmpPath } from '../../utils/fileSystem.js';

// Aborting `signal` kills the child with SIGKILL so cancelled jobs release CPU immediately.
const runProcess = (command, args, { signal } = {}) => new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true, signal, killSignal: 'SIGKILL' });
    let stderr = '';
    let stdout = '';

    child.stdout.on('data', (chunk) => {
        stdout += chunk.toString();
    });

    child.stderr.on('data', (chunk) => {
        stderr += chunk.toString();
    });

    child.on('error', reject);
    child.on('close', (code) => {
        if (code === 0) {
            resolve({ stdout, stderr });
            return;
        }

        reject(new Error(stderr || `Process exited with code ${code}`));
    });
});

// Outputs go to the job working directory when the worker provides one, so it can remove
// everything FFmpeg wrote (including partial files of a killed run) by deleting that directory.
const outputDir = (context) => context.workDir || env.TMP_DIR;
const outputFile = (context, filename) => (context.workDir ? path.join(context.workDir, filename) : tmpPath(filename));
const outputPath = (context, extension) => outputFile(context, `${nanoid()}.${extension}`);

const extensionFromFormat = (format, fallback) => (format || fallback).replace('.', '');

const encoderByCodec = {
    opus: 'libopus',
    vorbis: 'libvorbis',
    mp3: 'libmp3lame',
    aac: 'aac',
    flac: 'flac',
    pcm_s16le: 'pcm_s16le'
};

const defaultEncoderByFormat = {
    ogg: 'libopus',
    mp3: 'libmp3lame',
    m4a: 'aac',
    flac: 'flac',
    wav: 'pcm_s16le'
};

const extensionByEncoder = {
    libopus: 'ogg',
    opus: 'ogg',
    libvorbis: 'ogg',
    vorbis: 'ogg',
    libmp3lame: 'mp3',
    mp3: 'mp3',
    aac: 'm4a',
    flac: 'flac',
    pcm_s16le: 'wav'
};

const opusSampleRates = new Set([48000, 24000, 16000, 12000, 8000]);

const extensionByContainer = {
    ogg: 'ogg',
    wav: 'wav',
    wave: 'wav',
    mp3: 'mp3',
    flac: 'flac',
    mov: 'm4a',
    mp4: 'm4a',
    m4a: 'm4a'
};

const extensionByCodec = {
    opus: 'ogg',
    vorbis: 'ogg',
    mp3: 'mp3',
    aac: 'm4a',
    flac: 'flac',
    pcm_s16le: 'wav'
};

const bitrateFromBps = (value) => {
    if (!value) return undefined;
    const kbps = Math.max(1, Math.round(Number(value) / 1000));
    return Number.isFinite(kbps) ? `${kbps}k` : undefined;
};

const isOpusEncoder = (codec) => ['libopus', 'opus'].includes(codec);

const resolveAudioSampleRate = (codec, requestedSampleRate, sourceSampleRate) => {
    if (requestedSampleRate) return requestedSampleRate;
    if (isOpusEncoder(codec) && sourceSampleRate && !opusSampleRates.has(sourceSampleRate)) return 48000;
    return sourceSampleRate;
};

const hasExplicitAudioEncoding = (options) => Boolean(
    options.codec ||
    options.bitrate ||
    options.bitrate === null ||
    options.channels ||
    options.sampleRate
);

const resolveAudioOutputSettings = (sourceMetadata, options, fallbackFormat = 'ogg') => {
    const sourceContainer = sourceMetadata.container?.split(',')[0];
    const sourceAudioCodec = sourceMetadata.audioCodec || (sourceMetadata.mediaType === 'audio' ? sourceMetadata.codec : undefined);
    const requestedFormat = options.targetFormat ? extensionFromFormat(options.targetFormat) : undefined;
    const format = extensionFromFormat(
        requestedFormat,
        extensionByEncoder[options.codec] || extensionByCodec[sourceAudioCodec] || extensionByContainer[sourceContainer] || fallbackFormat
    );
    const codec = options.codec || (requestedFormat ? defaultEncoderByFormat[format] : encoderByCodec[sourceAudioCodec]);

    return {
        format,
        codec,
        bitrate: options.bitrate === null ? undefined : options.bitrate || bitrateFromBps(sourceMetadata.bitrate),
        channels: options.channels || sourceMetadata.channels,
        sampleRate: resolveAudioSampleRate(codec, options.sampleRate, sourceMetadata.sampleRate),
        canCopyAudio: !requestedFormat && !hasExplicitAudioEncoding(options)
    };
};

const appendAudioOutputArgs = (args, outputSettings, { allowCopy = false } = {}) => {
    if (allowCopy && outputSettings.canCopyAudio) {
        args.push('-c:a', 'copy');
        return;
    }

    if (outputSettings.codec) args.push('-c:a', outputSettings.codec);
    if (outputSettings.bitrate) args.push('-b:a', outputSettings.bitrate);
    if (outputSettings.channels) args.push('-ac', String(outputSettings.channels));
    if (outputSettings.sampleRate) args.push('-ar', String(outputSettings.sampleRate));
};

const probeInput = async (inputPath, context = {}) => {
    const { stdout } = await runProcess(env.FFPROBE_PATH, [
        '-v',
        'error',
        '-print_format',
        'json',
        '-show_format',
        '-show_streams',
        inputPath
    ], context);

    const data = JSON.parse(stdout);
    const videoStream = data.streams?.find((stream) => stream.codec_type === 'video');
    const audioStream = data.streams?.find((stream) => stream.codec_type === 'audio');
    const selectedStream = videoStream || audioStream || data.streams?.[0];

    return {
        mediaType: videoStream ? 'video' : audioStream ? 'audio' : 'unknown',
        durationSeconds: Number(data.format?.duration) || undefined,
        codec: selectedStream?.codec_name,
        container: data.format?.format_name,
        width: videoStream?.width,
        height: videoStream?.height,
        audioCodec: audioStream?.codec_name,
        channels: audioStream?.channels,
        sampleRate: audioStream?.sample_rate ? Number(audioStream.sample_rate) : undefined,
        bitrate: data.format?.bit_rate ? Number(data.format.bit_rate) : undefined
    };
};

const imageEncoderByFormat = {
    png: 'png',
    jpeg: 'mjpeg',
    jpg: 'mjpeg',
    webp: 'libwebp'
};

// Selection filters run with -fps_mode vfr so dropped frames are not re-duplicated to keep a constant rate.
const frameSelectionFilter = ({ mode, intervalSeconds, sceneThreshold }) => {
    // eof_action=pass keeps the trailing partial interval, giving ceil(duration / intervalSeconds) frames.
    if (mode === 'interval') return `fps=1/${intervalSeconds}:eof_action=pass`;
    if (mode === 'scene-change') return `select='eq(n,0)+gt(scene,${sceneThreshold})'`;
    if (mode === 'hybrid') {
        return `select='isnan(prev_selected_t)+gt(scene,${sceneThreshold})+gte(t-prev_selected_t,${intervalSeconds})'`;
    }
    return undefined;
};

// showinfo logs each emitted frame in output order: "[Parsed_showinfo_2 @ 0x..] n: 0 pts: 0 pts_time:12.4 ... s:1280x720 ...".
// Anchoring at line start ignores container tags echoed in the input dump, which FFmpeg always indents.
const showinfoFrameLine = /^\[Parsed_showinfo_\d+ @ [^\]]+\] n:\s*\d+ .*?\bpts_time:(-?[\d.]+(?:e[-+]?\d+)?) .*?\bs:(\d+)x(\d+)/;

const parseShowinfoFrames = (stderr) => stderr
    .split(/\r?\n/)
    .map((line) => line.match(showinfoFrameLine))
    .filter(Boolean)
    .map(([, startSecond, width, height]) => ({
        startSecond: Number(startSecond),
        width: Number(width),
        height: Number(height)
    }));

export const ffmpegService = {
    async probe(inputPath, context = {}) {
        return probeInput(inputPath, context);
    },

    async transcodeAudio(inputPath, options, context = {}) {
        const sourceMetadata = await probeInput(inputPath, context);
        const outputSettings = resolveAudioOutputSettings(sourceMetadata, options);
        const target = outputPath(context, outputSettings.format);
        const args = ['-y', '-i', inputPath];
        appendAudioOutputArgs(args, outputSettings, { allowCopy: true });
        args.push(target);
        await runProcess(env.FFMPEG_PATH, args, context);
        return [target];
    },

    async chunkAudio(inputPath, options, context = {}) {
        const sourceMetadata = await probeInput(inputPath, context);
        const outputSettings = resolveAudioOutputSettings(sourceMetadata, options);
        const duration = sourceMetadata.durationSeconds;
        const stepSeconds = options.chunkDurationSeconds - options.overlapSeconds;
        const outputPaths = [];

        if (!duration || stepSeconds <= 0) {
            throw new Error('INVALID_CHUNK_OPTIONS');
        }

        for (let startSecond = 0, index = 0; startSecond < duration; startSecond += stepSeconds, index += 1) {
            const target = outputFile(context, `${nanoid()}-${String(index).padStart(3, '0')}.${outputSettings.format}`);
            const args = [
                '-y',
                '-ss',
                String(startSecond),
                '-i',
                inputPath,
                '-t',
                String(Math.min(options.chunkDurationSeconds, duration - startSecond))
            ];

            if (!options.preserveTimestamps) args.push('-avoid_negative_ts', 'make_zero');
            appendAudioOutputArgs(args, outputSettings, { allowCopy: true });
            args.push(target);

            await runProcess(env.FFMPEG_PATH, args, context);
            outputPaths.push({
                path: target,
                metadata: {
                    startSecond,
                    endSecond: Math.min(startSecond + options.chunkDurationSeconds, duration),
                    durationSeconds: Math.min(options.chunkDurationSeconds, duration - startSecond),
                    overlapSeconds: options.overlapSeconds
                }
            });
        }

        return outputPaths;
    },

    async normalizeAudio(inputPath, options, context = {}) {
        const sourceMetadata = await probeInput(inputPath, context);
        const outputSettings = resolveAudioOutputSettings(sourceMetadata, options);
        const target = outputPath(context, outputSettings.format);
        const args = [
            '-y',
            '-i',
            inputPath,
            '-af',
            `loudnorm=I=${options.loudnessTarget}:TP=${options.truePeak}:LRA=${options.lra}`
        ];
        appendAudioOutputArgs(args, outputSettings);
        args.push(target);
        await runProcess(env.FFMPEG_PATH, args, context);
        return [target];
    },

    async removeSilence(inputPath, options, context = {}) {
        const sourceMetadata = await probeInput(inputPath, context);
        const outputSettings = resolveAudioOutputSettings(sourceMetadata, options);
        const target = outputPath(context, outputSettings.format);
        const startDuration = options.minSilenceDurationMs / 1000;
        const args = [
            '-y',
            '-i',
            inputPath,
            '-af',
            `silenceremove=start_periods=1:start_duration=${startDuration}:start_threshold=${options.silenceThresholdDb}dB:stop_periods=-1:stop_duration=${startDuration}:stop_threshold=${options.silenceThresholdDb}dB`
        ];
        appendAudioOutputArgs(args, outputSettings);
        args.push(target);
        await runProcess(env.FFMPEG_PATH, args, context);
        return [target];
    },

    async extractAudioFromVideo(inputPath, options, context = {}) {
        const sourceMetadata = await probeInput(inputPath, context);
        const outputSettings = resolveAudioOutputSettings(sourceMetadata, options, 'm4a');
        const target = outputPath(context, outputSettings.format);
        const args = ['-y', '-i', inputPath, '-vn'];
        appendAudioOutputArgs(args, outputSettings, { allowCopy: true });
        args.push(target);
        await runProcess(env.FFMPEG_PATH, args, context);
        return [target];
    },

    async transcodeVideo(inputPath, options, context = {}) {
        const container = extensionFromFormat(options.container, 'mp4');
        const target = outputPath(context, container);
        const args = ['-y', '-i', inputPath, '-c:v', options.videoCodec || 'libx264', '-c:a', options.audioCodec || 'aac'];
        if (options.crf) args.push('-crf', String(options.crf));
        if (options.preset) args.push('-preset', options.preset);
        if (options.fps) args.push('-r', String(options.fps));
        args.push(target);
        await runProcess(env.FFMPEG_PATH, args, context);
        return [target];
    },

    async compressVideo(inputPath, options, context = {}) {
        const target = outputPath(context, 'mp4');
        const vf = options.maxWidth && options.maxHeight
            ? `scale='min(${options.maxWidth},iw)':-2`
            : 'scale=iw:ih';
        const args = ['-y', '-i', inputPath, '-vf', vf, '-c:v', 'libx264', '-crf', String(options.crf), '-preset', options.preset];
        if (options.audioBitrate) args.push('-b:a', options.audioBitrate);
        args.push(target);
        await runProcess(env.FFMPEG_PATH, args, context);
        return [target];
    },

    async splitVideo(inputPath, options, context = {}) {
        const pattern = outputFile(context, `${nanoid()}-%03d.mp4`);
        await runProcess(env.FFMPEG_PATH, [
            '-y',
            '-i',
            inputPath,
            '-f',
            'segment',
            '-segment_time',
            String(options.segmentDurationSeconds),
            '-reset_timestamps',
            '1',
            pattern
        ], context);
        return fs.readdir(outputDir(context)).then((files) => files
            .filter((file) => file.startsWith(pattern.split(/[\\/]/).pop().split('%03d')[0]))
            .sort()
            .map((file) => outputFile(context, file)));
    },

    async extractFrames(inputPath, options, context = {}) {
        const format = extensionFromFormat(options.format, 'png');
        const prefix = `${nanoid()}-`;
        const pattern = outputFile(context, `${prefix}%03d.${format}`);
        const filters = [frameSelectionFilter(options), options.width && `scale=${options.width}:-2`, 'showinfo'].filter(Boolean);
        const args = ['-y', '-nostats'];
        if (options.mode === 'keyframes') args.push('-skip_frame', 'nokey');
        args.push('-i', inputPath, '-an', '-vf', filters.join(','), '-fps_mode', 'vfr');
        if (options.maxFrames) args.push('-frames:v', String(options.maxFrames));
        // image2 writes one still per frame; letting FFmpeg guess from ".webp" selects the animated WebP muxer.
        args.push('-f', 'image2', '-c:v', imageEncoderByFormat[format], pattern);

        const { stderr } = await runProcess(env.FFMPEG_PATH, args, context);
        const frameInfo = parseShowinfoFrames(stderr);
        const files = (await fs.readdir(outputDir(context))).filter((file) => file.startsWith(prefix)).sort();

        return files.map((file, index) => ({
            path: outputFile(context, file),
            // Omit unknown values so they do not overwrite the dimensions probed by the worker.
            metadata: Object.fromEntries(Object.entries({
                format,
                index,
                ...frameInfo[index]
            }).filter(([, value]) => value !== undefined))
        }));
    },

    async detectScenes(inputPath, options, context = {}) {
        const { stderr } = await runProcess(env.FFMPEG_PATH, [
            '-i',
            inputPath,
            '-filter:v',
            `select='gt(scene,${options.sceneThreshold})',showinfo`,
            '-f',
            'null',
            '-'
        ], context);
        const scenes = [...stderr.matchAll(/pts_time:([0-9.]+)/g)].map((match, index) => ({
            index,
            startSecond: Number(match[1])
        }));
        const target = outputPath(context, 'json');
        await fs.writeFile(target, JSON.stringify({ scenes }, null, 2));
        return [target];
    },

    async generateThumbnails(inputPath, options, context = {}) {
        const format = extensionFromFormat(options.format, 'webp');
        const prefix = `${nanoid()}-`;
        await runProcess(env.FFMPEG_PATH, [
            '-y',
            '-nostats',
            '-i',
            inputPath,
            '-an',
            '-vf',
            `thumbnail,scale=${options.width}:-2`,
            '-fps_mode',
            'vfr',
            '-frames:v',
            String(options.count),
            '-f',
            'image2',
            '-c:v',
            imageEncoderByFormat[format],
            outputFile(context, `${prefix}%03d.${format}`)
        ], context);
        const files = (await fs.readdir(outputDir(context))).filter((file) => file.startsWith(prefix)).sort();
        return files.map((file) => outputFile(context, file));
    }
};
