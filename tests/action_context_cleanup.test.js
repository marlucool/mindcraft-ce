import test from 'node:test';
import assert from 'node:assert/strict';
import { cancellable, onActionCleanup, releaseAction, withAction } from '../src/agent/action_context.js';

const never = () => new Promise(() => {});

test('cancellable timeout still rejects when cleanup throws', async () => {
    const bot = {};
    const owner = {bot, signal: new AbortController().signal};
    let cleanupCalls = 0;
    const originalWarn = console.warn;
    console.warn = () => {};
    try {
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
    } finally {
        console.warn = originalWarn;
    }
});

test('cancellable abort still rejects when asynchronous cleanup fails', async () => {
    const bot = {};
    const controller = new AbortController();
    const owner = {bot, signal: controller.signal};
    let cleanupCalls = 0;
    const originalWarn = console.warn;
    console.warn = () => {};
    try {
        const pending = withAction(owner, () => cancellable(bot, never, 1000, async () => {
            cleanupCalls++;
            await Promise.resolve();
            throw new Error('async cleanup failed');
        }));
        controller.abort(new Error('cancel requested'));
        await assert.rejects(pending, error => error.message === 'cancel requested');
        const rejection = await pending.catch(error => error);
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(cleanupCalls, 1);
        // Cleanup failure is reported after the cancellation has already settled.
        assert.equal(rejection.cleanupError?.message, 'async cleanup failed');
    } finally {
        console.warn = originalWarn;
    }
});


test('nested action cleanups restore temporary resources in reverse acquisition order', () => {
    const bot = { pathfinder: {
        movements: { name: 'original' },
        setMovements(movements) { this.movements = movements; },
    }};
    const original = bot.pathfinder.movements;
    const outer = { name: 'outer mining profile' };
    const inner = { name: 'inner navigation profile' };
    const owner = { bot, signal: new AbortController().signal, cleanups: new Set() };

    withAction(owner, () => {
        const previousOuter = bot.pathfinder.movements;
        onActionCleanup(bot, () => {
            if (bot.pathfinder.movements === outer) bot.pathfinder.setMovements(previousOuter);
        });
        bot.pathfinder.setMovements(outer);

        const previousInner = bot.pathfinder.movements;
        onActionCleanup(bot, () => {
            if (bot.pathfinder.movements === inner) bot.pathfinder.setMovements(previousInner);
        });
        bot.pathfinder.setMovements(inner);
    });

    releaseAction(owner);
    assert.equal(bot.pathfinder.movements, original);
    assert.equal(owner.cleanups.size, 0);
});
