// SPDX-License-Identifier: CC0-1.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { withAction } from '../src/agent/action_context.js';
import { reportSkillProgress } from '../src/agent/library/skills.js';
test('reports skill progress for the current action', () => {
    const bot = new EventEmitter(), events = [];
    bot.on('skill_progress', event => events.push(event));
    const owner = {bot,signal:new AbortController().signal,cleanups:new Set()};
    assert.equal(withAction(owner, () => reportSkillProgress(bot, 'Crafted oak planks.')), true);
    assert.deepEqual(events, [{message:'Crafted oak planks.'}]);
});
test('does not report progress after the owning action is aborted', () => {
    const bot = new EventEmitter(), events = [], controller = new AbortController();
    bot.on('skill_progress', event => events.push(event));
    const owner = {bot,signal:controller.signal,cleanups:new Set()};
    controller.abort(new Error('Action cancelled'));
    assert.equal(withAction(owner, () => reportSkillProgress(bot, 'Late completion.')), false);
    assert.deepEqual(events, []);
});
