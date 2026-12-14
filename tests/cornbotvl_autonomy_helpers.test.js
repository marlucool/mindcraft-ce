// SPDX-License-Identifier: CC0-1.0
import test from 'node:test';
import assert from 'node:assert/strict';
import Vec3 from 'vec3';
import {
    calculateRecipeCraftLimit,
    canContinuePathDig,
    findPlaceHerePosition,
    protectUnharvestableBlocks
} from '../src/agent/library/skills.js';

test('preferred path excludes tool-gated blocks when no matching tool is carried', () => {
    const bot = {
        game: {gameMode:'survival'},
        registry: {blocksByName:{
            stone:{id:1,harvestTools:{101:true}},
            oak_log:{id:2,harvestTools:{102:true}},
            dirt:{id:3,harvestTools:{}}
        }},
        inventory:{items:()=>[]},
        heldItem:null
    };
    const movements={blocksCantBreak:new Set()};
    protectUnharvestableBlocks(bot,movements);
    assert.deepEqual([...movements.blocksCantBreak].sort(),[1,2]);
});

test('path planning recognises tools anywhere in inventory and in the held slot', () => {
    const bot = {
        game:{gameMode:'survival'},
        registry:{blocksByName:{
            stone:{id:1,harvestTools:{101:true}},
            oak_log:{id:2,harvestTools:{102:true}}
        }},
        inventory:{items:()=>[{type:101}]},
        heldItem:{type:102}
    };
    const movements={blocksCantBreak:new Set()};
    protectUnharvestableBlocks(bot,movements);
    assert.deepEqual([...movements.blocksCantBreak],[]);
});

test('creative mode does not apply harvest-tool path restrictions', () => {
    const bot={
        game:{gameMode:'creative'},
        registry:{blocksByName:{stone:{id:1,harvestTools:{101:true}}}},
        inventory:{items:()=>[]}
    };
    const movements={blocksCantBreak:new Set()};
    protectUnharvestableBlocks(bot,movements);
    assert.equal(movements.blocksCantBreak.size,0);
});

test('hand-dig fallback is bounded by the current tool dig time', () => {
    const bot={digTime:block=>block.name==='stone'?5000:30000};
    assert.equal(canContinuePathDig(bot,{name:'stone',diggable:true}),true);
    assert.equal(canContinuePathDig(bot,{name:'obsidian',diggable:true}),false);
    assert.equal(canContinuePathDig(bot,{name:'bedrock',diggable:false}),false);
    assert.equal(canContinuePathDig({}, {name:'stone',diggable:true}),false);
});

function placementBot({blocked=[],unsupported=[]}={}) {
    const position=new Vec3(0.5,64,0.5);
    const blockedSet=new Set(blocked),unsupportedSet=new Set(unsupported);
    return {
        entity:{position,yaw:0},
        blockAt(pos) {
            const key=`${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
            if(unsupportedSet.has(key)) return null;
            if(blockedSet.has(key)) return {name:'stone',boundingBox:'block'};
            if(pos.y===63) return {name:'stone',boundingBox:'block'};
            return {name:'air',boundingBox:'empty'};
        }
    };
}

test('placeHere selects a supported adjacent cell, not the bot occupied cell', () => {
    const target=findPlaceHerePosition(placementBot());
    assert.ok(target);
    assert.deepEqual([target.x,target.y,target.z],[0,64,1]);
});

test('placeHere tries another side when the front cell is occupied', () => {
    const target=findPlaceHerePosition(placementBot({blocked:['0,64,1']}));
    assert.ok(target);
    assert.deepEqual([target.x,target.y,target.z],[1,64,0]);
});

test('placeHere fails safely when no supported adjacent cell exists', () => {
    const bot=placementBot({
        blocked:['0,64,1','1,64,0','-1,64,0','0,64,-1'],
        unsupported:['0,63,1','1,63,0','-1,63,0','0,63,-1']
    });
    assert.equal(findPlaceHerePosition(bot),null);
});

test('craft limits handle negative shapeless ingredient counts', () => {
    assert.deepEqual(calculateRecipeCraftLimit({oak_log:58},{oak_log:-1}),{
        num:58,limitingResource:'oak_log'
    });
});

test('craft limits report the most constrained ingredient', () => {
    assert.deepEqual(calculateRecipeCraftLimit({oak_log:12,stick:3},{oak_log:1,stick:2}),{
        num:1,limitingResource:'stick'
    });
});

test('recipes without consumable ingredients remain unbounded', () => {
    assert.deepEqual(calculateRecipeCraftLimit({},{}),{num:Infinity,limitingResource:null});
});
