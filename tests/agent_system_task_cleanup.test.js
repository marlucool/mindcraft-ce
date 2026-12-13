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


test('task error reporter failure is contained on the detached task promise', async t => {
    const system = Object.create(AgentSystem.prototype);
    system.now = () => 1000;
    system.agent = {
        prompter: {
            model_selection: {enabled:false},
            selectTaskModel() {}
        },
        bot: {},
        history: {async save() {}}
    };
    system.task = {
        cancelJob: false,
        lastResults: [],
        async performTask() { throw new Error('task provider failed'); }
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
    system.say = async () => { throw new Error('chat transport failed while reporting task error'); };
    const errors = t.mock.method(console, 'error', () => {});

    assert.equal(await system.startDirective({objective:'test objective'}, 'Player'), 'Task assigned.');
    const taskPromise = system.activeTask;
    await assert.doesNotReject(taskPromise);
    assert.equal(system.activeTask, null);
    assert.ok(errors.mock.calls.some(call =>
        String(call.arguments[0]).includes('Task lifecycle error handler failed')
    ));
});
