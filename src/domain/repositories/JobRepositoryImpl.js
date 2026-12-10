import { nanoid } from 'nanoid';
import { JobModel } from '../../adapters/databases/JobModel.js';
import { CANCELLABLE_JOB_STATUSES, RETRYABLE_JOB_STATUSES } from '../../../config/mediaConstants.js';

export const JobRepositoryImpl = {
    async create(data) {
        const job = await JobModel.create({
            jobId: data.jobId || `job_${nanoid(16)}`,
            ...data
        });
        return job.toObject();
    },

    async findById(jobId) {
        return JobModel.findOne({ jobId }).lean();
    },

    async findAll(filters = {}, pagination = {}) {
        const page = pagination.page || 1;
        const limit = pagination.limit || 20;
        const query = {};
        if (filters.status) query.status = filters.status;
        if (filters.type) query.type = filters.type;
        if (filters.mediaId) query.mediaId = filters.mediaId;
        if (filters.sourceType) query.sourceType = filters.sourceType;
        if (filters.sourceId) query.sourceId = filters.sourceId;

        const [items, total] = await Promise.all([
            JobModel.find(query)
                .sort({ createdAt: -1 })
                .skip((page - 1) * limit)
                .limit(limit)
                .lean(),
            JobModel.countDocuments(query)
        ]);

        return { items, total, page, limit };
    },

    async updateById(jobId, data) {
        return JobModel.findOneAndUpdate({ jobId }, { $set: data }, { new: true }).lean();
    },

    // Worker-side updates must never overwrite a cancellation that raced with them, nor write for
    // a run that a retry already replaced. A null runId also matches jobs created before runs existed.
    async updateActiveById(jobId, data, runId = null) {
        return JobModel.findOneAndUpdate(
            { jobId, runId: runId ?? null, status: { $ne: 'cancelled' } },
            { $set: data },
            { new: true }
        ).lean();
    },

    // Cancels only a job that is still queued or running, so a job that has just completed or
    // failed keeps its status (and a completed job cannot become retryable and duplicate artifacts).
    async cancelIfRunning(jobId) {
        return JobModel.findOneAndUpdate(
            { jobId, status: { $in: CANCELLABLE_JOB_STATUSES } },
            { $set: { status: 'cancelled', cancelledAt: new Date(), currentStep: 'cancelled' } },
            { new: true }
        ).lean();
    },

    // Atomically moves a failed or cancelled job back to the queue under a new run,
    // so two concurrent retries cannot both enqueue it.
    async claimForRetry(jobId, runId) {
        return JobModel.findOneAndUpdate(
            { jobId, status: { $in: RETRYABLE_JOB_STATUSES } },
            {
                $set: { runId, status: 'queued', progress: 0, currentStep: 'queued' },
                $unset: { error: 1, failedAt: 1, cancelledAt: 1, startedAt: 1, completedAt: 1 }
            },
            { new: true }
        ).lean();
    }
};
