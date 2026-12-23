// SPDX-License-Identifier: CC0-1.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { ExecutorCodeAgent } from '../src/agent/agents/executor.js';
import { setSettings } from '../src/agent/settings.js';

// When a code generation is cancelled — the action was aborted, or a newer command took
// over the bot — that is terminal for the request. The executor must stop and report an
// interruption rather than retrying a call that is already dead.
function cancelledAgent(error) {
    setSettings({ building_tools: true, allow_insecure_coding: true });
    let requests = 0;
    const agent = {
        bot: { interrupt_code: false },
        prompter: {
            code_model: 'test-model',
            requestTools: () => {
                requests++;
                return Promise.reject(error);
            },
        },
    };
    return { agent, count: () => requests };
}

test('an aborted generation stops the executor without retrying', async () => {
    const err = new Error('The operation was aborted');
    err.name = 'AbortError';
    const { agent, count } = cancelledAgent(err);
    const result = await new ExecutorCodeAgent(agent).executeTask('inspect', '', { structured: false });
    assert.equal(result, 'Code execution interrupted.');
    assert.equal(count(), 1, 'a cancelled generation is not retried');
});

test('an error coded as cancelled also stops the executor', async () => {
    const err = new Error('cancelled');
    err.code = 'cancelled';
    const { agent, count } = cancelledAgent(err);
    const result = await new ExecutorCodeAgent(agent).executeTask('inspect', '', { structured: false });
    assert.equal(result, 'Code execution interrupted.');
    assert.equal(count(), 1);
});

test('an ordinary error still retries up to the attempt limit', async () => {
    const { agent, count } = cancelledAgent(new Error('transient network blip'));
    const result = await new ExecutorCodeAgent(agent).executeTask('inspect', '', { structured: false });
    assert.equal(count(), 3, 'ordinary failures still use all attempts');
    assert.equal(result, 'Code execution failed after 3 attempts. Last error: LLM call failed: transient network blip');
});

test('native tool execution keeps cancellation as a structured result', async () => {
    const err = new Error('The operation was aborted');
    err.name = 'AbortError';
    const { agent, count } = cancelledAgent(err);
    const result = await new ExecutorCodeAgent(agent).executeTask('inspect', '', { structured: true });
    assert.equal(result.status, 'cancelled');
    assert.match(result.text, /interrupted|cancelled/i);
    assert.equal(count(), 1);
});

test('native tool execution keeps exhausted generation failures structured', async () => {
    const { agent, count } = cancelledAgent(new Error('transient network blip'));
    const result = await new ExecutorCodeAgent(agent).executeTask('inspect', '', { structured: true });
    assert.equal(count(), 3);
    assert.equal(result.status, 'failed');
    assert.match(result.text, /Code execution failed after 3 attempts/);
});
