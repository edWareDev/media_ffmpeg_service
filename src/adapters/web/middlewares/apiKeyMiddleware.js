import { createHash, timingSafeEqual } from 'node:crypto';
import { env } from '../../../../config/env.js';
import { ERROR_CODES } from '../../../utils/error_codes.js';
import { fetchResponse } from '../../../utils/fetchResponse.js';
import { HTTP_CODES } from '../../../utils/http_error_codes.js';

// Fixed-length digests let timingSafeEqual compare keys of any length.
const digest = (value) => createHash('sha256').update(value).digest();

const extractApiKey = (req) => {
    const headerKey = req.get('x-api-key');
    if (headerKey) return headerKey;

    // "Bearer <key>" with any whitespace between scheme and key; anything after the key is rejected.
    const [scheme, token, ...rest] = (req.get('authorization') || '').trim().split(/\s+/);
    return scheme?.toLowerCase() === 'bearer' && rest.length === 0 ? token : undefined;
};

export const createApiKeyMiddleware = (apiKeys) => {
    const keyDigests = apiKeys.map(digest);

    return (req, res, next) => {
        const providedKey = extractApiKey(req);
        const providedDigest = digest(providedKey || '');
        // Compare against every key so the response time does not reveal which key matched.
        const authorized = Boolean(providedKey) && keyDigests
            .map((keyDigest) => timingSafeEqual(providedDigest, keyDigest))
            .includes(true);

        if (authorized) return next();

        return fetchResponse(res, {
            statusCode: HTTP_CODES._401_UNAUTHORIZED,
            message: 'No autorizado.',
            errorCode: ERROR_CODES.UNAUTHORIZED
        });
    };
};

export const apiKeyMiddleware = createApiKeyMiddleware(env.API_KEYS);
