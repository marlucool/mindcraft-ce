import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import manager from '../src/agent/conversation.js';

function deferred() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
}

function setup(t, overrides = {}) {
    const responses = [];
    manager.convos = {};
    manager.activeConversation = null;
    manager._stopMonitor();
    const agent = {
        name: 'TestBot', last_sender: null,
        isIdle: () => false,
        actions: { currentActionLabel: 'action:dig' },
        self_prompter: { isActive: () => false, isPaused: () => false },
        prompter: { promptShouldRespondToBot: () => Promise.resolve(true) },
        history: { add: () => Promise.resolve() },
        handleMessage: (sender, message) => {
            responses.push({ sender, message });
            return Promise.resolve();
        },
        ...overrides,
    };
    manager.initAgent(agent);
    t.after(() => {
        for (const convo of Object.values(manager.convos)) convo.clearTimer();
        manager._stopMonitor();
    });
    return { agent, responses };
}

test('ending a conversation invalidates an outstanding model decision', async t => {
    const decision = deferred();
    const { responses } = setup(t, {
        prompter: { promptShouldRespondToBot: () => decision.promise },
    });
    const pending = manager.receiveFromBot('OtherBot', { message: 'hello', start: true });
    manager.endConversation('OtherBot');
    decision.resolve(true);
    await pending;
    assert.equal(manager._getConvo('OtherBot').inMessageTimer, null);
    assert.equal(manager.inConversation('OtherBot'), false);
    assert.deepEqual(responses, []);
});

test('restarting a conversation prevents the old decision from scheduling', async t => {
    const decision = deferred();
    const { agent, responses } = setup(t, {
        prompter: { promptShouldRespondToBot: () => decision.promise },
    });
    const pending = manager.receiveFromBot('OtherBot', { message: 'old', start: true });
    agent.isIdle = () => true;
    await manager.receiveFromBot('OtherBot', { message: 'new', start: true });
    const timer = manager._getConvo('OtherBot').inMessageTimer;
    decision.resolve(true);
    await pending;
    assert.equal(manager._getConvo('OtherBot').inMessageTimer, timer);
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.deepEqual(responses, [{ sender: 'OtherBot', message: '(FROM OTHER BOT)new' }]);
});

test('a newer message supersedes a slower response decision', async t => {
    const decision = deferred();
    let requests = 0;
    setup(t, { prompter: { promptShouldRespondToBot: () => ++requests === 1 ? decision.promise : Promise.resolve(false) } });
    const pending = manager.receiveFromBot('OtherBot', { message: 'first', start: true });
    await manager.receiveFromBot('OtherBot', { message: 'second' });
    decision.resolve(true);
    await pending;
    const convo = manager._getConvo('OtherBot');
    assert.equal(convo.inMessageTimer, null);
    assert.deepEqual(convo.in_queue.map(pack => pack.message), ['first', 'second']);
});

test('a busy status message schedules a replacement response when the current action becomes idle', async t => {
    let idle = false;
    const bot = new EventEmitter();
    const { agent, responses } = setup(t, {
        bot,
        isIdle: () => idle,
        actions: { currentActionLabel: 'action:collectBlocks' },
    });

    await manager.receiveFromBot('OtherBot', {
        message: '!collectBlocks',
        start: true,
    });

    const convo = manager._getConvo('OtherBot');
    assert.equal(convo.inMessageTimer, null, 'do not interrupt the active action with an immediate response');
    assert.ok(convo.deferredIdleTimer, 'retain a timer that checks when the full agent becomes idle');

    idle = true;
    // TaskAgent completion does not guarantee a Mineflayer idle event.
    await new Promise(resolve => setTimeout(resolve, 350));
    assert.equal(convo.inMessageTimer, null, 'the response timer is cleared after dispatch');
    assert.equal(convo.deferredIdleTimer, null, 'the deferred idle timer is cleared after dispatch');
    assert.deepEqual(responses, [{
        sender: 'OtherBot',
        message: '(FROM OTHER BOT)!collectBlocks'
    }]);
});

test('ending a conversation removes its deferred idle continuation', async t => {
    let idle = false;
    const bot = new EventEmitter();
    const { agent } = setup(t, {
        bot,
        isIdle: () => idle,
        actions: { currentActionLabel: 'action:collectBlocks' },
    });

    await manager.receiveFromBot('OtherBot', { message: '!collectBlocks', start: true });
    const convo = manager._getConvo('OtherBot');
    assert.ok(convo.deferredIdleTimer);

    manager.endConversation('OtherBot');
    idle = true;
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(convo.inMessageTimer, null);
    assert.equal(convo.deferredIdleTimer, null);
});

test('ending during a self-prompter pause cannot schedule an inbound response', async t => {
    const pause = deferred();
    setup(t, {
        isIdle: () => true,
        self_prompter: { isActive: () => true, isPaused: () => false, pause: () => pause.promise },
    });
    const pending = manager.receiveFromBot('OtherBot', { message: 'hello', start: true });
    manager.endConversation('OtherBot');
    pause.resolve();
    await pending;
    assert.equal(manager._getConvo('OtherBot').inMessageTimer, null);
    assert.equal(manager.inConversation('OtherBot'), false);
});

test('ending during an outbound start pause cannot restart the conversation', async t => {
    const pause = deferred();
    setup(t, {
        self_prompter: { isActive: () => true, isPaused: () => false, pause: () => pause.promise },
    });
    const pending = manager.startConversation('OtherBot', 'hello');
    manager.endConversation('OtherBot');
    pause.resolve();
    await pending;
    assert.equal(manager.inConversation('OtherBot'), false);
    assert.equal(manager.activeConversation, null);
});


test('ending a bot conversation saves the complete queued transcript', async t => {
    const saved = [];
    setup(t, {
        history: {
            async add(name, message) { saved.push({name, message}); },
            async save() { saved.push('saved'); }
        }
    });
    const convo = manager._getConvo('OtherBot');
    convo.queue({message:'first queued message'});
    convo.queue({message:'second queued message'});
    convo.active = true;
    manager.activeConversation = convo;

    manager.endConversation('OtherBot');
    await new Promise(resolve => setImmediate(resolve));

    assert.deepEqual(saved, [
        {name:'OtherBot', message:'first queued message\nsecond queued message'},
        'saved'
    ]);
});

test('a newer ordinary message supersedes only the reply, not the admitted inbound message', async t => {
    let responseGuard;
    let inputGuard;
    setup(t, {
        isIdle: () => true,
        handleMessage: (...args) => {
            responseGuard = args[3];
            inputGuard = args[4];
            return Promise.resolve();
        }
    });

    await manager.receiveFromBot('OtherBot', {message:'hello', start:true});
    await new Promise(resolve => setTimeout(resolve, 250));

    assert.equal(typeof responseGuard, 'function');
    assert.equal(typeof inputGuard, 'function');
    assert.equal(responseGuard(), true);
    assert.equal(inputGuard(), true);

    await manager.receiveFromBot('OtherBot', {message:'a newer message'});
    assert.equal(responseGuard(), false, 'the old reply is superseded');
    assert.equal(inputGuard(), true, 'the admitted input remains valid for history');

    manager.endConversation('OtherBot');
    assert.equal(inputGuard(), false, 'an explicit conversation end invalidates pending input');
});
