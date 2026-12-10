import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { NPCContoller } from '../src/agent/npc/controller.js';
import { BuildGoal } from '../src/agent/npc/build_goal.js';

const flush = () => new Promise(resolve => setImmediate(resolve));
function immediateTimers() {
    const original = globalThis.setTimeout;
    globalThis.setTimeout = (callback, _delay, ...args) => {
        queueMicrotask(() => callback(...args));
        return 0;
    };
    return () => { globalThis.setTimeout = original; };
}
function fixture() {
    const bot = new EventEmitter();
    let saves = 0;
    const agent = {
        bot,
        prompter: { profile: { npc: { goals: ['oak_log'] } } },
        actions: { resume_func: null },
        isIdle: () => true,
        history: { save: async () => { saves++; } },
    };
    const controller = new NPCContoller(agent);
    controller.init();
    return { bot, controller, get saves() { return saves; } };
}

test('simultaneous idle events cannot start overlapping NPC goals', async () => {
    const restore = immediateTimers();
    try {
        const state = fixture();
        let resolveRun;
        const gate = new Promise(resolve => { resolveRun = resolve; });
        let calls = 0;
        state.controller.executeNext = () => { calls++; return gate; };
        state.bot.emit('idle');
        state.bot.emit('idle');
        await flush();
        assert.equal(calls, 1);
        assert.equal(state.controller.running_next, true);
        assert.equal(state.saves, 0);
        resolveRun();
        await flush();
        assert.equal(state.controller.running_next, false);
        assert.equal(state.saves, 1);
    } finally {
        restore();
    }
});

test('NPC goal lock is released after failure so a later idle can retry', async () => {
    const restore = immediateTimers();
    const originalError = console.error;
    console.error = () => {};
    try {
        const state = fixture();
        let calls = 0;
        state.controller.executeNext = () => ++calls === 1
            ? Promise.reject(new Error('expected test failure'))
            : Promise.resolve();
        state.bot.emit('idle');
        await flush();
        assert.equal(calls, 1);
        assert.equal(state.controller.running_next, false);
        state.bot.emit('idle');
        await flush();
        assert.equal(calls, 2);
        assert.equal(state.controller.running_next, false);
    } finally {
        console.error = originalError;
        restore();
    }
});


test('spaces consecutive block-placement actions by one controlled game-tick delay', async () => {
    const originalSetTimeout = globalThis.setTimeout;
    const timers = [];
    const calls = [];
    globalThis.setTimeout = (callback, delay, ...args) => {
        timers.push({callback, delay, args});
        return timers.length;
    };
    const builder = new BuildGoal({
        isIdle: () => true,
        actions: {
            stopCount: 0,
            async runAction(_label, func) {
                await func();
                return {success: true, interrupted: false};
            },
        },
    });

    try {
        for (let i = 0; i < 6; i++) {
            let settled = false;
            const pending = builder.wrapSkill(async () => { calls.push(i); });
            pending.then(() => { settled = true; });
            assert.equal(settled, false, 'the build action must remain pending during the tick delay');
            assert.equal(timers[i]?.delay, 50);
            assert.deepEqual(calls, Array.from({length: i}, (_, index) => index));
            timers[i].callback(...timers[i].args);
            assert.equal(await pending, true);
            assert.equal(settled, true);
        }
        assert.deepEqual(calls, [0, 1, 2, 3, 4, 5]);
    } finally {
        globalThis.setTimeout = originalSetTimeout;
    }
});
