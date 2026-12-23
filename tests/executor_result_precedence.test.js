import test from 'node:test';
import assert from 'node:assert/strict';
import { codeExecutionResult } from '../src/agent/agents/executor.js';

test('a timeout result takes precedence over generated text returned before the deadline', () => {
    const result = codeExecutionResult({
        status: 'failed',
        timedout: true,
        interrupted: true,
        message: 'Code execution timed out after 30 seconds.',
    }, 'Generated a success-looking result before timing out.', false);
    assert.equal(result, 'Code execution timed out after 30 seconds.');
});

test('an action failure takes precedence over a generated success-looking result', () => {
    assert.equal(codeExecutionResult({
        status: 'failed',
        message: 'The action failed while executing the generated code.',
    }, 'Looks successful.', false), 'The action failed while executing the generated code.');
});

test('non-timeout cancellation retains the interruption message', () => {
    assert.equal(codeExecutionResult({
        status: 'cancelled',
        interrupted: true,
        timedout: false,
        message: 'Action was cancelled.',
    }, 'Stale output.', false), 'Code execution was interrupted.');
});

test('native tools retain the structured action result', () => {
    const result = { status: 'failed', message: 'Build action failed.' };
    assert.equal(codeExecutionResult(result, 'Stale output.', true), result);
});

test('native tools retain structured success results with generated output', () => {
    const action = { status: 'ok', success: true, message: 'Action output.' };
    assert.deepEqual(codeExecutionResult(action, 'Generated value.', true), {
        ...action, text: 'Generated value.',
    });
});

test('successful and partial actions can still return generated output', () => {
    assert.equal(codeExecutionResult({ status: 'ok', message: 'ok' }, 'Done.', false), 'Done.');
    assert.equal(codeExecutionResult({ status: 'partial', message: 'Partial.' }, 'Progress.', false), 'Progress.');
});
