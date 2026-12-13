import test from 'node:test';
import assert from 'node:assert/strict';
import { stripThinking } from '../src/utils/text.js';

test('stripThinking preserves answer text after a complete reasoning trace', () => {
    assert.equal(stripThinking('<think>private reasoning</think>visible answer'), 'visible answer');
});

test('stripThinking discards an incomplete reasoning trace through end of response', () => {
    assert.equal(stripThinking('visible preface <think>private reasoning without close'), 'visible preface');
});

test('stripThinking removes stray close tags and handles multiple traces', () => {
    assert.equal(stripThinking('</think>answer<think>private</think>tail'), 'answertail');
});

test('stripThinking handles non-string and plain model output', () => {
    assert.equal(stripThinking(null), '');
    assert.equal(stripThinking('plain answer'), 'plain answer');
});


test('stripThinking preserves the legacy tab abstention sentinel', () => {
    assert.equal(stripThinking('\t'), '\t');
});
