import test from 'node:test';
import assert from 'node:assert/strict';
import { Prompter } from '../src/models/prompter.js';
import settings from '../src/agent/settings.js';

settings.base_profile = 'assistant';
settings.num_examples = 2;
const profile = { name: 'Bot', model: 'ollama/llama3', cooldown: 0, conversing: 'CONVO: $CONVO' };
const agent = {
    name: 'Bot',
    self_prompter: {isStopped: () => true, prompt: ''},
    history: {memory: ''},
    actions: {currentActionLabel: ''},
    task: {task_id: null},
};
const history = [{role: 'user', content: 'hello'}];
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

test('a newer self-prompt does not discard an in-flight player reply', async () => {
    const prompter = new Prompter(agent, profile);
    let calls = 0;
    prompter.chat_model = {
        async sendRequest() {
            calls++;
            if (calls === 1) { await delay(40); return 'PLAYER_REPLY'; }
            return 'NEWER_REPLY';
        },
    };
    const playerReply = prompter.promptConvo(history, true);
    await delay(8);
    const newerPrompt = prompter.promptConvo(history, false);
    assert.equal(await playerReply, 'PLAYER_REPLY');
    assert.equal(await newerPrompt, 'NEWER_REPLY');
});
test('newer bot/self prompts still supersede older bot/self replies', async () => {
    const prompter = new Prompter(agent, profile);
    let calls = 0;
    prompter.chat_model = {
        async sendRequest() {
            calls++;
            if (calls === 1) { await delay(40); return 'OLD_BOT_REPLY'; }
            return 'NEWER_BOT_REPLY';
        },
    };
    const oldReply = prompter.promptConvo(history, false);
    await delay(8);
    const newerReply = prompter.promptConvo(history, false);
    assert.equal(await oldReply, '');
    assert.equal(await newerReply, 'NEWER_BOT_REPLY');
});
