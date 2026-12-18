// SPDX-License-Identifier: CC0-1.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { withAction } from '../src/agent/action_context.js';
import { reportSkillProgress } from '../src/agent/library/skills.js';
import { ActionManager } from '../src/agent/action_runtime.js';
import { ProgressTracker } from '../src/agent/progress.js';

test('reports skill progress for the current action', () => {
    const bot = new EventEmitter();
    const events = [];
    bot.on('skill_progress', event => events.push(event));
    const owner = { bot, signal: new AbortController().signal, cleanups: new Set() };

    const result = withAction(owner, () => reportSkillProgress(bot, 'Crafted oak planks.'));

    assert.equal(result, true);
    assert.deepEqual(events, [{ message: 'Crafted oak planks.' }]);
});

test('does not report progress after the owning action is aborted', () => {
    const bot = new EventEmitter();
    const events = [];
    bot.on('skill_progress', event => events.push(event));
    const controller = new AbortController();
    const owner = { bot, signal: controller.signal, cleanups: new Set() };
    controller.abort(new Error('Action cancelled'));

    const result = withAction(owner, () => reportSkillProgress(bot, 'Late completion.'));

    assert.equal(result, false);
    assert.deepEqual(events, []);
});


test('skill checkpoints refresh the ActionManager watchdog through the agent event wiring', () => {
    let now = 0;
    const bot = new EventEmitter();
    const actions = new ActionManager({ bot });
    actions.progress = new ProgressTracker(() => now);
    // This is the same listener the Agent installs during bot initialization.
    bot.on('skill_progress', ({ message }) => actions.reportProgress(message));
    const progressEvents = [];
    bot.on('action_progress', event => progressEvents.push(event));

    const controller = new AbortController();
    const owner = { bot, signal: controller.signal, cleanups: new Set() };
    now = 25_000;
    const reported = withAction(owner, () => reportSkillProgress(bot, 'Crafting oak planks (2/4).'));

    assert.equal(reported, true);
    assert.equal(actions.progress.message, 'Crafting oak planks (2/4).');
    assert.equal(actions.progress.updatedAt, now);
    assert.equal(actions.progress.healthy(20_000), true);
    assert.deepEqual(progressEvents, [{
        action: '',
        message: 'Crafting oak planks (2/4).'
    }]);
});
