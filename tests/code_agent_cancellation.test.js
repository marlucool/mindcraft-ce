import test from 'node:test';
import assert from 'node:assert/strict';
import { CodeAgent } from '../src/agent/agents/code.js';
import { setSettings } from '../src/agent/settings.js';

test('augment generation does not dispatch a coding request after Task cancellation during preparation', async () => {
    setSettings({allow_insecure_coding:true});
    let requests=0;
    const taskAgent={cancelJob:false};
    const agent={
        name:'CancellationTest',
        bot:{interrupt_code:false},
        taskAgent,
        prompter:{
            profile:{},
            code_model:{},
            chat_model:{},
            requestTools:()=>{ requests++; return Promise.resolve(['{}',[]]); },
        },
    };
    const codeAgent=new CodeAgent(agent);
    codeAgent._buildMessages=async()=>{
        taskAgent.cancelJob=true;
        return [{role:'system',content:'system'},{role:'user',content:'task'}];
    };

    const result=await codeAgent.generateAugment({
        augment_name:'cancelledAugment',
        description:'A test augment.',
        parameters:[],
        task_context:'Test context.',
    });
    assert.equal(result,null);
    assert.equal(requests,0);
});


test('augment generation treats ordinary Prompter cancellation errors as cancellation', async () => {
    setSettings({allow_insecure_coding:true});
    let requests=0;
    const agent={
        name:'CancellationTest',
        bot:{interrupt_code:false},
        taskAgent:{cancelJob:false},
        prompter:{
            profile:{},
            code_model:{},
            chat_model:{},
            requestTools:()=>{
                requests++;
                return Promise.reject(new Error('Request cancelled'));
            },
        },
    };

    const result=await new CodeAgent(agent).generateAugment({
        augment_name:'cancelledRequest',
        description:'A test augment.',
        parameters:[],
        task_context:'Test context.',
    });
    assert.equal(result,null);
    assert.equal(requests,1);
});


test('augment generation treats ordinary Prompter cancellation errors as cancellation', async () => {
    setSettings({allow_insecure_coding:true});
    let requests=0;
    const taskAgent={cancelJob:false,operationGeneration:4};
    const agent={
        name:'CancellationTest',
        bot:{interrupt_code:false},
        taskAgent,
        prompter:{
            profile:{},
            code_model:{},
            chat_model:{},
            requestTools:()=>{
                requests++;
                return Promise.reject(new Error('Request cancelled'));
            },
        },
    };

    const result=await new CodeAgent(agent).generateAugment({
        augment_name:'cancelledRequest',
        description:'A test augment.',
        parameters:[],
        task_context:'Test context.',
    });
    assert.equal(result,null);
    assert.equal(requests,1);
});
