// goToBed waits for morning, which may not come until enough players sleep. A stop must get the bot up
// promptly, and a late server sleep acknowledgement must never wake a newer sleep action.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import Vec3 from 'vec3';
import { ActionManager } from '../src/agent/action_manager.js';
import { goToBed } from '../src/agent/library/skills.js';
import { guardBotActions } from '../src/agent/action_context.js';

function botBesideABed() {
    const bed = {
        name: 'red_bed',
        position: new Vec3(2, 64, 0),
        getProperties: () => ({ part: 'head', occupied: false, facing: 'east' })
    };
    const events = [];
    const bot = Object.assign(new EventEmitter(), {
        output: '',
        interrupt_code: false,
        isSleeping: false,
        entity: { position: new Vec3(0.5, 64, 0.5) },
        modes: { isOn: name => name === 'cheat', pause: () => {} },
        chat: () => {},
        findBlocks: ({ matching, count = 1 }) => [bed].filter(matching).slice(0, count).map(b => b.position),
        blockAt: position => (position.equals(bed.position) ? bed : null),
        sleep: async () => { events.push('sleep'); bot.isSleeping = true; },
        wake: async () => { events.push('wake'); bot.isSleeping = false; },
    });
    return { bot, events };
}

function manager(bot) {
    const agent = {
        bot,
        clearBotLogs: () => { bot.output = ''; bot.interrupt_code = false; },
        requestInterrupt: () => { bot.interrupt_code = true; }
    };
    return new ActionManager(agent);
}

const until = async (check, ms = 2000) => {
    const end = Date.now() + ms;
    while (!check() && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 10));
};

test('stopping sleep wakes the bot and reports that sleep was cut short', async () => {
    const { bot, events } = botBesideABed();
    const actions = manager(bot);
    let slept;
    const running = actions.runAction('sleep', async () => {
        slept = await goToBed(bot);
        return slept;
    });
    try {
        await until(() => bot.isSleeping);
        assert.deepEqual(events, ['sleep']);
        await actions.stop();
        assert.equal((await running).status, 'cancelled');
        assert.equal(bot.isSleeping, false, 'the bot is out of bed as soon as the action stops');
        assert.deepEqual(events, ['sleep', 'wake']);
        await until(() => slept !== undefined);
        assert.equal(slept, false, 'the sleep reports that it was cut short');
        assert.deepEqual(events, ['sleep', 'wake'], 'the bot is woken exactly once');
    } finally {
        bot.isSleeping = false;
    }
});

test('sleeping until morning returns success without issuing an extra wake', async () => {
    const { bot, events } = botBesideABed();
    const actions = manager(bot);
    const running = actions.runAction('sleep', () => goToBed(bot));
    await until(() => bot.isSleeping);
    bot.isSleeping = false;
    const result = await running;
    assert.equal(result.status, 'ok');
    assert.match(result.message, /You have woken up\./);
    assert.deepEqual(events, ['sleep']);
});

function botWaitingForTheServer() {
    const { bot, events } = botBesideABed();
    bot.sleep = () => {
        events.push('sleep');
        return new Promise(resolve => bot.once('sleep', resolve));
    };
    bot.wake = async () => {
        if (!bot.isSleeping) throw new Error('already awake');
        events.push('wake');
    };
    bot.modes.pause = name => events.push(`pause ${name}`);
    const server = {
        putsToBed: () => { bot.isSleeping = true; bot.emit('sleep'); },
        getsUp: () => { bot.isSleeping = false; bot.emit('wake'); },
    };
    guardBotActions(bot);
    return { bot, events, server };
}

const ticks = () => new Promise(resolve => setTimeout(resolve, 50));

test('a late sleep acknowledgement cannot wake or pause over a newer sleep', async () => {
    const { bot, events, server } = botWaitingForTheServer();
    const actions = manager(bot);
    const first = actions.runAction('sleep', () => goToBed(bot));
    await until(() => events.length === 1);
    await actions.stop();
    assert.equal((await first).status, 'cancelled');

    const second = actions.runAction('sleep', () => goToBed(bot));
    try {
        await until(() => events.length === 2);
        assert.deepEqual(events, ['sleep', 'sleep']);
        server.putsToBed();
        await ticks();
        assert.deepEqual(events, ['sleep', 'sleep', 'pause unstuck'], 'the stopped sleep leaves the new sleep alone');
        assert.equal(actions.executing, true, 'the newer sleep remains active');
        await actions.stop();
        assert.deepEqual(events, ['sleep', 'sleep', 'pause unstuck', 'wake']);
        assert.equal((await second).status, 'cancelled');
    } finally {
        server.getsUp();
    }
});

test('a late acknowledgement wakes a cancelled sleep when no newer sleep owns the bed', async () => {
    const { bot, events, server } = botWaitingForTheServer();
    const actions = manager(bot);
    const first = actions.runAction('sleep', () => goToBed(bot));
    await until(() => events.length === 1);
    await actions.stop();
    assert.equal((await first).status, 'cancelled');

    let release;
    const next = actions.runAction('wait', () => new Promise(resolve => { release = resolve; }));
    try {
        await until(() => actions.executing);
        server.putsToBed();
        await ticks();
        assert.deepEqual(events, ['sleep', 'wake'], 'the old sleep gets up once and does not pause the next action');
    } finally {
        release?.();
        await next;
        server.getsUp();
    }
});

test('a rejected newer sleep request preserves the prior pending wake cleanup', async () => {
    const { bot, events, server } = botWaitingForTheServer();
    const actions = manager(bot);
    const first = actions.runAction('sleep', () => goToBed(bot));
    await until(() => events.length === 1);
    await actions.stop();
    assert.equal((await first).status, 'cancelled');

    bot.sleep = async () => {
        events.push('sleep rejected before click');
        throw new Error('the bed request was rejected');
    };
    const second = await actions.runAction('sleep', () => goToBed(bot));
    assert.notEqual(second.status, 'ok');

    server.putsToBed();
    await ticks();
    assert.deepEqual(events, ['sleep', 'sleep rejected before click', 'wake'],
        'the first request still wakes on its late server acknowledgement');
    server.getsUp();
});


test('a later cancelled sleep adopts pending wake cleanup after the older token expires', async () => {
    const { bot, events, server } = botWaitingForTheServer();
    const actions = manager(bot);
    const originalSetTimeout = globalThis.setTimeout;
    const originalClearTimeout = globalThis.clearTimeout;
    const pendingTimers = [];
    let expired = false;
    globalThis.setTimeout = (callback, delay, ...args) => {
        const id = originalSetTimeout(callback, delay, ...args);
        if (delay === 15000) pendingTimers.push({callback, args, id});
        return id;
    };
    try {
        const first = actions.runAction('sleep', () => goToBed(bot));
        await until(() => events.length === 1);
        await actions.stop();
        assert.equal((await first).status, 'cancelled');

        const expiry = pendingTimers[0];
        assert.ok(expiry, 'the cancelled first sleep retains a bounded late-ack cleanup');
        // Expire the original ownership token while no newer accepted sleep owns the bed.
        expiry.callback(...expiry.args);
        expired = true;

        const second = actions.runAction('sleep', () => goToBed(bot));
        await until(() => events.length === 2);
        await actions.stop();
        assert.equal((await second).status, 'cancelled');

        // The second request's listener must adopt the late acknowledgement now that
        // the old token has expired, and issue exactly one wake request.
        server.putsToBed();
        await ticks();
        assert.deepEqual(events, ['sleep', 'sleep', 'wake']);
        server.getsUp();
    } finally {
        globalThis.setTimeout = originalSetTimeout;
        globalThis.clearTimeout = originalClearTimeout;
        if (!expired) {
            for (const timer of pendingTimers) originalClearTimeout(timer.id);
        }
        server.getsUp();
    }
});

test('a stop racing the server sleep acknowledgement wakes the bot only once', async () => {
    const { bot, events, server } = botWaitingForTheServer();
    const actions = manager(bot);
    const running = actions.runAction('sleep', () => goToBed(bot));
    try {
        await until(() => events.length === 1);
        server.putsToBed();
        const stopping = actions.stop();
        assert.deepEqual(events, ['sleep', 'wake'], 'cleanup wakes the bot while the action is released');
        await stopping;
        assert.equal((await running).status, 'cancelled');
        await ticks();
        assert.deepEqual(events, ['sleep', 'wake'], 'the cancelled continuation does not wake twice');
    } finally {
        server.getsUp();
    }
});
