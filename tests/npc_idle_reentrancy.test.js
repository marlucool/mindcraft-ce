import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { NPCContoller } from '../src/agent/npc/controller.js';

function defer() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return {promise, resolve};
}

function makeController() {
    const bot = new EventEmitter();
    let saves = 0;
    const agent = {
        bot,
        prompter: {profile: {npc: {goals: ['oak_log']}}},
        actions: {resume_func: null},
        isIdle: () => true,
        history: {save: () => { saves++; }},
    };
    const controller = new NPCContoller(agent);
    controller.init();
    return {bot, controller, get saves() { return saves; }};
}

function makeIdleTimersImmediate() {
    const original = global.setTimeout;
    global.setTimeout = (callback, _delay, ...args) => {
        queueMicrotask(() => callback(...args));
        return 0;
    };
    return () => { global.setTimeout = original; };
}

const flush = () => new Promise(resolve => setImmediate(resolve));

test('only one NPC goal loop starts for simultaneous idle events', async () => {
    const restoreTimers = makeIdleTimersImmediate();
    try {
        const state = makeController();
        const gate = defer();
        let calls = 0;
        state.controller.executeNext = () => {
            calls++;
            return gate.promise;
        };

        state.bot.emit('idle');
        state.bot.emit('idle');
        await flush();

        assert.equal(calls, 1);
        assert.equal(state.saves, 1);
        assert.equal(state.controller.running_next, true);

        gate.resolve();
        await flush();
        assert.equal(state.controller.running_next, false);
    } finally {
        restoreTimers();
    }
});

test('releases the NPC goal lock after a failed goal so a later idle can retry', async () => {
    const restoreTimers = makeIdleTimersImmediate();
    const originalConsoleError = console.error;
    console.error = () => {};
    try {
        const state = makeController();
        let calls = 0;
        state.controller.executeNext = () => {
            calls++;
            return calls === 1 ? Promise.reject(new Error('test failure')) : Promise.resolve();
        };

        state.bot.emit('idle');
        await flush();
        assert.equal(calls, 1);
        assert.equal(state.controller.running_next, false);

        state.bot.emit('idle');
        await flush();
        assert.equal(calls, 2);
        assert.equal(state.controller.running_next, false);
    } finally {
        console.error = originalConsoleError;
        restoreTimers();
    }
});
