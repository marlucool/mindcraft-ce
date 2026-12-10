import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { NPCContoller } from '../src/agent/npc/controller.js';
import { BuildGoal } from '../src/agent/npc/build_goal.js';

function defer() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return {promise, resolve};
}
function immediateTimers() {
    const originalSetTimeout = globalThis.setTimeout;
    const originalClearTimeout = globalThis.clearTimeout;
    globalThis.setTimeout = (callback, _delay, ...args) => {
        queueMicrotask(() => callback(...args));
        return 0;
    };
    globalThis.clearTimeout = () => {};
    return () => {
        globalThis.setTimeout = originalSetTimeout;
        globalThis.clearTimeout = originalClearTimeout;
    };
}
const flush = () => new Promise(resolve => setImmediate(resolve));

function fixture() {
    const bot = new EventEmitter();
    let saves = 0;
    const agent = {
        bot,
        prompter: {profile: {npc: {goals: ['oak_log']}}},
        actions: {resume_func: null},
        isIdle: () => true,
        history: {save: async () => { saves++; }, getHistory: () => []},
    };
    const controller = new NPCContoller(agent);
    controller.init();
    return {bot, controller, agent, get saves() { return saves; }};
}

test('simultaneous idle events cannot start overlapping NPC goal loops', async () => {
    const restore = immediateTimers();
    try {
        const state = fixture();
        const gate = defer();
        let calls = 0;
        state.controller.executeNext = () => { calls++; return gate.promise; };
        state.bot.emit('idle');
        state.bot.emit('idle');
        await flush();
        assert.equal(calls, 1);
        assert.equal(state.controller.running_next, true);
        assert.equal(state.saves, 0);
        gate.resolve();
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
        assert.equal(state.saves, 1);
    } finally {
        console.error = originalError;
        restore();
    }
});

test('setGoal retains the previous result history for the next goal prompt', async () => {
    const state = fixture();
    state.controller.data.goals = [];
    state.controller.data.do_set_goal = true;
    state.controller.last_goals = {oak_log: false};
    let seen;
    state.agent.prompter.promptGoalSetting = async (_history, previous) => {
        seen = previous;
        return null;
    };
    await state.controller.setGoal();
    assert.equal(seen.oak_log, false);
    assert.deepEqual(state.controller.last_goals, {});
});

test('spaces consecutive NPC build actions by at least one game tick', async () => {
    const times = [];
    const builder = new BuildGoal({
        isIdle: () => true,
        actions: {
            async runAction() {
                times.push(Date.now());
                return {success: true, interrupted: false};
            },
        },
    });
    for (let i = 0; i < 6; i++) assert.equal(await builder.wrapSkill(async () => {}), true);
    const gaps = times.slice(1).map((time, index) => time - times[index]);
    assert.ok(gaps.every(gap => gap >= 50), `BuildGoal action gaps were ${gaps.join(', ')} ms`);
});

test('a failed or interrupted BuildGoal action is not reported as successful', async () => {
    const builder = new BuildGoal({
        isIdle: () => true,
        actions: {runAction: async () => ({success: false, interrupted: false})},
    });
    assert.equal(await builder.wrapSkill(async () => {}), false);
});


test('BuildGoal does not preempt work that starts during its tick delay', async () => {
    let idleChecks = 0, starts = 0;
    const builder = new BuildGoal({
        isIdle: () => ++idleChecks === 1,
        actions: {stopCount: 0, runAction: async () => { starts++; return {success: true, interrupted: false}; }},
    });
    assert.equal(await builder.wrapSkill(async () => {}), false);
    assert.equal(starts, 0);
});

test('a stop during the BuildGoal tick delay cancels the pending block action', async () => {
    const originalSetTimeout = globalThis.setTimeout;
    let releaseDelay;
    globalThis.setTimeout = callback => { releaseDelay = callback; return 0; };
    const actions = {stopCount: 0, runAction: async () => { throw new Error('must not start'); }};
    try {
        const builder = new BuildGoal({isIdle: () => true, actions});
        const pending = builder.wrapSkill(async () => {});
        await Promise.resolve();
        assert.equal(typeof releaseDelay, 'function');
        actions.stopCount++;
        releaseDelay();
        assert.equal(await pending, false);
    } finally {
        globalThis.setTimeout = originalSetTimeout;
    }
});
