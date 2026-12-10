import { describe, expect, it } from 'vitest';
import { parseApiKeys, positiveNumberFromEnv } from './env.js';

describe('parseApiKeys', () => {
    it('splits a comma-separated list and trims each key', () => {
        expect(parseApiKeys(` ${'a'.repeat(32)} ,${'b'.repeat(40)}`)).toEqual(['a'.repeat(32), 'b'.repeat(40)]);
    });

    it('returns an empty list when no keys are configured', () => {
        expect(parseApiKeys(undefined)).toEqual([]);
        expect(parseApiKeys(' , ')).toEqual([]);
    });

    it('rejects keys shorter than 32 characters', () => {
        expect(() => parseApiKeys('short-key')).toThrow('API_KEYS');
    });
});

describe('positiveNumberFromEnv', () => {
    it.each([[undefined], [''], ['0'], ['-3'], ['abc']])('falls back to the default for %j', (value) => {
        expect(positiveNumberFromEnv(value, 6)).toBe(6);
    });

    it('keeps a positive value', () => {
        expect(positiveNumberFromEnv('12', 6)).toBe(12);
    });
});
