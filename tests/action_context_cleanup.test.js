import test from 'node:test';
import assert from 'node:assert/strict';
import { cancellable, withAction } from '../src/agent/action_context.js';

const never = () => new Promise(() => {});

test('cancellable timeout still rejects when cleanup throws', async t => {
    const bot = {};
    const owner = { bot, signal: new AbortController().signal };
    let cleanupCalls = 0;
    t.mock.method(console, 'warn', () => {});

    await assert.rejects(
        withAction(owner, () => cancellable(bot, never, 5, () => {
            cleanupCalls++;
            throw new Error('cleanup failed');
        })),
        error => error.code === 'timeout' &&
            error.message === 'Operation made no progress within 5 ms' &&
            error.cleanupError?.message === 'cleanup failed'
    );
    assert.equal(cleanupCalls, 1);
});

test('cancellable abort settles before asynchronous cleanup fails', async t => {
    const bot = {};
    const controller = new AbortController();
    const owner = { bot, signal: controller.signal };
    let cleanupCalls = 0;
    t.mock.method(console, 'warn', () => {});

    const pending = withAction(owner, () => cancellable(bot, never, 1000, async () => {
        cleanupCalls++;
        await Promise.resolve();
        throw new Error('async cleanup failed');
    }));
    controller.abort(new Error('cancel requested'));
    const rejection = await pending.catch(error => error);
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(rejection.message, 'cancel requested');
    assert.equal(cleanupCalls, 1);
    assert.equal(rejection.cleanupError?.message, 'async cleanup failed');
});

test('timeout and abort racing invoke cleanup only once', async () => {
    const bot = {};
    const controller = new AbortController();
    const owner = { bot, signal: controller.signal };
    let cleanupCalls = 0;
    const pending = withAction(owner, () => cancellable(bot, never, 5, () => {
        cleanupCalls++;
        return new Promise(resolve => setTimeout(resolve, 20));
    }));
    setTimeout(() => controller.abort(new Error('cancel raced timeout')), 5);
    await assert.rejects(pending);
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(cleanupCalls, 1);
});
