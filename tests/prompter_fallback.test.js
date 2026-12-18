import test from 'node:test';
import assert from 'node:assert/strict';
import { Prompter, resolveBackupModelPurposes } from '../src/models/prompter.js';
import { UsageMeter } from '../src/models/usage.js';

function makePrompter(primary, backup = null) {
    const prompter = Object.create(Prompter.prototype);
    prompter.chat_model = primary;
    prompter.code_model = primary;
    prompter.backup_model = backup;
    // Unit tests opt into every purpose unless a test narrows this trust boundary.
    prompter.backup_model_purposes = new Set(['chat', 'conversation', 'memory summary']);
    // These state fields are initialized by the constructor in production. The tests
    // intentionally use a lightweight prototype fixture, so provide the vision state too.
    prompter.roleEpochs = new Map();
    prompter.pendingControllers = new Set();
    prompter.cancelEpoch = 0;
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

test('fallback preserves adapter default third arguments and passes options fourth', async () => {
    let received;
    const primary = {
        async sendRequest(...args) {
            received = args;
            return 'valid response';
        }
    };
    const prompter = makePrompter(primary);
    const options = { signal: new AbortController().signal };
    const result = await prompter._sendWithFallback([], 'prompt', primary, 'chat', null, options);

    assert.equal(result, 'valid response');
    assert.equal(received[2], undefined);
    assert.equal(received[3], options);
});

test('provider failure sentinel triggers backup instead of being accepted as a response', async () => {
    let primaryCalls = 0;
    let backupCalls = 0;
    const primary = {
        async sendRequest() {
            primaryCalls++;
            return 'My brain disconnected, try again.';
        }
    };
    const backup = {
        async sendRequest() {
            backupCalls++;
            return 'backup response';
        }
    };

    const result = await makePrompter(primary, backup)._sendWithFallback([], 'prompt');

    assert.equal(result, 'backup response');
    assert.equal(primaryCalls, 3);
    assert.equal(backupCalls, 1);
});

test('provider failure sentinel is rejected when no backup is configured', async () => {
    const primary = {
        async sendRequest() {
            return 'An unexpected error occurred, please try again.';
        }
    };

    await assert.rejects(
        makePrompter(primary)._sendWithFallback([], 'prompt'),
        error => error instanceof AggregateError && error.errors.length === 3
    );
});

test('additional provider exhaustion messages trigger backup fallback', async () => {
    for (const failure of ['No response data.', 'I thought too hard, sorry, try again.']) {
        let backupCalls = 0;
        const primary = { async sendRequest() { return failure; } };
        const backup = {
            async sendRequest() {
                backupCalls++;
                return 'backup response';
            }
        };

        const result = await makePrompter(primary, backup)._sendWithFallback([], 'prompt');

        assert.equal(result, 'backup response');
        assert.equal(backupCalls, 1);
    }
});

test('conversation does not multiply a terminal provider fallback sequence', async () => {
    const prompter = makePrompter({});
    let requests = 0;
    prompter.profile.conversing = 'chat prompt';
    prompter.checkCooldown = async () => {};
    prompter.replaceStrings = async () => 'prepared prompt';
    prompter._saveLog = async () => {};
    prompter._sendWithFallback = async () => {
        requests++;
        throw new AggregateError([new Error('provider sequence exhausted')]);
    };
    prompter.agent = { name: 'Bot' };

    const result = await prompter.promptConvo([{ role: 'user', content: 'hello' }], true);

    assert.equal(result, '', 'provider exhaustion is not assistant-visible text');
    assert.equal(requests, 1, 'do not re-run an already exhausted primary/backup sequence');
});

test('fallback discards reasoning-only output and returns only the external answer', async () => {
    let primaryCalls = 0;
    let backupCalls = 0;
    const primary = {
        async sendRequest() {
            primaryCalls++;
            return '<think>private reasoning only';
        }
    };
    const backup = {
        async sendRequest() {
            backupCalls++;
            return '<think>private backup reasoning</think>visible backup answer';
        }
    };

    const result = await makePrompter(primary, backup)._sendWithFallback([], 'prompt');

    assert.equal(result, 'visible backup answer');
    assert.equal(primaryCalls, 3);
    assert.equal(backupCalls, 1);
});


test('conversation abstention tab is preserved and does not trigger backup', async () => {
    let primaryCalls = 0;
    let backupCalls = 0;
    const primary = { async sendRequest() { primaryCalls++; return '\t'; } };
    const backup = { async sendRequest() { backupCalls++; return 'backup response'; } };
    const prompter = makePrompter(primary, backup);

    const result = await prompter._sendWithFallback([], 'prompt', primary, 'conversation');

    assert.equal(result, '\t');
    assert.equal(primaryCalls, 1);
    assert.equal(backupCalls, 0);
});

test('a scoped backup does not receive coding or memory-summary prompts by default', async () => {
    let backupCalls = 0;
    const primary = { async sendRequest() { throw new Error('primary unavailable'); } };
    const backup = { async sendRequest() { backupCalls++; return 'backup response'; } };
    const prompter = makePrompter(primary, backup);
    prompter.backup_model_purposes = new Set(['conversation', 'bot responder']);

    await assert.rejects(
        prompter._sendWithFallback([], 'private code prompt', primary, 'coding'),
        AggregateError
    );
    await assert.rejects(
        prompter._sendWithFallback([], 'private memory prompt', primary, 'memory summary'),
        AggregateError
    );
    assert.equal(backupCalls, 0);
});

test('exhausted conversation requests return no assistant text to store or route', async () => {
    const prompter = makePrompter({ async sendRequest() { throw new Error('provider unavailable'); } });
    prompter.profile.conversing = 'chat prompt';
    prompter.checkCooldown = async () => {};
    prompter.replaceStrings = async () => 'prepared prompt';
    prompter._saveLog = async () => {};
    prompter.agent = { name: 'Bot' };
    prompter._sendWithFallback = async () => { throw new AggregateError([new Error('provider unavailable')]); };

    assert.equal(await prompter.promptConvo([{role:'user',content:'hello'}], true), '');
});

test('coding lock is released when preparation fails before the model request', async () => {
    const prompter = makePrompter({ async sendRequest() { return 'unused'; } });
    prompter.profile.coding = 'coding prompt';
    prompter.checkCooldown = async () => {};
    prompter.replaceStrings = async () => { throw new Error('prompt preparation failed'); };

    await assert.rejects(prompter.promptCoding([]), /prompt preparation failed/);
    assert.equal(prompter.awaiting_coding, false);
});

test('vision provider failure sentinels are raised as errors, not returned as analysis', async () => {
    const prompter = makePrompter({});
    prompter.vision_model = {
        async sendVisionRequest() { return 'My brain disconnected, try again.'; }
    };
    prompter.checkCooldown = async () => {};
    prompter.replaceStrings = async () => 'vision prompt';
    prompter.usage = { run: async (_role, request) => request() };

    await assert.rejects(prompter.promptVision([], Buffer.from('image')), /no usable response/);
});


test('conversation fallback does not start another provider after the caller invalidates the turn', async () => {
    let allowed = true;
    let primaryCalls = 0;
    let backupCalls = 0;
    const primary = {
        async sendRequest() {
            primaryCalls++;
            allowed = false;
            throw new Error('primary unavailable');
        }
    };
    const backup = {
        async sendRequest() {
            backupCalls++;
            return 'stale backup answer';
        }
    };
    const prompter = makePrompter(primary, backup);
    prompter.profile.conversing = 'conversation prompt';
    prompter.checkCooldown = async () => {};
    prompter.replaceStrings = async () => 'prepared prompt';
    prompter._saveLog = async () => {};
    prompter.agent = {name: 'Bot'};

    const result = await prompter.promptConvo(
        [{role:'user',content:'old message'}],
        true,
        () => allowed
    );

    assert.equal(result, '');
    assert.equal(primaryCalls, 1);
    assert.equal(backupCalls, 0);
});


test('backup purpose sharing is disabled unless explicitly allowed in the profile', () => {
    assert.deepEqual([...resolveBackupModelPurposes({})], []);
    assert.deepEqual([...resolveBackupModelPurposes({backup_model_purposes:['conversation']})], ['conversation']);
    assert.throws(() => resolveBackupModelPurposes({backup_model_purposes:'conversation'}), /must be an array/);
});


test('an unpriced backup is blocked before dispatch through the real fallback path', async () => {
    const meter = new UsageMeter({ usd_per_session: 1 });
    let backupCalls = 0;
    const primary = {
        maxPrompterAttempts: 1,
        async sendRequest() { throw new Error('primary unavailable'); }
    };
    const backup = {
        maxPrompterAttempts: 1,
        async sendRequest() {
            backupCalls++;
            return 'backup must not be dispatched';
        }
    };
    meter.instrument(backup, null);
    const prompter = makePrompter(primary, backup);
    prompter.usage = meter;
    prompter.backup_model_purposes = new Set(['conversation']);

    await assert.rejects(
        prompter._sendWithFallback([], 'private conversation', primary, 'conversation'),
        error => error instanceof AggregateError &&
            error.errors.some(item => item.code === 'budget_unpriced')
    );
    assert.equal(backupCalls, 0, 'unpriced backup must be blocked before reaching its provider');
    assert.equal(meter.snapshot().calls, 0);
    assert.equal(meter.snapshot().unpriced_calls, 0);
});
