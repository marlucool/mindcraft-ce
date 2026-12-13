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
