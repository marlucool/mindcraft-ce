import test from 'node:test';
import assert from 'node:assert/strict';
import {
    canMoveToInventory,
    discard,
    findInventoryOrEquipmentItem,
    findPlayerName,
} from '../src/agent/library/skills.js';

function equippedBot(itemName = 'diamond_helmet') {
    const equipped = {name: itemName, type: 310, metadata: 0, nbt: null, count: 1, slot: 5};
    const inventory = {
        slots: Array(46).fill(null),
        inventoryStart: 9,
        inventoryEnd: 45,
        findInventoryItem: () => null,
        findItemRange: () => null,
        firstEmptyInventorySlot: () => 9,
    };
    inventory.slots[5] = equipped;
    const transfers = [];
    const bot = {
        output: '',
        inventory,
        supportFeature: feature => feature === 'doesntHaveOffHandSlot' ? false : false,
        getEquipmentDestSlot: destination => destination === 'head' ? 5 : 6,
        transfer: async options => {
            transfers.push(options);
            inventory.slots[options.sourceStart] = null;
        },
    };
    return {bot, equipped, transfers};
}

test('finds equipped armour when it is not in the normal inventory', () => {
    const {bot, equipped} = equippedBot();
    assert.deepEqual(findInventoryOrEquipmentItem(bot, 'diamond_helmet'), {
        item: equipped,
        equipmentDestination: 'head',
    });
});

test('prefers a normal inventory stack before searching equipment', () => {
    const {bot, equipped} = equippedBot();
    const stack = {name: 'diamond_helmet', type: 310, count: 2};
    bot.inventory.findInventoryItem = () => stack;
    assert.deepEqual(findInventoryOrEquipmentItem(bot, 'diamond_helmet'), {
        item: stack,
        equipmentDestination: null,
    });
});

test('can detect whether an equipped item can be moved into inventory', () => {
    const {bot, equipped} = equippedBot();
    assert.equal(canMoveToInventory(bot, equipped), true);
    bot.inventory.firstEmptyInventorySlot = () => null;
    assert.equal(canMoveToInventory(bot, equipped), false);
    bot.inventory.findItemRange = () => ({name: 'diamond_helmet', count: 1});
    assert.equal(canMoveToInventory(bot, equipped), true);
});

test('discard transfers an equipped item from its equipment slot', async () => {
    const {bot, transfers} = equippedBot();
    assert.equal(await discard(bot, 'diamond_helmet'), true);
    assert.equal(transfers.length, 1);
    assert.deepEqual({
        sourceStart: transfers[0].sourceStart,
        sourceEnd: transfers[0].sourceEnd,
        destStart: transfers[0].destStart,
        count: transfers[0].count,
    }, {sourceStart: 5, sourceEnd: 6, destStart: -999, count: 1});
});

test('player lookup matches usernames without case sensitivity', () => {
    const bot = {players: {Marlu: {}, Steve: {}}};
    assert.equal(findPlayerName(bot, 'marlu'), 'Marlu');
    assert.equal(findPlayerName(bot, 'STEVE'), 'Steve');
    assert.equal(findPlayerName(bot, 'unknown'), null);
});
