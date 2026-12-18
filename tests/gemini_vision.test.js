import test from 'node:test';
import assert from 'node:assert/strict';
import { Gemini } from '../src/models/gemini.js';

test('Gemini vision passes its instructions and generation options in the SDK config', async () => {
    const gemini = Object.create(Gemini.prototype);
    gemini.model_name = 'gemini-test';
    gemini.params = { temperature: 0.2, maxOutputTokens: 123 };
    gemini.safetySettings = [];
    let request;
    gemini.genAI = {
        models: {
            async generateContent(value) {
                request = value;
                return { text: 'vision answer' };
            }
        }
    };

    const result = await gemini.sendVisionRequest(
        [{ role: 'user', content: 'describe the image' }],
        'Extract only visible labels.',
        Buffer.from('image')
    );

    assert.equal(result, 'vision answer');
    assert.equal(request.config.systemInstruction, 'Extract only visible labels.');
    assert.equal(request.config.temperature, 0.2);
    assert.equal(request.config.maxOutputTokens, 123);
    assert.equal(request.generationConfig, undefined);
    assert.equal(request.systemInstruction, undefined);
    assert.equal(request.contents.at(-1).parts[0].text, 'Extract only visible labels.');
    assert.equal(request.contents.at(-1).parts[1].inlineData.mimeType, 'image/jpeg');
});

test('Gemini vision uses the same default model as text requests', async () => {
    const gemini = Object.create(Gemini.prototype);
    gemini.model_name = null;
    gemini.params = {};
    gemini.safetySettings = [];
    let request;
    gemini.genAI = {
        models: {
            async generateContent(value) {
                request = value;
                return { text: 'vision answer' };
            }
        }
    };

    await gemini.sendVisionRequest([], 'Describe the image.', Buffer.from('image'));

    assert.equal(request.model, 'gemini-2.5-flash');
});
