import test from 'node:test';
import assert from 'node:assert/strict';
import { Andy, andyAPIKey } from '../src/models/andy.js';

test('Andy sends credentials only to the official HTTPS origin or loopback HTTP', async () => {
    const originalFetch = globalThis.fetch;
    const previousKey = process.env.ANDY_API_KEY;
    process.env.ANDY_API_KEY = 'fixture-andy-key';
    const requests = [];
    globalThis.fetch = async request => {
        requests.push(request);
        return {ok: true, json: async () => ({ok: true})};
    };
    try {
        assert.ok(andyAPIKey());
        await new Andy('fixture', 'http://127.0.0.1:8765').send('/api/test', {});
        await new Andy('fixture', 'http://[::1]:8765').send('/api/test', {});
        await new Andy('fixture', 'http://api.example.test').send('/api/test', {});
        await new Andy('fixture', 'https://andy.example.test').send('/api/test', {});
        await new Andy('fixture', 'https://andy.mindcraft-ce.com').send('/api/test', {});
        assert.equal(requests[0].headers.get('authorization'), `Bearer ${andyAPIKey()}`);
        assert.equal(requests[1].headers.get('authorization'), `Bearer ${andyAPIKey()}`);
        assert.equal(requests[2].headers.get('authorization'), null);
        assert.equal(requests[3].headers.get('authorization'), null);
        assert.equal(requests[4].headers.get('authorization'), `Bearer ${andyAPIKey()}`);
    } finally {
        globalThis.fetch = originalFetch;
        if (previousKey === undefined) delete process.env.ANDY_API_KEY;
        else process.env.ANDY_API_KEY = previousKey;
    }
});
