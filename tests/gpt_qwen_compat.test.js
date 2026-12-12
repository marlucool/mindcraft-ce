// SPDX-License-Identifier: CC0-1.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { applyLocalModelOptions, extractCompletionText } from '../src/models/gpt_utils.js';

test('Qwen local requests disable thinking and preserve other template options', () => {
    const request = {
        temperature: 0.2,
        chat_template_kwargs: { custom_option: true, enable_thinking: true },
    };
    assert.equal(applyLocalModelOptions('Qwen3.5-9B-Q4_K_M', request), request);
    assert.deepEqual(request.chat_template_kwargs, { custom_option: true, enable_thinking: false });
    assert.equal(request.temperature, 0.2);
});

test('non-Qwen requests are unchanged', () => {
    const request = { temperature: 0.2 };
    assert.equal(applyLocalModelOptions('llama-3.1-8b', request), request);
    assert.deepEqual(request, { temperature: 0.2 });
});

test('completion extraction prefers visible message content', () => {
    assert.equal(extractCompletionText({
        choices: [{ message: { content: '!goToCoordinates(1, 2, 3)', reasoning_content: 'internal text' } }],
    }), '!goToCoordinates(1, 2, 3)');
});

test('completion extraction combines visible text content parts', () => {
    assert.equal(extractCompletionText({
        choices: [{ message: { content: [{ type: 'text', text: 'first' }, { type: 'text', text: 'second' }] } }],
    }), 'first\nsecond');
});

test('completion extraction never substitutes reasoning_content for a missing answer', () => {
    assert.equal(extractCompletionText({
        choices: [{ message: { content: '', reasoning_content: '!moveAway(5)' } }],
    }), '');
});
