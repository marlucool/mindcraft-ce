import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SelfPrompter } from '../src/agent/self_prompter.js';

test('self-prompt loop clears its running state after a rejected agent turn', async t => {
    const errors = t.mock.method(console, 'error', () => {});
    const prompter = new SelfPrompter({
        async handleMessage() {
            throw new Error('temporary model or history failure');
        },
        openChat() {}
    });
    prompter.state = 1;
    prompter.prompt = 'continue the task';

    await prompter.startLoop();

    assert.equal(prompter.state, 0);
    assert.equal(prompter.loop_active, false);
    assert.equal(prompter.interrupt, false);
    assert.equal(errors.mock.calls.length, 1);
    assert.match(String(errors.mock.calls[0].arguments[0]), /Self-prompt loop failed/);
});


test('a failed self-prompt stop notification also resets loop state', async t => {
    const errors = t.mock.method(console, 'error', () => {});
    const prompter = new SelfPrompter({
        async handleMessage() { return false; },
        async openChat() { throw new Error('chat transport unavailable'); }
    });
    prompter.state = 1;
    prompter.prompt = 'continue the task';

    await prompter.startLoop();

    assert.equal(prompter.state, 0);
    assert.equal(prompter.loop_active, false);
    assert.equal(prompter.interrupt, false);
    assert.equal(errors.mock.calls.length, 1);
});


test('stop waits for an in-flight self-prompt response before marking the loop stopped', async () => {
    let finishTurn;
    let announceStarted;
    const started = new Promise(resolve => { announceStarted = resolve; });
    const prompter = new SelfPrompter({
        handleMessage() {
            announceStarted();
            return new Promise(resolve => { finishTurn = resolve; });
        },
        openChat() {}
    });
    prompter.state = 1;
    prompter.prompt = 'continue the task';

    const loop = prompter.startLoop();
    await started;
    const stopping = prompter.stop(false);
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(prompter.loop_active, true);
    assert.equal(prompter.state, 0, 'stop commits before waiting for the active turn');
    assert.equal(prompter.shouldInterrupt(true), true);

    finishTurn(false);
    await Promise.all([loop, stopping]);

    assert.equal(prompter.state, 0);
    assert.equal(prompter.loop_active, false);
    assert.equal(prompter.interrupt, false);
});

test('pause waits for an in-flight self-prompt response before marking the loop paused', async () => {
    let finishTurn;
    let announceStarted;
    const started = new Promise(resolve => { announceStarted = resolve; });
    const prompter = new SelfPrompter({
        handleMessage() {
            announceStarted();
            return new Promise(resolve => { finishTurn = resolve; });
        },
        openChat() {},
        actions: {async stop() {}}
    });
    prompter.agent.actions = {async stop() {}};
    prompter.state = 1;
    prompter.prompt = 'continue the task';

    const loop = prompter.startLoop();
    await started;
    const pausing = prompter.pause();
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(prompter.loop_active, true);
    assert.equal(prompter.state, 2, 'pause is visible while the active turn unwinds');
    assert.equal(prompter.shouldInterrupt(true), true);

    finishTurn(false);
    await Promise.all([loop, pausing]);

    assert.equal(prompter.state, 2);
    assert.equal(prompter.loop_active, false);
    assert.equal(prompter.interrupt, false);
});


test('a self-prompt command can stop its own loop without waiting on itself', async () => {
    let prompter;
    prompter = new SelfPrompter({
        async handleMessage() {
            await prompter.stop(false);
            return false;
        },
        openChat() {}
    });
    prompter.state = 1;
    prompter.prompt = 'end this goal';

    await Promise.race([
        prompter.startLoop(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('self-stop deadlocked')), 250))
    ]);

    assert.equal(prompter.state, 0);
    assert.equal(prompter.loop_active, false);
});

test('a self-prompt command can pause its own loop without waiting on itself', async () => {
    let prompter;
    prompter = new SelfPrompter({
        async handleMessage() {
            await prompter.pause();
            return false;
        },
        openChat() {},
        actions: {async stop() {}}
    });
    prompter.state = 1;
    prompter.prompt = 'start a bot conversation';

    await Promise.race([
        prompter.startLoop(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('self-pause deadlocked')), 250))
    ]);

    assert.equal(prompter.state, 2);
    assert.equal(prompter.loop_active, false);
});


test('stop does not join a self-prompt turn queued behind an AgentSystem request', async () => {
    let finishTurn;
    let started;
    const turnStarted = new Promise(resolve => { started = resolve; });
    const prompter = new SelfPrompter({
        handleMessage() {
            started();
            return new Promise(resolve => { finishTurn = resolve; });
        },
        openChat() {}
    });
    prompter.agent.agentSystem = { processing: true };
    prompter.state = 1;
    prompter.prompt = 'continue the task';
    const loop = prompter.startLoop();
    await turnStarted;
    await prompter.stop(false);
    assert.equal(prompter.state, 0);
    assert.equal(prompter.loop_active, true);
    assert.equal(prompter.interrupt, true, 'the queued turn remains marked for cancellation');
    finishTurn(false);
    await loop;
    assert.equal(prompter.loop_active, false);
    assert.equal(prompter.interrupt, false);
});

test('a self-prompt pause keeps its interrupt set until its own turn unwinds', async () => {
    let prompter;
    prompter = new SelfPrompter({
        async handleMessage() {
            await prompter.pause();
            assert.equal(prompter.state, 2);
            assert.equal(prompter.interrupt, true, 'the active turn must still be interrupted');
            return false;
        },
        openChat() {},
        actions: { async stop() {} }
    });
    prompter.state = 1;
    prompter.prompt = 'pause this goal';
    await prompter.startLoop();
    assert.equal(prompter.state, 2);
    assert.equal(prompter.interrupt, false);
    assert.equal(prompter.loop_active, false);
});



test('starting or pausing a replacement goal clears stale accumulated idle time', async () => {
    let finishTurn;
    let started;
    const turnStarted = new Promise(resolve => { started = resolve; });
    const prompter = new SelfPrompter({
        handleMessage() {
            started();
            return new Promise(resolve => { finishTurn = resolve; });
        },
        openChat() {}
    });
    prompter.idle_time = 1800;
    prompter.start('replacement goal');
    assert.equal(prompter.idle_time, 0);
    await turnStarted;
    const stopping = prompter.stop(false);
    finishTurn(false);
    await stopping;

    prompter.idle_time = 1800;
    prompter.setPromptPaused('paused replacement');
    assert.equal(prompter.idle_time, 0);
});

test('a replacement goal keeps the superseded turn interrupted after the shared flag resets', async () => {
    const oldTurn = Promise.withResolvers();
    const oldStarted = Promise.withResolvers();
    const newTurn = Promise.withResolvers();
    const newStarted = Promise.withResolvers();
    let oldContinuation;
    let calls = 0;
    const prompter = new SelfPrompter({
        handleMessage(_source, _message, _maxResponses, shouldContinue) {
            calls++;
            if (calls === 1) {
                oldContinuation = shouldContinue;
                oldStarted.resolve();
                return oldTurn.promise;
            }
            newStarted.resolve();
            return newTurn.promise;
        },
        openChat() {}
    });
    prompter.cooldown = 10000;
    prompter.start('old goal');
    const oldLoop = prompter.startLoop();
    await oldStarted.promise;

    prompter.start('replacement goal');
    assert.equal(prompter.interrupt, false, 'new goal clears the shared interrupt flag');
    assert.equal(oldContinuation(), false, 'old turn remains stale by operation generation');

    oldTurn.resolve(false);
    await newStarted.promise;
    assert.equal(prompter.prompt, 'replacement goal');
    const stopping = prompter.stop(false);
    newTurn.resolve(false);
    await Promise.all([oldLoop, stopping]);
    assert.equal(prompter.state, 0);
});

test('a newer self-prompt goal survives an earlier loop turn failing while it stops', async () => {
    let finishOldTurn;
    let finishNewTurn;
    let announceOldStarted;
    let announceNewStarted;
    const oldStarted = new Promise(resolve => { announceOldStarted = resolve; });
    const newStarted = new Promise(resolve => { announceNewStarted = resolve; });
    let calls = 0;
    const prompter = new SelfPrompter({
        handleMessage() {
            calls++;
            if (calls === 1) {
                announceOldStarted();
                return new Promise((_, reject) => { finishOldTurn = reject; });
            }
            if (calls === 2) {
                announceNewStarted();
                return new Promise(resolve => { finishNewTurn = resolve; });
            }
            return false;
        },
        openChat() {}
    });
    prompter.state = 1;
    prompter.prompt = 'old goal';

    const oldLoop = prompter.startLoop();
    await oldStarted;
    const oldStop = prompter.stop(false);
    await new Promise(resolve => setImmediate(resolve));

    prompter.start('new goal');
    finishOldTurn(new Error('old model request failed'));

    await Promise.race([
        newStarted,
        new Promise((_, reject) => setTimeout(() => reject(new Error('new goal did not restart')), 500))
    ]);
    assert.equal(prompter.prompt, 'new goal');
    assert.equal(prompter.state, 1);

    const newStop = prompter.stop(false);
    finishNewTurn(false);
    await Promise.all([oldLoop, oldStop, newStop]);

    assert.equal(prompter.state, 0);
    assert.equal(prompter.loop_active, false);
    assert.equal(prompter.interrupt, false);
});

test('a superseded third no-command turn does not announce a stop for the replacement goal', async () => {
    const oldTurn = Promise.withResolvers();
    const oldStarted = Promise.withResolvers();
    const replacementTurn = Promise.withResolvers();
    const announcements = [];
    const prompts = [];
    const prompter = new SelfPrompter({
        async handleMessage(_source, message) {
            prompts.push(message);
            if (prompts.length === 3) {
                oldStarted.resolve();
                return oldTurn.promise;
            }
            if (prompts.length === 4) return replacementTurn.promise;
            return false;
        },
        openChat: async message => { announcements.push(message); }
    });
    prompter.prompt = 'old goal';
    const oldLoop = prompter.startLoop();
    await oldStarted.promise;

    prompter.start('replacement goal');
    oldTurn.resolve(false);
    await oldLoop;

    assert.deepEqual(announcements, []);
    assert.match(prompts[3], /replacement goal/);
    assert.equal(prompter.isActive(), true);
    const stopping = prompter.stop(false);
    replacementTurn.resolve(false);
    await stopping;
});
