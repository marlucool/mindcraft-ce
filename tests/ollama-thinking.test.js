import test from 'node:test';
import assert from 'node:assert/strict';
import { selectResponseText } from '../src/models/ollama.js';

test('keeps ordinary response text outside a think block', () => {
    assert.equal(selectResponseText('Hello. <think>private reasoning</think>', ''), 'Hello.');
});

test('falls back to the answer contained entirely inside think tags', () => {
    assert.equal(selectResponseText('<think>Here is the answer.</think>', ''), 'Here is the answer.');
});

test('uses Ollama separate thinking field when content is empty', () => {
    assert.equal(selectResponseText('', 'Answer from thinking field.'), 'Answer from thinking field.');
});

test('prefers visible content over separate thinking field', () => {
    assert.equal(selectResponseText('Visible answer.', 'Reasoning text.'), 'Visible answer.');
});

test('uses separate thinking when content is omitted', () => {
    assert.equal(selectResponseText(undefined, 'Answer with no content field.'), 'Answer with no content field.');
});
