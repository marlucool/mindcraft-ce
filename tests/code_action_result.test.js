import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import rootSettings from '../settings.js';
import { setSettings } from '../src/agent/settings.js';
import { getCommand } from '../src/agent/commands/index.js';
import { AugmentTool } from '../src/agent/agents/code.js';
import ExecuteCodeTool from '../src/agent/commands/tools/executeCode.js';
import { ExecutorCodeAgent } from '../src/agent/agents/executor.js';

const newAction = getCommand('!newAction').perform;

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

test('!newAction reports exhausted code generation as failed', async () => {
    setSettings({ ...rootSettings, allow_insecure_coding: true, code_timeout_mins: 0.01 });
    for (const failure of [
        'Code generation failed after 5 attempts.',
        'Action failed, agent would not write code.',
    ]) {
        const agent = {
            coder: { generateCode: async () => failure },
            history: {},
            actions: {
                async runAction(_label, fn) {
                    await fn();
                    return { status: 'ok', success: true, message: '' };
                },
            },
            openChat() {},
        };
        assert.equal(await newAction(agent, 'ignored'), failure);
        const structured = await newAction.structured(agent, 'ignored');
        assert.equal(structured.status, 'failed');
        assert.equal(structured.text, failure);
    }
});


