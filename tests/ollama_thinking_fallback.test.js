import test from 'node:test';
import assert from 'node:assert/strict';
import { Ollama, selectResponseText } from '../src/models/ollama.js';

const open = '<think>';
const close = '</think>';

test('keeps the answer outside the reasoning trace', () => {
    assert.equal(selectResponseText(open + 'thinking out loud' + close + 'Hello there'), 'Hello there');
});

test('uses a response contained only inside a reasoning trace as a fallback', () => {
    assert.equal(selectResponseText(open + 'Hello from the bot' + close), 'Hello from the bot');
});

test('joins multiple reasoning traces when no outside answer exists', () => {
    assert.equal(selectResponseText(open + 'first' + close + open + 'second' + close), 'first\nsecond');
});

test('uses the separate thinking field when message content is empty', () => {
    assert.equal(selectResponseText('', 'I should greet the player.'), 'I should greet the player.');
});

test('does not change a plain response', () => {
    assert.equal(selectResponseText('Hello there'), 'Hello there');
});

test('sendRequest returns a response contained inside the reasoning trace', async () => {
    const ollama = new Ollama('test-model', 'http://127.0.0.1:1');
    ollama.send = async () => ({message: {content: open + 'Hello there' + close}});
    assert.equal(await ollama.sendRequest([{role: 'user', content: 'hi'}], 'system'), 'Hello there');
});

test('sendRequest uses the separate thinking field when content is empty', async () => {
    const ollama = new Ollama('test-model', 'http://127.0.0.1:1');
    ollama.send = async () => ({message: {content: '', thinking: 'I should greet the player.'}});
    assert.equal(await ollama.sendRequest([{role: 'user', content: 'hi'}], 'system'), 'I should greet the player.');
});
