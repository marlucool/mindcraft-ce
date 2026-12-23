import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import rootSettings from '../settings.js';
import { setSettings } from '../src/agent/settings.js';
import { actionsList } from '../src/agent/commands/actions.js';
import { AugmentTool } from '../src/agent/agents/code.js';

const newAction = actionsList.find(command => command.name === '!newAction');

test('!newAction returns ActionManager timeout status to native tools and timeout text to legacy callers', async () => {
    setSettings({ ...rootSettings, allow_insecure_coding: true, code_timeout_mins: 0.01 });
    const timedOut = {
        status: 'failed', success: false, interrupted: true, timedout: true,
        message: 'Action timed out after 0.01 minutes.',
    };
    const agent = {
        actions: { runAction: async () => timedOut },
        openChat() {},
    };

    assert.equal(await newAction(agent, 'ignored'), timedOut.message);
    assert.equal(await newAction.structured(agent, 'ignored'), timedOut);
});

test('!newAction preserves generated output on success', async () => {
    setSettings({ ...rootSettings, allow_insecure_coding: true, code_timeout_mins: 0.01 });
    const agent = {
        coder: { generateCode: async () => 'Generated action completed.' },
        history: {},
        actions: {
            async runAction(_label, fn) {
                await fn();
                return { status: 'ok', success: true, message: '' };
            },
        },
        openChat() {},
    };

    assert.deepEqual(await newAction.structured(agent, 'ignored'), {
        status: 'ok', text: 'Generated action completed.',
    });
});

test('generated augment calls preserve ActionManager failure status', async () => {
    const bot = new EventEmitter();
    bot.interrupt_code = false;
    const timedOut = {
        status: 'failed', success: false, interrupted: true, timedout: true,
        message: 'Augment timed out.',
    };
    const agent = { bot, actions: { runAction: async () => timedOut } };
    const augment = new AugmentTool('testAugment', 'test', [], '', 0.01);

    assert.equal(await augment.execute(agent), timedOut);
});
