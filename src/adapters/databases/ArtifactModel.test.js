import { describe, expect, it } from 'vitest';
import { ArtifactModel } from './ArtifactModel.js';

describe('ArtifactModel metadata', () => {
    it('keeps frame index and startSecond so clients can locate each frame in the video', () => {
        const artifact = new ArtifactModel({
            artifactId: 'art_1',
            mediaId: 'med_1',
            jobId: 'job_1',
            type: 'frame',
            filename: 'frame-001.webp',
            mimeType: 'image/webp',
            sizeBytes: 10,
            storage: { fileId: 'file_1' },
            metadata: { format: 'webp', codec: 'webp', width: 1280, height: 720, startSecond: 60, index: 1 }
        }).toObject();

        expect(artifact.metadata).toMatchObject({ format: 'webp', width: 1280, height: 720, startSecond: 60, index: 1 });
    });
});
