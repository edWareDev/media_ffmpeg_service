import multer from 'multer';
import { fetchResponse } from '../../../utils/fetchResponse.js';
import { ERROR_CODES } from '../../../utils/error_codes.js';
import { HTTP_CODES } from '../../../utils/http_error_codes.js';
import { logUnexpectedError } from '../../../utils/logUnexpectedError.js';

// Error types raised by express.json / express.urlencoded (body-parser) while reading the request body.
const BODY_PARSER_ERROR_TYPES = new Set([
    'entity.parse.failed',
    'entity.too.large',
    'entity.verify.failed',
    'encoding.unsupported',
    'charset.unsupported',
    'request.aborted',
    'request.size.invalid',
    'parameters.too.many'
]);

export const errorMiddleware = (error, req, res, next) => {
    if (res.headersSent) {
        next(error);
        return;
    }

    if (error instanceof multer.MulterError) {
        fetchResponse(res, {
            statusCode: HTTP_CODES._400_BAD_REQUEST,
            message: 'Archivo inválido.',
            errorCode: error.code === 'LIMIT_FILE_SIZE' ? ERROR_CODES.FILE_TOO_LARGE : ERROR_CODES.INVALID_FILE
        });
        return;
    }

    // Client errors keep their 4xx status but never echo their message: http-errors marks them with
    // `expose` (body-parser), and Express 5 raises a URIError with status 400 for undecodable params.
    // Any other error carrying a 4xx status (e.g. from an upstream client) is an internal failure.
    const clientStatus = error.status || error.statusCode;
    const isClientError = error.expose === true || error instanceof URIError;
    if (isClientError && clientStatus >= 400 && clientStatus < 500) {
        const isBodyError = BODY_PARSER_ERROR_TYPES.has(error.type);
        fetchResponse(res, {
            statusCode: clientStatus,
            message: isBodyError ? 'Cuerpo de la solicitud inválido.' : 'Solicitud inválida.',
            errorCode: isBodyError ? ERROR_CODES.INVALID_REQUEST_BODY : ERROR_CODES.INVALID_REQUEST
        });
        return;
    }

    logUnexpectedError('Error no controlado en la API.', error);
    fetchResponse(res, {
        statusCode: HTTP_CODES._500_INTERNAL_SERVER_ERROR,
        message: 'Error interno del servicio.',
        errorCode: ERROR_CODES.INTERNAL_ERROR
    });
};
