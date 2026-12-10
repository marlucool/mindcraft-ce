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


test('spaces consecutive block-placement actions by at least one game tick', async () => {
    const times = [];
    const agent = {
        isIdle: () => true,
        actions: {
            async runAction() {
                times.push(Date.now());
                return {success: true, interrupted: false};
            },
        },
    };
    const builder = new BuildGoal(agent);

    for (let i = 0; i < 6; i++) {
        assert.equal(await builder.wrapSkill(async () => {}), true);
    }

    const gaps = times.slice(1).map((time, index) => time - times[index]);
    assert.equal(times.length, 6);
    assert.ok(gaps.every(gap => gap >= 50), `BuildGoal action gaps were ${gaps.join(', ')} ms`);
});
