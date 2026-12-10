import { createJob } from '../jobs/CreateJob.js';
import { validateSchema } from '../../utils/validateSchema.js';
import { jobOptionsSchemaByType } from '../../adapters/web/validators/jobOptionsValidators.js';

export const createAudioJob = async (type, mediaId, body, source = {}) => {
    const validation = validateSchema(jobOptionsSchemaByType[type], body);
    if (validation.error) return { error: validation.error.code, details: validation.error.details };
    return createJob({
        type,
        mediaId,
        sourceType: source.sourceType || 'media',
        sourceId: source.sourceId || mediaId,
        options: validation.data
    });
};
