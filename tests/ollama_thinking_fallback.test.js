import test from 'node:test';
import assert from 'node:assert/strict';
import { Ollama, selectResponseText } from '../src/models/ollama.js';

const open = '<think>';
const close = '</think>';

test('keeps only answer text outside a complete reasoning trace', () => {
    assert.equal(selectResponseText(open + 'private reasoning' + close + 'Hello there'), 'Hello there');
});

test('does not expose a response contained only inside a reasoning trace', () => {
    assert.equal(selectResponseText(open + 'private reasoning' + close), '');
});

test('does not expose a separate thinking field', () => {
    assert.equal(selectResponseText('', 'private reasoning'), '');
});

test('drops an incomplete reasoning trace rather than returning it', () => {
    assert.equal(selectResponseText(open + 'private reasoning without a closing tag'), '');
});

test('removes multiple reasoning traces and preserves the external answer', () => {
    assert.equal(selectResponseText(open + 'first' + close + 'Hello' + open + 'second' + close), 'Hello');
});

test('does not change a plain response', () => {
    assert.equal(selectResponseText('Hello there'), 'Hello there');
});

test('sendRequest retries a reasoning-only response and returns a later external answer', async () => {
    const ollama = new Ollama('test-model', 'http://127.0.0.1:1');
    ollama.maxAttempts = 2;
    let calls = 0;
    ollama.send = async () => {
        calls++;
        return calls === 1
            ? {message: {content: open + 'private reasoning' + close, thinking: 'private reasoning'}}
            : {message: {content: 'Hello there', thinking: 'private reasoning'}};
    };

    assert.equal(await ollama.sendRequest([{role: 'user', content: 'hi'}], 'system'), 'Hello there');
    assert.equal(calls, 2);
});

test('sendRequest rejects when every response contains reasoning but no answer', async () => {
    const ollama = new Ollama('test-model', 'http://127.0.0.1:1');
    ollama.maxAttempts = 2;
    let calls = 0;
    ollama.send = async () => {
        calls++;
        return {message: {content: open + 'private reasoning' + close, thinking: 'private reasoning'}};
    };

    await assert.rejects(
        ollama.sendRequest([{role: 'user', content: 'hi'}], 'system'),
        /no usable answer outside its reasoning trace/i
    );
    assert.equal(calls, 2);
});

test('drops the reasoning prefix when a closing-only think tag is returned', () => {
    assert.equal(selectResponseText('private reasoning</think>Hello there'), 'Hello there');
});

test('handles closing-only reasoning tags case-insensitively', () => {
    assert.equal(selectResponseText('private reasoning</THINK>Hello there'), 'Hello there');
});
