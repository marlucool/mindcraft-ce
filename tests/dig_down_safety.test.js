// SPDX-License-Identifier: CC0-1.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import Vec3 from 'vec3';
import { withAction } from '../src/agent/action_context.js';
import { digDown } from '../src/agent/library/skills.js';

const key = position => `${Math.floor(position.x)},${Math.floor(position.y)},${Math.floor(position.z)}`;

function makeBot(solidYs, { startingY = 64 } = {}) {
    const blocks = new Map(solidYs.map(y => [`0,${y},0`, 'stone']));
    const bot = new EventEmitter();
    Object.assign(bot, {
        output: '',
        interrupt_code: false,
        entity: {
            position: new Vec3(0.5, startingY, 0.5),
            onGround: true,
        },
        game: { gameMode: 'survival' },
        modes: { isOn: () => false },
        heldItem: { type: 1 },
        tool: { equipForBlock: async () => {} },
        blockAt(position) {
            const pos = position.floored();
            const name = blocks.get(key(pos)) || 'air';
            return {
                name,
                type: name === 'stone' ? 1 : 0,
                position: pos,
                boundingBox: name === 'stone' ? 'block' : 'empty',
                canHarvest: () => true,
            };
        },
        async dig(block) {
            blocks.delete(key(block.position));
            let landingY = block.position.y - 1;
            while (!blocks.has(`0,${landingY},0`)) landingY--;
            this.entity.position = new Vec3(0.5, landingY + 1, 0.5);
            this.entity.onGround = true;
        },
    });
    return bot;
}

async function runDigDown(bot, distance) {
    const owner = { bot, signal: new AbortController().signal, cleanups: new Set() };
    return withAction(owner, () => digDown(bot, distance));
}

test('digDown recalculates the next block from the bot after each confirmed landing', async () => {
    const bot = makeBot([61, 62, 63]);
    assert.equal(await runDigDown(bot, 2), true);
    assert.equal(bot.entity.position.y, 62);
    assert.match(bot.output, /Dug down 2 blocks/);
});

test('digDown refuses a drop deeper than two blocks before breaking the support', async () => {
    const bot = makeBot([60, 63]);
    let digCount = 0;
    const originalDig = bot.dig.bind(bot);
    bot.dig = async block => { digCount++; return originalDig(block); };

    assert.equal(await runDigDown(bot, 1), false);
    assert.equal(digCount, 0);
    assert.match(bot.output, /drop greater than 2 blocks/);
});

test('digDown refuses to continue when the block beneath the bot is already air', async () => {
    const bot = makeBot([60, 61]);
    assert.equal(await runDigDown(bot, 1), false);
    assert.match(bot.output, /already an opening beneath the bot/);
});

test('digDown allows at most one extra air cell before a solid landing', async () => {
    const bot = makeBot([61, 63]);
    assert.equal(await runDigDown(bot, 1), true);
    assert.equal(bot.entity.position.y, 62);
});
