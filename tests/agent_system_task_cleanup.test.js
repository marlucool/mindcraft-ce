import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AgentSystem } from '../src/agent/agents/system.js';

test('task completion catches a failed history save without rejecting its detached promise', async t => {
    const system = Object.create(AgentSystem.prototype);
    system.now = () => 1000;
    system.agent = {
        prompter: {
            model_selection: {enabled:false},
            selectTaskModel() {}
        },
        bot: {},
        history: {
            async save() { throw new Error('disk full'); }
        }
    };
    let finishTask;
    system.task = {
        cancelJob: false,
        lastResults: [],
        performTask() { return new Promise(resolve => { finishTask = resolve; }); }
    };
    system.brain = {recordTaskOutcome() {}};
    system.activeTask = null;
    system.currentDirective = null;
    system.lastDirective = null;
    system.lastFingerprint = '';
    system.retasks = 0;
    system.generation = 0;
    system.ready = false;
    system.fingerprint = () => 'inventory';
    const errors = t.mock.method(console, 'error', () => {});

    assert.equal(await system.startDirective({objective:'test objective'}, 'Player'), 'Task assigned.');
    const taskPromise = system.activeTask;
    assert.equal(typeof finishTask, 'function');
    finishTask({work_done:true});
    await assert.doesNotReject(taskPromise);
    assert.equal(system.activeTask, null);
    assert.equal(errors.mock.calls.length, 1);
});
