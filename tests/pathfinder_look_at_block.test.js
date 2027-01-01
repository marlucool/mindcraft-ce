// GoalLookAtBlock must see the same face from each of the four cardinal sides.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { Vec3 } from 'vec3';

const require = createRequire(import.meta.url);
const { GoalLookAtBlock } = require('mineflayer-pathfinder/lib/goals.js');

test('GoalLookAtBlock treats east, west, north and south approach positions symmetrically', () => {
    const target = new Vec3(0, 64, 0);
    const world = {
        raycast(_start, direction) {
            return {
                position: {
                    x: target.x, y: target.y, z: target.z,
                    face: Math.abs(direction.x) > Math.abs(direction.z)
                        ? (direction.x > 0 ? 'east' : 'west')
                        : (direction.z > 0 ? 'south' : 'north'),
                },
            };
        },
    };
    const goal = new GoalLookAtBlock(target, world, { entityHeight: 0.5, reach: 4.5 });
    const approaches = [
        ['east', new Vec3(1, 64, 0)],
        ['west', new Vec3(-1, 64, 0)],
        ['south', new Vec3(0, 64, 1)],
        ['north', new Vec3(0, 64, -1)],
    ];

    for (const [side, node] of approaches) {
        assert.equal(goal.isEnd(node), true, `the block face should be reachable from the ${side}`);
    }
});
