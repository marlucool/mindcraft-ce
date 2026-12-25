import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { ActionManager } from '../src/agent/action_runtime.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function setup() {
    const bot = new EventEmitter();
    const paused = new Set();
    Object.assign(bot, {
        output: '', interrupt_code: false,
        modes: {
            paused,
            pause(name) { paused.add(name); },
            unpause(name) { paused.delete(name); },
            unPauseAll() { bot.modes.unpaused = (bot.modes.unpaused ?? 0) + 1; paused.clear(); },
        },
    });
    const agent = {
        bot,
        clearBotLogs() { bot.output = ''; bot.interrupt_code = false; },
        requestInterrupt() { bot.interrupt_code = true; },
    };
    return { agent, bot, actions: new ActionManager(agent) };
}

test('a command waits for self_preservation to finish before taking over', async t => {
    t.mock.method(console, 'log', () => {});
    const { bot, actions } = setup();
    let release;
    const mode = actions.runAction('mode:self_preservation', () => new Promise(resolve => { release = resolve; }), { timeout: 0 });
    await tick();
    assert.equal(actions.currentActionLabel, 'mode:self_preservation');

    const ran = [];
    const command = actions.runAction('action:goToCoordinates', () => { ran.push('command'); return Promise.resolve(true); }, { timeout: 0 });
    await wait(60);
    assert.equal(actions.currentActionLabel, 'mode:self_preservation', 'the mode is not interrupted');
    assert.deepEqual(ran, []);
    assert.equal(actions.waiting, 1);

    release(true);
    const [modeResult, commandResult] = await Promise.all([mode, command]);
    assert.equal(modeResult.status, 'ok');
    assert.equal(commandResult.status, 'ok');
    assert.deepEqual(ran, ['command']);
    assert.equal(actions.waiting, 0);
});

test('a command waits for a combat mode action marked in_combat', async t => {
    t.mock.method(console, 'log', () => {});
    const { bot, actions } = setup();
    let release;
    const combat = actions.runAction('mode:self_defense', async () => {
        bot.in_combat = true;
        try { await new Promise(resolve => { release = resolve; }); }
        finally { bot.in_combat = false; }
    }, { timeout: 0 });
    await tick();
    const ran = [];
    const command = actions.runAction('action:goToCoordinates', () => { ran.push('command'); return Promise.resolve(true); }, { timeout: 0 });
    await wait(60);
    assert.equal(actions.currentActionLabel, 'mode:self_defense');
    assert.deepEqual(ran, []);
    release();
    await Promise.all([combat, command]);
    assert.deepEqual(ran, ['command']);
});

test('an action unpauses modes when it finishes, throws, or is stopped', async t => {
    t.mock.method(console, 'error', () => {});
    const { bot, actions } = setup();
    bot.modes.pause('self_defense');
    assert.deepEqual(await actions.runAction('ok', () => Promise.resolve(true)).then(r => r.status), 'ok');
    assert.equal(bot.modes.paused.has('self_defense'), false);

    bot.modes.pause('aggression');
    assert.equal((await actions.runAction('bad', () => Promise.reject(new Error('boom')))).status, 'failed');
    assert.equal(bot.modes.paused.has('aggression'), false);

    bot.modes.pause('self_defense');
    const pending = actions.runAction('hang', () => new Promise(() => {}), { timeout: 0 });
    await tick();
    await actions.stop();
    assert.equal((await pending).status, 'cancelled');
    assert.equal(bot.modes.paused.has('self_defense'), false);
});


test('throwing sync and async observers cannot interrupt actions or other listeners', async t => {
    t.mock.method(console, 'error', () => {});
    const { bot, actions } = setup();
    const calls = { start: 0, progress: 0, complete: 0, idle: 0, idleArgs: null };

    bot.once('action_start', () => { throw new Error('sync start observer failed'); });
    bot.on('action_start', () => Object.defineProperty({}, 'then', {
        get() { throw new Error('hostile then getter failed'); },
    }));
    bot.on('action_start', () => { calls.start++; });
    bot.on('action_progress', async () => { throw new Error('async progress observer failed'); });
    bot.on('action_progress', () => { throw new Proxy({}, { get() { throw new Error('hostile error getter'); } }); });
    bot.on('action_progress', () => { calls.progress++; });
    bot.on('action_complete', () => { throw new Error('sync completion observer failed'); });
    bot.on('action_complete', () => { calls.complete++; });
    bot.on('idle', async () => { throw new Error('async idle observer failed'); });
    bot.on('idle', (...args) => { calls.idle++; calls.idleArgs = args.length; });

    const result = await actions.runAction('observed', async () => {
        actions.reportProgress('still working');
        return true;
    }, { timeout: 0 });
    await tick();

    assert.equal(result.status, 'ok');
    assert.deepEqual(calls, { start: 1, progress: 1, complete: 1, idle: 1, idleArgs: 0 });
    assert.equal(bot.listenerCount('action_start'), 2, 'once listeners are removed while persistent observers remain');
    assert.equal(actions.executing, false);
    assert.equal(actions.owner, null);
    assert.equal(actions.waiting, 0);

    const next = await actions.runAction('next', () => Promise.resolve(true), { timeout: 0 });
    assert.equal(next.status, 'ok');
    assert.equal(actions.executing, false);
});
