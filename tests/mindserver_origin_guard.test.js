import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { io as connect } from 'socket.io-client';
import { isAllowedSocketOrigin } from '../src/mindcraft/security.js';
import * as mindserver from '../src/mindcraft/mindserver.js';

const request = (origin, host = '127.0.0.1:8080') => ({ headers: { origin, host } });

function waitForConnectError(socket, timeoutMs = 3000) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('socket was not rejected')), timeoutMs);
        socket.once('connect_error', error => {
            clearTimeout(timer);
            resolve(error);
        });
    });
}

test('browser socket origins must exactly match the request origin', () => {
    assert.equal(isAllowedSocketOrigin(request('http://127.0.0.1:8080')), true);
    assert.equal(isAllowedSocketOrigin(request('http://localhost:8080', 'localhost:8080')), true);
    assert.equal(isAllowedSocketOrigin(request('http://[::1]:8080', '[::1]:8080')), true);
    assert.equal(isAllowedSocketOrigin(request('https://mindcraft.example', 'mindcraft.example')), true);

    assert.equal(isAllowedSocketOrigin(request('https://attacker.example')), false);
    assert.equal(isAllowedSocketOrigin(request('http://127.0.0.1:8081')), false);
    assert.equal(isAllowedSocketOrigin(request('http://127.0.0.1:8080', 'attacker.example')), false);
    assert.equal(isAllowedSocketOrigin(request('https://other.mindcraft.example', 'mindcraft.example')), false);
});

test('origin validation rejects opaque, malformed, credentialed and path-bearing values', () => {
    for (const origin of ['null', 'file:///tmp/page.html', 'not a URL', 'http://user@localhost:8080', 'http://localhost:8080/path']) {
        assert.equal(isAllowedSocketOrigin(request(origin, 'localhost:8080')), false, origin);
    }
    assert.equal(isAllowedSocketOrigin({ headers: { origin: 'http://localhost:8080' } }), false);
    assert.equal(isAllowedSocketOrigin({ headers: {} }), true);
});

test('tokenless loopback mode rejects same-origin DNS-rebinding hostnames', () => {
    const rebinding = request('http://attacker.example:8080', 'attacker.example:8080');
    assert.equal(isAllowedSocketOrigin(rebinding), true, 'same-origin is sufficient for token-protected deployments');
    assert.equal(isAllowedSocketOrigin(rebinding, { loopbackOnly: true }), false);
    assert.equal(isAllowedSocketOrigin(request('http://127.0.0.1:8080'), { loopbackOnly: true }), true);
    assert.equal(isAllowedSocketOrigin(request('http://localhost:8080', 'localhost:8080'), { loopbackOnly: true }), true);
});

test('tokenless loopback MindServer rejects cross-origin and DNS-rebinding browser sockets', async t => {
    const savedToken = process.env.MINDCRAFT_CONTROL_TOKEN;
    const savedHost = process.env.MINDCRAFT_BIND_HOST;
    delete process.env.MINDCRAFT_CONTROL_TOKEN;
    delete process.env.MINDCRAFT_BIND_HOST;
    const root = mkdtempSync(path.join(tmpdir(), 'ce-origin-guard-'));
    const server = mindserver.createMindServer(false, 0, {
        bots_dir: path.join(root, 'bots'),
        sessions_dir: path.join(root, 'sessions'),
        autosave_ms: 60000,
        agent_control: { async destroyAgentAndWait() {}, getAgentProcess() {} },
    });
    let accepted;
    let rejected;
    let rebound;
    try {
        await once(server, 'listening');
        const port = server.address().port;
        const origin = `http://127.0.0.1:${port}`;
        accepted = connect(origin, { transports: ['websocket'], reconnection: false, extraHeaders: { Origin: origin } });
        await once(accepted, 'connect');

        rejected = connect(origin, {
            transports: ['websocket'], reconnection: false,
            extraHeaders: { Origin: 'https://attacker.example' },
        });
        const error = await waitForConnectError(rejected);
        assert.match(error.message, /origin|forbidden|websocket/i);

        rebound = connect(origin, {
            transports: ['websocket'], reconnection: false,
            extraHeaders: {
                Origin: `http://attacker.example:${port}`,
                Host: `attacker.example:${port}`,
            },
        });
        const reboundError = await waitForConnectError(rebound);
        assert.match(reboundError.message, /origin|forbidden|websocket/i);
    } finally {
        accepted?.close();
        rejected?.close();
        rebound?.close();
        await mindserver.closeMindServer();
        rmSync(root, { recursive: true, force: true });
        if (savedToken === undefined) delete process.env.MINDCRAFT_CONTROL_TOKEN;
        else process.env.MINDCRAFT_CONTROL_TOKEN = savedToken;
        if (savedHost === undefined) delete process.env.MINDCRAFT_BIND_HOST;
        else process.env.MINDCRAFT_BIND_HOST = savedHost;
    }
});
