import test from 'node:test';
import assert from 'node:assert/strict';
import { BuildGoal } from '../src/agent/npc/build_goal.js';

test('construction goal reports no build site instead of dereferencing a missing position', async () => {
    const agent = {
        bot: {findBlocks: () => []},
        isIdle: () => true,
        actions: {runAction: async (_label, fn) => fn()},
    };
    const goal = new BuildGoal(agent);
    const construction = {
        offset: 0,
        blocks: [
            [
                ['stone', 'stone'],
                ['stone', 'stone'],
            ],
        ],
    };

    const result = await goal.executeNext(construction);

    assert.equal(result.position, null);
    assert.equal(result.acted, false);
    assert.match(result.error, /No suitable free space/);
});
