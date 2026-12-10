import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const API_KEY = 'k'.repeat(32);
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-errors-'));
process.env.TMP_DIR = tmpDir;
process.env.API_KEYS = API_KEY;

vi.mock('./infrastructure/services/redis.client.js', () => ({ redisConnection: {} }));
vi.mock('./infrastructure/services/jobQueueService.js', () => ({ mediaQueue: { add: vi.fn(), getJob: vi.fn() }, mediaQueueName: 'media-processing' }));
vi.mock('./infrastructure/services/mongoDB.client.js', () => ({ connectMongoDB: vi.fn() }));
vi.mock('./workers/mediaWorker.js', () => ({ startMediaWorker: vi.fn() }));
vi.mock('./domain/repositories/JobRepositoryImpl.js', () => ({ JobRepositoryImpl: { findAll: vi.fn() } }));

const { app } = await import('./app.js');
const { JobRepositoryImpl } = await import('./domain/repositories/JobRepositoryImpl.js');
const { errorMiddleware } = await import('./adapters/web/middlewares/errorMiddleware.js');

const INTERNAL_DETAIL = 'connect ECONNREFUSED 10.20.30.40:27017 at /app/src/secret-path.js';

describe('error responses do not leak internal error messages', () => {
    let server;
    let baseUrl;
    let errorSpy;

    beforeAll(async () => {
        server = app.listen(0, '127.0.0.1');
        await new Promise((resolve) => server.once('listening', resolve));
        baseUrl = `http://127.0.0.1:${server.address().port}/api/v1`;
    });

    beforeEach(() => {
        errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    afterAll(async () => {
        await new Promise((resolve) => server.close(resolve));
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('returns a generic 500 from a controller and logs the real error server-side', async () => {
        JobRepositoryImpl.findAll.mockRejectedValueOnce(new Error(INTERNAL_DETAIL));

        const response = await fetch(`${baseUrl}/jobs`, { headers: { 'x-api-key': API_KEY } });
        const body = await response.text();

        expect(response.status).toBe(500);
        expect(JSON.parse(body)).toEqual({ ok: false, message: 'Error interno del servicio.', errorCode: 'INTERNAL_ERROR' });
        expect(body).not.toContain('ECONNREFUSED');
        expect(JSON.stringify(errorSpy.mock.calls)).toContain('ECONNREFUSED');
    });

    it('answers malformed JSON with 400 without echoing the parser message', async () => {
        const response = await fetch(`${baseUrl}/jobs`, {
            method: 'POST',
            headers: { 'x-api-key': API_KEY, 'content-type': 'application/json' },
            body: '{"type": oops'
        });
        const body = await response.text();

        expect(response.status).toBe(400);
        expect(JSON.parse(body)).toMatchObject({ ok: false, errorCode: 'INVALID_REQUEST_BODY' });
        expect(body).not.toMatch(/Unexpected token|oops|JSON at position/);
    });

    it('answers an oversized JSON body with 413', async () => {
        const response = await fetch(`${baseUrl}/jobs`, {
            method: 'POST',
            headers: { 'x-api-key': API_KEY, 'content-type': 'application/json' },
            body: JSON.stringify({ padding: 'x'.repeat(3 * 1024 * 1024) })
        });

        expect(response.status).toBe(413);
        expect(await response.json()).toMatchObject({ errorCode: 'INVALID_REQUEST_BODY' });
    });

    it('keeps the status of other client errors without labelling them as body errors', () => {
        const res = { headersSent: false, status: vi.fn().mockReturnThis(), json: vi.fn() };
        const decodeError = Object.assign(new Error('Failed to decode param \'%E0\''), { status: 400, statusCode: 400, expose: true });

        errorMiddleware(decodeError, {}, res, vi.fn());

        expect(res.status).toHaveBeenCalledWith(400);
        expect(res.json).toHaveBeenCalledWith({ ok: false, message: 'Solicitud inválida.', errorCode: 'INVALID_REQUEST' });
    });

    it('answers a malformed URL parameter with 400 INVALID_REQUEST', async () => {
        const response = await fetch(`${baseUrl}/jobs/%E0`, { headers: { 'x-api-key': API_KEY } });

        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ errorCode: 'INVALID_REQUEST' });
    });

    it('treats an internal error that carries a 4xx status as a logged 500, not a client error', () => {
        const res = { headersSent: false, status: vi.fn().mockReturnThis(), json: vi.fn() };
        const upstream = Object.assign(new Error(INTERNAL_DETAIL), { status: 404 });

        errorMiddleware(upstream, {}, res, vi.fn());

        expect(res.status).toHaveBeenCalledWith(500);
        expect(res.json).toHaveBeenCalledWith({ ok: false, message: 'Error interno del servicio.', errorCode: 'INTERNAL_ERROR' });
        expect(JSON.stringify(errorSpy.mock.calls)).toContain('ECONNREFUSED');
    });

    it('returns a generic 500 for unexpected errors reaching the error middleware', () => {
        const res = { headersSent: false, status: vi.fn().mockReturnThis(), json: vi.fn() };

        errorMiddleware(new Error(INTERNAL_DETAIL), {}, res, vi.fn());

        expect(res.status).toHaveBeenCalledWith(500);
        expect(res.json).toHaveBeenCalledWith({ ok: false, message: 'Error interno del servicio.', errorCode: 'INTERNAL_ERROR' });
        expect(JSON.stringify(errorSpy.mock.calls)).toContain('ECONNREFUSED');
    });
});
