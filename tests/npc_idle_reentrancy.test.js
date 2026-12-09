import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { NPCContoller } from '../src/agent/npc/controller.js';
import { BuildGoal } from '../src/agent/npc/build_goal.js';
const flush=()=>new Promise(resolve=>setImmediate(resolve));
function defer(){let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};}
function immediateTimers(){const original=setTimeout;global.setTimeout=(cb,_ms,...args)=>{queueMicrotask(()=>cb(...args));return 0;};return ()=>{global.setTimeout=original;};}
function fixture(){
 const bot=new EventEmitter();let saves=0;
 const agent={bot,prompter:{profile:{npc:{goals:['oak_log']}}},actions:{resume_func:null},isIdle:()=>true,history:{save:async()=>{saves++;}}};
 const controller=new NPCContoller(agent);controller.init();
 return {bot,controller,get saves(){return saves;}};
}
test('simultaneous idle events cannot start overlapping NPC goals',async()=>{
 const restore=immediateTimers();
 try{
  const s=fixture(),gate=defer();let calls=0;
  s.controller.executeNext=()=>{calls++;return gate.promise;};
  s.bot.emit('idle');s.bot.emit('idle');await flush();
  assert.equal(calls,1);assert.equal(s.controller.running_next,true);assert.equal(s.saves,0);
  gate.resolve();await flush();assert.equal(s.controller.running_next,false);assert.equal(s.saves,1);
 }finally{restore();}
});
test('NPC goal lock is released after failure so a later idle can retry',async()=>{
 const restore=immediateTimers(),original=console.error;console.error=()=>{};
 try{
  const s=fixture();let calls=0;
  s.controller.executeNext=()=>++calls===1?Promise.reject(new Error('test failure')):Promise.resolve();
  s.bot.emit('idle');await flush();assert.equal(calls,1);assert.equal(s.controller.running_next,false);
  s.bot.emit('idle');await flush();assert.equal(calls,2);assert.equal(s.controller.running_next,false);
 }finally{console.error=original;restore();}
});
test('BuildGoal spaces consecutive actions by at least one game tick', async () => {
    const original = globalThis.setTimeout;
    const requestedDelays = [];
    globalThis.setTimeout = (callback, delay, ...args) => {
        requestedDelays.push(delay);
        queueMicrotask(() => callback(...args));
        return 0;
    };
    try {
        const builder = new BuildGoal({
            isIdle: () => true,
            actions: { async runAction() { return { success: true, interrupted: false }; } }
        });
        for (let i = 0; i < 6; i++) assert.equal(await builder.wrapSkill(async () => {}), true);
    } finally {
        globalThis.setTimeout = original;
    }
    assert.equal(requestedDelays.length, 6);
    assert.ok(requestedDelays.every(delay => delay >= 50), 'BuildGoal must request at least one 50 ms game tick');
});
 for(let i=0;i<6;i++)assert.equal(await builder.wrapSkill(async()=>{}),true);
 assert.equal(times.length,6);assert.ok(times.slice(1).every((t,i)=>t-times[i]>=50));
});
