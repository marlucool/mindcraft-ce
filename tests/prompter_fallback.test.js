import test from 'node:test';
import assert from 'node:assert/strict';
import { Prompter } from '../src/models/prompter.js';

function makePrompter(primary, backup = null) {
    const prompter = Object.create(Prompter.prototype);
    prompter.chat_model = primary;
    prompter.code_model = primary;
    prompter.backup_model = backup;
    prompter.profile = {
        model: { model: 'primary-model' },
        backup_model: backup ? { model: 'backup-model' } : null
    };
    prompter.usage = { run: async (_purpose, request) => request() };
    return prompter;
}

test('model fallback returns the primary response without calling backup', async () => {
    let primaryCalls = 0;
    let backupCalls = 0;
    const primary = { async sendRequest() { primaryCalls++; return 'primary response'; } };
    const backup = { async sendRequest() { backupCalls++; return 'backup response'; } };

    const result = await makePrompter(primary, backup)._sendWithFallback([], 'prompt');

    assert.equal(result, 'primary response');
    assert.equal(primaryCalls, 1);
    assert.equal(backupCalls, 0);
});

test('model fallback switches to backup after three primary failures', async () => {
    let primaryCalls = 0;
    let backupCalls = 0;
    const primary = { async sendRequest() { primaryCalls++; throw new Error('primary unavailable'); } };
    const backup = { async sendRequest() { backupCalls++; return 'backup response'; } };

    const result = await makePrompter(primary, backup)._sendWithFallback([], 'prompt');

    assert.equal(result, 'backup response');
    assert.equal(primaryCalls, 3);
    assert.equal(backupCalls, 1);
});

test('model fallback propagates failure after both models exhaust retries', async () => {
    let primaryCalls = 0;
    let backupCalls = 0;
    const primary = { async sendRequest() { primaryCalls++; throw new Error('primary unavailable'); } };
    const backup = { async sendRequest() { backupCalls++; throw new Error('backup unavailable'); } };

    await assert.rejects(
        makePrompter(primary, backup)._sendWithFallback([], 'prompt'),
        error => error instanceof AggregateError && error.errors.length === 6
    );
    assert.equal(primaryCalls, 3);
    assert.equal(backupCalls, 3);
});

test('model fallback does not start a request after the conversation is superseded', async () => {
    let primaryCalls = 0;
    const primary = { async sendRequest() { primaryCalls++; return 'should not be called'; } };

    const result = await makePrompter(primary)._sendWithFallback([], 'prompt', primary, 'conversation', () => false);

    assert.equal(result, '');
    assert.equal(primaryCalls, 0);
});

test('memory summaries require a non-empty answer and pass the strict option to the model', async () => {
    let receivedOptions;
    const primary = {
        async sendRequest(_messages, _prompt, _image, options) {
            receivedOptions = options;
            return 'valid summary';
        }
    };
    const prompter = makePrompter(primary);
    prompter.profile.saving_memory = 'summarize';
    prompter.checkCooldown = async () => {};
    prompter.replaceStrings = async () => 'summary prompt';
    prompter._saveLog = async () => {};

    const result = await prompter.promptMemSaving([{ role: 'user', content: 'old turn' }]);

    assert.equal(result, 'valid summary');
    assert.deepEqual(receivedOptions, { throwOnEmpty: true });
});

test('empty required memory summaries are not accepted as successful responses', async () => {
    const primary = {
        async sendRequest() { return ''; }
    };
    const prompter = makePrompter(primary);
    prompter.profile.saving_memory = 'summarize';
    prompter.checkCooldown = async () => {};
    prompter.replaceStrings = async () => 'summary prompt';
    prompter._saveLog = async () => {};

    await assert.rejects(
        prompter.promptMemSaving([{ role: 'user', content: 'old turn' }]),
        AggregateError
    );
});

test('model fallback respects adapter-specific outer retry limits', async () => {
    let primaryCalls = 0;
    let backupCalls = 0;
    const primary = {
        maxPrompterAttempts: 1,
        async sendRequest() { primaryCalls++; throw new Error('primary unavailable'); }
    };
    const backup = {
        maxPrompterAttempts: 2,
        async sendRequest() { backupCalls++; return 'backup response'; }
    };

    const result = await makePrompter(primary, backup)._sendWithFallback([], 'prompt');

    assert.equal(result, 'backup response');
    assert.equal(primaryCalls, 1);
    assert.equal(backupCalls, 1);
});
