import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Andy } from '../src/models/andy.js';

test('cancelling an in-flight Andy sendRequest propagates abort without retrying', async t => {
    const provider = new Andy('auto', 'https://andy.example.test');
    const controller = new AbortController();
    const reason = new Error('Turn cancelled');
    let calls = 0;
    t.mock.method(provider, 'send', (_endpoint, _body, { signal } = {}) => {
        calls++;
        controller.abort(reason);
        assert.equal(signal?.aborted, true);
        return Promise.reject(signal.reason);
    });
    t.mock.method(console, 'log', () => {});

    await assert.rejects(
        provider.sendRequest([{ role: 'user', content: 'hello' }], 'system', controller.signal),
        error => error === reason
    );
    assert.equal(calls, 1);
});

test('cancelling Andy sendRequest during retry backoff aborts the wait immediately', async t => {
    const provider = new Andy('auto', 'https://andy.example.test');
    const controller = new AbortController();
    const reason = new Error('Cancelled during backoff');
    let calls = 0;
    t.mock.method(provider, 'send', () => {
        calls++;
        const err = new Error('Andy API status: 503');
        err.status = 503;
        setImmediate(() => controller.abort(reason));
        return Promise.reject(err);
    });
    t.mock.method(console, 'log', () => {});

    await assert.rejects(
        provider.sendRequest([{ role: 'user', content: 'hello' }], 'system', controller.signal),
        error => error === reason
    );
    assert.equal(calls, 1);
});

test('Andy strips prefilled reasoning that closes with </think> without an opening <think> tag', async t => {
    const provider = new Andy('auto', 'https://andy.example.test');
    t.mock.method(provider, 'send', () => Promise.resolve({
        choices: [{ message: { content: 'internal plan !newAction\n</think>\nHello Steve!' } }],
    }));
    t.mock.method(console, 'log', () => {});

    const reply = await provider.sendRequest([{ role: 'user', content: 'hi' }], 'system');
    assert.equal(reply, 'Hello Steve!');

    const visionReply = await provider.sendVisionRequest(
        [{ role: 'user', content: 'what is ahead?' }],
        'describe view',
        Buffer.from('fake-jpeg')
    );
    assert.equal(visionReply, 'Hello Steve!');
});

test('Andy strips leading prefilled reasoning even when a full <think>...</think> block follows', async t => {
    const provider = new Andy('auto', 'https://andy.example.test');
    const replies = [
        'plan</think>Hi! <think>ok</think>',
        'plan</think>respond',
        'plan</think>An oak tree. <think>extra</think>',
    ];
    let idx = 0;
    t.mock.method(provider, 'send', () => Promise.resolve({
        choices: [{ message: { content: replies[idx++] } }],
    }));
    t.mock.method(console, 'log', () => {});

    const chatReply = await provider.sendRequest([{ role: 'user', content: 'hi' }], 'system');
    assert.equal(chatReply, 'Hi!');

    const respondDecision = await provider.sendRequest([{ role: 'user', content: 'should respond?' }], 'system');
    assert.equal(respondDecision, 'respond');

    const visionReply = await provider.sendVisionRequest(
        [{ role: 'user', content: 'look' }],
        'describe view',
        Buffer.from('fake-jpeg')
    );
    assert.equal(visionReply, 'An oak tree.');
});

test('Andy preserves a visible answer before an unfinished reasoning block', async t => {
    const provider = new Andy('auto', 'https://andy.example.test');
    let calls = 0;
    t.mock.method(provider, 'send', () => {
        calls++;
        return Promise.resolve({
            choices: [{ message: { content: 'plan</think>Hi! <think>unclosed' } }],
        });
    });
    t.mock.method(console, 'log', () => {});

    const reply = await provider.sendRequest([{ role: 'user', content: 'hi' }], 'system');
    assert.equal(calls, 1);
    assert.equal(reply, 'Hi!');
});
test('Andy vision keeps a visible description and rejects reasoning-only output', async t => {
    const provider = new Andy('auto', 'https://andy.example.test');
    const replies = ['An oak tree. <think>unfinished', '<think>reasoning only</think>'];
    t.mock.method(provider, 'send', async () => ({
        choices: [{ message: { content: replies.shift() } }],
    }));

    assert.equal(
        await provider.sendVisionRequest([], 'describe view', Buffer.from('fake-jpeg')),
        'An oak tree.'
    );
    await assert.rejects(
        provider.sendVisionRequest([], 'describe view', Buffer.from('fake-jpeg')),
        /no usable answer outside its reasoning trace/
    );
});
test('Andy discards a reply that resolves after cancellation', async t => {
    const provider = new Andy('auto', 'https://andy.example.test');
    const text = new AbortController();
    const vision = new AbortController();
    const controllers = new Map([[text.signal, text], [vision.signal, vision]]);
    t.mock.method(console, 'log', () => {});
    t.mock.method(provider, 'send', async (_endpoint, _body, { signal }) => {
        controllers.get(signal).abort();
        return { choices: [{ message: { content: 'Late response' } }] };
    });

    await assert.rejects(provider.sendRequest([], 'system', text.signal), { name: 'AbortError' });
    await assert.rejects(
        provider.sendVisionRequest([], 'describe view', Buffer.from('fake-jpeg'), vision.signal),
        { name: 'AbortError' }
    );
});

test('Andy rejects five reasoning-only attempts instead of returning raw thoughts', async t => {
    const provider = new Andy('auto', 'https://andy.example.test');
    let calls = 0;
    t.mock.method(provider, 'send', () => {
        calls++;
        return Promise.resolve({
            choices: [{ message: { content: '<think>still reasoning without closing tag' } }],
        });
    });
    t.mock.method(console, 'log', () => {});
    t.mock.method(console, 'warn', () => {});

    await assert.rejects(
        provider.sendRequest([{ role: 'user', content: 'hi' }], 'system'),
        /no usable answer outside its reasoning trace/
    );
    assert.equal(calls, 5);
});
test('Andy sendRequest retries rejections with undefined, null, or primitive errors without throwing TypeError', async t => {
    const provider = new Andy('auto', 'https://andy.example.test');
    const retryDelays = [];
    t.mock.method(provider, 'wait', async delay => { retryDelays.push(delay); });
    const rejections = [undefined, null, 'boom'];
    let calls = 0;
    t.mock.method(provider, 'send', () => {
        calls++;
        if (calls <= rejections.length) {
            return Promise.reject(rejections[calls - 1]);
        }
        return Promise.resolve({
            choices: [{ message: { content: 'Recovered reply' } }],
        });
    });
    t.mock.method(console, 'log', () => {});

    const reply = await provider.sendRequest([{ role: 'user', content: 'hi' }], 'system');
    assert.equal(calls, 4);
    assert.deepEqual(retryDelays, [1000, 2000, 4000]);
    assert.equal(reply, 'Recovered reply');
});

test('Andy sendRequest rethrows budget_* errors without retrying or masking them', async t => {
    const provider = new Andy('auto', 'https://andy.example.test');
    let calls = 0;
    t.mock.method(provider, 'send', () => {
        calls++;
        if (calls === 1) {
            return Promise.resolve({
                choices: [{ message: { content: '<think>partial thought' } }],
            });
        }
        return Promise.reject(Object.assign(new Error('Model usage budget reached'), { code: 'budget_exhausted' }));
    });
    t.mock.method(console, 'log', () => {});
    t.mock.method(console, 'warn', () => {});

    await assert.rejects(
        provider.sendRequest([{ role: 'user', content: 'hi' }], 'system'),
        error => error?.code === 'budget_exhausted'
    );
    assert.equal(calls, 2);
});
