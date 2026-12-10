// SPDX-License-Identifier: CC0-1.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { withAction } from '../src/agent/action_context.js';
import { reportSkillProgress } from '../src/agent/library/skills.js';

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
