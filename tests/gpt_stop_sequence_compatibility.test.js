import test from 'node:test';
import assert from 'node:assert/strict';
import { supportsStopSequences } from '../src/models/gpt.js';

test('disables stop sequences for OpenAI reasoning model families', () => {
    for (const model of ['o1', 'o1-preview', 'o3-mini', 'gpt-5', 'gpt-5.4-mini', 'openai/gpt-5.4-mini']) {
        assert.equal(supportsStopSequences(model), false, model);
    }
});

test('keeps stop sequences for unrelated model names containing the digit five', () => {
    for (const model of ['gpt-4.1', 'deepseek-v3.5', 'qwen3.5-27b', 'llama-3.5-instruct', 'custom-model-5']) {
        assert.equal(supportsStopSequences(model), true, model);
    }
});

test('handles missing and whitespace-padded model names safely', () => {
    assert.equal(supportsStopSequences(undefined), true);
    assert.equal(supportsStopSequences('  gpt-5.4-mini  '), false);
});
