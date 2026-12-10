import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const VALID_KEY = 'a'.repeat(32);
const ROTATED_KEY = 'b'.repeat(32);
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-auth-'));
process.env.TMP_DIR = tmpDir;
process.env.API_KEYS = `${VALID_KEY}, ${ROTATED_KEY}`;

vi.mock('./infrastructure/services/redis.client.js', () => ({ redisConnection: {} }));
vi.mock('./infrastructure/services/jobQueueService.js', () => ({ mediaQueue: { add: vi.fn(), getJob: vi.fn() }, mediaQueueName: 'media-processing' }));
vi.mock('./infrastructure/services/mongoDB.client.js', () => ({ connectMongoDB: vi.fn() }));
vi.mock('./workers/mediaWorker.js', () => ({ startMediaWorker: vi.fn() }));
vi.mock('./domain/repositories/JobRepositoryImpl.js', () => ({
    JobRepositoryImpl: { findAll: vi.fn(async () => ({ items: [], total: 0, page: 1, limit: 20 })) }
}));

const { app } = await import('./app.js');
const { createApiKeyMiddleware } = await import('./adapters/web/middlewares/apiKeyMiddleware.js');

// Raw requests keep paths like "/health/../jobs" exactly as sent, unlike fetch which normalizes them.
const rawRequest = (port, { method = 'GET', path: requestPath, headers = {}, body }) => new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, method, path: requestPath, headers }, (response) => {
        response.resume();
        response.on('end', () => resolve(response.statusCode));
    });
    request.on('error', reject);
    request.end(body);
});

describe('API key authentication', () => {
    let server;
    let baseUrl;

    beforeAll(async () => {
        server = app.listen(0, '127.0.0.1');
        await new Promise((resolve) => server.once('listening', resolve));
        baseUrl = `http://127.0.0.1:${server.address().port}/api/v1`;
    });

    afterAll(async () => {
        await new Promise((resolve) => server.close(resolve));
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('keeps the health check public', async () => {
        const response = await fetch(`${baseUrl}/health`);

        expect(response.status).toBe(200);
    });

    it('rejects requests without an API key', async () => {
        const response = await fetch(`${baseUrl}/jobs`);

        expect(response.status).toBe(401);
        expect(await response.json()).toMatchObject({ ok: false, errorCode: 'UNAUTHORIZED' });
    });

    it('rejects requests with a wrong API key', async () => {
        const response = await fetch(`${baseUrl}/jobs`, { headers: { 'x-api-key': 'c'.repeat(32) } });

        expect(response.status).toBe(401);
    });

    it('accepts any configured key in x-api-key or as a Bearer token', async () => {
        const viaHeader = await fetch(`${baseUrl}/jobs`, { headers: { 'x-api-key': VALID_KEY } });
        const viaBearer = await fetch(`${baseUrl}/jobs`, { headers: { authorization: `Bearer ${ROTATED_KEY}` } });

        expect(viaHeader.status).toBe(200);
        expect(viaBearer.status).toBe(200);
    });

    it.each([
        ['GET', '/API/V1/jobs'],
        ['GET', '/api/v1/%6aobs'],
        ['GET', '/api/v1/health/../jobs'],
        ['POST', '/api/v1/health'],
        ['OPTIONS', '/api/v1/jobs']
    ])('rejects %s %s without a key', async (method, requestPath) => {
        expect(await rawRequest(server.address().port, { method, path: requestPath })).toBe(401);
    });

    it('rejects malformed JSON without a key instead of parsing it', async () => {
        const status = await rawRequest(server.address().port, {
            method: 'POST',
            path: '/api/v1/jobs',
            headers: { 'content-type': 'application/json' },
            body: '{not json'
        });

        expect(status).toBe(401);
    });

    it.each([
        ['two spaces', `Bearer  ${VALID_KEY}`],
        ['a tab', `Bearer\t${VALID_KEY}`],
        ['trailing spaces', `bearer ${VALID_KEY}   `]
    ])('accepts a Bearer token separated by %s', async (label, authorization) => {
        const status = await rawRequest(server.address().port, { path: '/api/v1/jobs', headers: { authorization } });

        expect(status).toBe(200);
    });

    it('rejects a Bearer header with extra tokens after the key', async () => {
        const response = await fetch(`${baseUrl}/jobs`, { headers: { authorization: `Bearer ${VALID_KEY} extra` } });

        expect(response.status).toBe(401);
    });

    it('rejects a wrong x-api-key even when a valid Bearer token is also sent', async () => {
        const response = await fetch(`${baseUrl}/jobs`, { headers: { 'x-api-key': 'c'.repeat(32), authorization: `Bearer ${VALID_KEY}` } });

        expect(response.status).toBe(401);
    });

    it('keeps returning 404 for unknown routes once authenticated', async () => {
        const response = await fetch(`${baseUrl}/unknown`, { headers: { 'x-api-key': VALID_KEY } });

        expect(response.status).toBe(404);
    });

    it('rejects every request when no keys are configured', () => {
        const res = { status: vi.fn().mockReturnThis(), json: vi.fn() };
        const next = vi.fn();

        createApiKeyMiddleware([])({ get: () => VALID_KEY }, res, next);

        expect(next).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(401);
    });

    it('rejects an unauthenticated upload before writing it to disk', async () => {
        const form = new FormData();
        form.append('file', new Blob([Buffer.alloc(1024)]), 'clip.mp4');

        const response = await fetch(`${baseUrl}/media/upload`, { method: 'POST', body: form });

        expect(response.status).toBe(401);
        expect(fs.readdirSync(tmpDir)).toHaveLength(0);
    });
});
