// SPDX-License-Identifier: CC0-1.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { Vec3 } from 'vec3';

const require = createRequire(import.meta.url);
const { GoalLookAtBlock } = require('mineflayer-pathfinder/lib/goals.js');

test('look-at goal accepts a visible face within reach when the block origin is farther away', () => {
    const target = new Vec3(0, 0, 0);
    const world = {
        raycast(start, direction, reach) {
            const targetFace = new Vec3(0.5, 0.5, 1);
            const expectedDirection = targetFace.clone().subtract(start).normalize();
            if (start.distanceTo(targetFace) > reach || direction.distanceTo(expectedDirection) > 0.001) return null;
            return { position: target.clone(), face: 2 };
        },
    };
    const goal = new GoalLookAtBlock(target, world, { reach: 4.5, entityHeight: 1.6 });
    const node = new Vec3(0, -1.6, 4.4);

    // The closest visible face is within 4.5 blocks, even though the target
    // block origin is farther away. Raycast remains the authoritative check.
    assert.equal(goal.isEnd(node), true);
});
