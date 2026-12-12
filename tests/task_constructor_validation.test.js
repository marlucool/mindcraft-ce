import test from 'node:test';
import assert from 'node:assert/strict';
import { Task } from '../src/agent/tasks/tasks.js';

test('Task ignores definitions without a stable task ID and type', () => {
    const originalWarn = console.warn;
    console.warn = () => {};
    try {
        const missingId = new Task({}, { type: 'crafting', goal: 'make tools' });
        const missingType = new Task({}, { task_id: 'task-a', goal: 'make tools' });
        assert.equal(missingId.task_data, null);
        assert.equal(missingType.task_data, null);
        assert.equal(missingId.data, null);
        assert.equal(missingType.data, null);
    } finally {
        console.warn = originalWarn;
    }
});
