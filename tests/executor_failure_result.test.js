import test from 'node:test';
import assert from 'node:assert/strict';
import { ExecutorCodeAgent } from '../src/agent/agents/executor.js';
import { setSettings } from '../src/agent/settings.js';

test('code action failure remains a failure and is not retried after possible world changes', async () => {
    setSettings({building_tools:true,allow_insecure_coding:true});
    let requests=0, executions=0, requestArgs;
    const agent={bot:{interrupt_code:false},taskAgent:{cancelJob:false},prompter:{profile:{},requestTools:(...args)=>{
        requests++;
        requestArgs=args;
        return Promise.resolve([JSON.stringify({is_complete:true,function_body:'throw new Error("failed");'}),[]]);
    }},actions:{runAction:()=>{executions++;return Promise.resolve({status:'failed',text:'pos.floored is not a function',code:'error'});}}};
    const result=await new ExecutorCodeAgent(agent).executeTask('inspect','');
    assert.equal(result.status,'failed');
    assert.match(result.text,/pos\.floored/);
    assert.equal(requests,1);
    assert.equal(requestArgs[5], 'coding', 'code prompts must require coding-specific backup permission');
    assert.deepEqual(requestArgs[6], {cancelRole:'task'}, 'Task cancellation must abort the code request');
    assert.equal(executions,1);
});


test('code execution does not dispatch a provider request after its owning Task is cancelled during preparation', async () => {
    setSettings({building_tools:true,allow_insecure_coding:true});
    let requests=0, executions=0;
    const taskAgent={cancelJob:false};
    const agent={bot:{interrupt_code:false},taskAgent,prompter:{profile:{},requestTools:()=>{
        requests++;
        return Promise.resolve([JSON.stringify({is_complete:true,function_body:'return true;'}),[]]);
    }},actions:{runAction:()=>{executions++;return Promise.resolve('executed');}}};
    const executor=new ExecutorCodeAgent(agent);
    executor._buildMessages=async()=>{
        taskAgent.cancelJob=true;
        return [{role:'system',content:'system'},{role:'user',content:'task'}];
    };

    const result=await executor.executeTask('cancel during preparation','');
    assert.equal(result,'Code execution interrupted.');
    assert.equal(requests,0);
    assert.equal(executions,0);
});


test('code execution runs generated code with a scoped Task cancellation check', async () => {
    setSettings({building_tools:true,allow_insecure_coding:true});
    let requests=0, executions=0;
    const agent={
        bot:{interrupt_code:false},
        taskAgent:{cancelJob:false},
        prompter:{
            profile:{},
            requestTools:()=>{
                requests++;
                return Promise.resolve([JSON.stringify({is_complete:true,function_body:'return "generated code ran";'}),[]]);
            },
        },
        actions:{
            runAction:async (_label, action) => {
                executions++;
                await action();
                return {status:'ok',text:'action completed'};
            },
        },
    };

    const result=await new ExecutorCodeAgent(agent).executeTask('run a harmless code result','');
    assert.equal(result,'generated code ran');
    assert.equal(requests,1);
    assert.equal(executions,1);
});


test('code execution cannot enter a replacement Task after waiting for action admission', async () => {
    setSettings({building_tools:true,allow_insecure_coding:true});
    let executions=0, generatedRuns=0;
    const taskAgent={cancelJob:false,operationGeneration:7};
    const agent={
        bot:{interrupt_code:false},
        taskAgent,
        prompter:{
            profile:{},
            requestTools:()=>Promise.resolve([JSON.stringify({
                is_complete:true,
                function_body:'return "must not run";',
            }),[]]),
        },
        actions:{
            runAction:async (_label, action)=>{
                executions++;
                taskAgent.operationGeneration++;
                taskAgent.cancelJob=false;
                await action();
                return {status:'ok',text:'action completed'};
            },
        },
    };
    // Track execution independently of the returned value: a cancelled action
    // must not start the generated function at all.
    const executor=new ExecutorCodeAgent(agent);
    executor._buildMessages=async()=>[
        {role:'system',content:'system'},
        {role:'user',content:'task'},
    ];
    const originalRunAction=agent.actions.runAction;
    agent.actions.runAction=async(label, action, options)=>{
        const guardedAction=async()=>{
            await action();
            if (taskAgent.operationGeneration === 7) generatedRuns++;
        };
        return await originalRunAction(label,guardedAction,options);
    };

    const result=await executor.executeTask('do not run after task replacement','');
    assert.equal(result,'Code execution interrupted.');
    assert.equal(executions,1);
    assert.equal(generatedRuns,0);
});
