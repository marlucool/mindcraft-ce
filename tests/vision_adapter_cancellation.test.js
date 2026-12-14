import test from 'node:test';
import assert from 'node:assert/strict';
import { GPT } from '../src/models/gpt.js';
import { Gemini } from '../src/models/gemini.js';
import { GroqCloudAPI } from '../src/models/groq.js';
import { Claude } from '../src/models/claude.js';

test('OpenAI Responses vision forwards AbortSignal through SDK request options', async () => {
    const provider = Object.create(GPT.prototype);
    provider.model_name = 'gpt-test';
    provider.url = null;
    provider.params = {};
    let received;
    provider.openai = {
        responses: {
            async create(_body, options) {
                received = options;
                return { output_text: 'vision answer' };
            }
        }
    };
    const controller = new AbortController();

    assert.equal(await provider.sendVisionRequest([], 'Describe the image.', Buffer.from('image'), controller.signal), 'vision answer');
    assert.equal(received.signal, controller.signal);
});

test('OpenAI-compatible Chat Completions vision forwards AbortSignal through SDK request options', async () => {
    const provider = Object.create(GPT.prototype);
    provider.model_name = 'local-vision-test';
    provider.url = 'http://127.0.0.1:8080/v1';
    provider.params = {};
    let received;
    provider.openai = {
        chat: {
            completions: {
                async create(_body, options) {
                    received = options;
                    return { choices: [{ finish_reason: 'stop', message: { content: 'vision answer' } }] };
                }
            }
        }
    };
    const controller = new AbortController();

    assert.equal(await provider.sendVisionRequest([], 'Describe the image.', Buffer.from('image'), { signal: controller.signal }), 'vision answer');
    assert.equal(received.signal, controller.signal);
});

test('Gemini vision forwards AbortSignal in GenerateContentConfig', async () => {
    const provider = Object.create(Gemini.prototype);
    provider.model_name = 'gemini-test';
    provider.params = {};
    provider.safetySettings = [];
    let received;
    provider.genAI = {
        models: {
            async generateContent(request) {
                received = request;
                return { text: 'vision answer' };
            }
        }
    };
    const controller = new AbortController();

    assert.equal(await provider.sendVisionRequest([], 'Describe the image.', Buffer.from('image'), controller.signal), 'vision answer');
    assert.equal(received.config.abortSignal, controller.signal);
});

test('Groq vision forwards AbortSignal through SDK request options', async () => {
    const provider = Object.create(GroqCloudAPI.prototype);
    provider.model_name = 'groq-vision-test';
    provider.params = {};
    let received;
    provider.groq = {
        chat: {
            completions: {
                async create(_body, options) {
                    received = options;
                    return { choices: [{ message: { content: 'vision answer' } }] };
                }
            }
        }
    };
    const controller = new AbortController();

    assert.equal(await provider.sendVisionRequest([], 'Describe the image.', Buffer.from('image'), controller.signal), 'vision answer');
    assert.equal(received.signal, controller.signal);
});

test('Claude vision forwards AbortSignal through Anthropic request options', async () => {
    const provider = Object.create(Claude.prototype);
    provider.model_name = 'claude-test';
    provider.params = {};
    let received;
    provider.anthropic = {
        messages: {
            async create(_body, options) {
                received = options;
                return { stop_reason: 'end_turn', content: [{ type: 'text', text: 'vision answer' }] };
            }
        }
    };
    const controller = new AbortController();

    assert.equal(await provider.sendVisionRequest([], 'Describe the image.', Buffer.from('image'), controller.signal), 'vision answer');
    assert.equal(received.signal, controller.signal);
});
