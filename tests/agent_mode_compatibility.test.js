import test from 'node:test';
import assert from 'node:assert/strict';
import { Agent } from '../src/agent/agent.js';
import { AgentSystem } from '../src/agent/agents/system.js';
import { setSettings } from '../src/agent/settings.js';
import { getCommand } from '../src/agent/commands/index.js';
import convoManager from '../src/agent/conversation.js';

function setup() {
    setSettings({language: 'en', max_commands: 3, agent_max_steps: 3});
    const agent = new Agent();
    agent.name = 'TestBot';
    agent.task = {data: null};
    agent.actions = {executing: false};
    agent.blocked_actions = [];
    agent.self_prompter = {isActive: () => false, shouldInterrupt: () => false, handleUserPromptedCmd: () => {}};
    agent.bot = {modes: {flushBehaviorLog: () => ''}};
    const messages = [], responses = [];
    agent.history = {
        clearEpoch: 0,
        add: (source, content) => { messages.push({role: source === agent.name ? 'assistant' : 'user', content}); return Promise.resolve(); },
        clear() { this.clearEpoch++; messages.length = 0; },
        save: () => Promise.resolve(), getHistory: () => structuredClone(messages),
    };
    agent.routeResponse = (source, content) => {responses.push(content); return Promise.resolve();};
    return {agent, messages, responses};
}

test('Agent.handleMessage retains the explicit legacy text response path', async () => {
    const {agent, responses} = setup();
    agent.prompter = {promptConvo: () => Promise.resolve('Hello player')};
    assert.equal(await agent.handleMessage('Player', 'hello'), false);
    assert.deepEqual(responses, ['Hello player']);
    assert.equal(agent.isIdle(), true);
});
test('single-agent native work stays busy during generation and between tool calls',async t=>{
    const {agent}=setup();let release,requests=0;
    const command=getCommand('!stats'),original=command.perform;
    command.perform=()=>{assert.equal(agent.isIdle(),false);return 'Checked status.';};
    t.after(()=>{command.perform=original;});
    agent.prompter={use_brain:false,profile:{tool_narration:'none'},promptTools:()=>{
        requests++;assert.equal(agent.isIdle(),false);
        return requests===1?new Promise(resolve=>{release=resolve;}):Promise.resolve(['Ready.',[]]);
    }};
    agent.agentSystem=new AgentSystem(agent);
    const pending=agent.handleMessage('Player','Check the area');
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(agent.isIdle(),false);assert.equal(agent.taskAgent.is_running,true);
    release(['',[{id:'status',name:'stats',arguments:{}}]]);await pending;
    assert.equal(requests,2);assert.equal(agent.isIdle(),true);assert.equal(agent.taskAgent.is_running,false);
});
test('stopping or failing native generation releases the busy state without leaking diagnostics',async()=>{
    for(const cancel of [false,true]) {
        const {agent,responses}=setup();let reject;
        agent.prompter={use_brain:false,profile:{tool_narration:'none'},promptTools:()=>new Promise((_resolve,fail)=>{reject=fail;})};
        agent.agentSystem=new AgentSystem(agent);
        const pending=agent.handleMessage('Player','Do something');await new Promise(resolve=>setImmediate(resolve));
        assert.equal(agent.isIdle(),false);if(cancel) agent.agentSystem.cancelTask();
        reject(new Error('HTTP 503 from /chat/completions; requestTools failed'));await pending;
        assert.equal(agent.isIdle(),true);
        assert.deepEqual(responses,cancel?[]:["I'm having trouble working out the next step. Please try again shortly."]);
    }
});

test('Agent.handleMessage executes a native query and follows up using its tool result', async t => {
    const {agent, responses} = setup();
    const command = getCommand('!stats');
    const original = command.perform;
    command.perform = () => 'Position: 1,64,2';
    t.after(() => {command.perform = original;});
    let requests = 0;
    agent.prompter = {use_brain: false, promptTools: history => {
        requests++;
        if (requests === 1) return Promise.resolve(['', [{id: 'locate', name: 'stats', arguments: {}}]]);
        assert.equal(history.at(-1).role, 'tool');
        assert.equal(history.at(-1).content, 'Position: 1,64,2');
        return Promise.resolve(['{"chat_response":"I am at 1,64,2","work_done":true}', []]);
    }};
    agent.agentSystem = new AgentSystem(agent);
    assert.equal(await agent.handleMessage('Player', 'Where are you?'), true);
    assert.equal(requests, 2);
    assert.deepEqual(responses, ['I am at 1,64,2']);
});


test('!clearChat persists the clear and invalidates a pending legacy reply', async () => {
    const {agent, messages, responses} = setup();
    agent.checkTaskDone = async () => {};
    agent.legacyStopGeneration = 0;
    let finishPrompt;
    let announcePromptStarted;
    const promptStarted = new Promise(resolve => { announcePromptStarted = resolve; });
    agent.prompter = {
        promptConvo() {
            announcePromptStarted();
            return new Promise(resolve => { finishPrompt = resolve; });
        }
    };

    const pending = agent.handleMessage('Player', 'old conversation request', 1);
    await promptStarted;
    await agent.handleMessage('Player', '!clearChat');
    finishPrompt('stale reply from the previous conversation');
    await pending;

    assert.deepEqual(messages, []);
    assert.equal(responses.includes('stale reply from the previous conversation'), false);
    assert.ok(responses.some(message => message.includes('chat history was cleared')));
});


test('a chat turn waiting on task checks is not reinserted after the history is cleared', async () => {
    const {agent, messages, responses} = setup();
    let release;
    let announceStarted;
    const started = new Promise(resolve => { announceStarted = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    agent.checkTaskDone = async () => {
        announceStarted();
        await gate;
    };

    const pending = agent.handleMessage('Player', 'message from the old chat');
    await started;
    agent.history.clear();
    release();

    assert.equal(await pending, false);
    assert.deepEqual(messages, []);
    assert.deepEqual(responses, []);
});

test('startConversation waits for its history note and does not restart an active conversation', async t => {
    const command = getCommand('!startConversation');
    const oldIsOtherAgent = convoManager.isOtherAgent;
    const oldInConversation = convoManager.inConversation;
    const oldStartConversation = convoManager.startConversation;
    const events = [];
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    t.after(() => {
        convoManager.isOtherAgent = oldIsOtherAgent;
        convoManager.inConversation = oldInConversation;
        convoManager.startConversation = oldStartConversation;
    });
    convoManager.isOtherAgent = () => true;
    convoManager.inConversation = player => player === 'OtherBot';
    convoManager.startConversation = async () => { events.push('started'); };
    const agent = {
        history: {
            async add() {
                events.push('history-start');
                await gate;
                events.push('history-finished');
            }
        }
    };

    const pending = command.perform(agent, 'OtherBot', 'hello');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(events, ['history-start']);
    release();
    await pending;

    assert.deepEqual(events, ['history-start', 'history-finished']);
});

test('startConversation awaits the actual conversation start', async t => {
    const command = getCommand('!startConversation');
    const oldIsOtherAgent = convoManager.isOtherAgent;
    const oldInConversation = convoManager.inConversation;
    const oldStartConversation = convoManager.startConversation;
    const events = [];
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    t.after(() => {
        convoManager.isOtherAgent = oldIsOtherAgent;
        convoManager.inConversation = oldInConversation;
        convoManager.startConversation = oldStartConversation;
    });
    convoManager.isOtherAgent = () => true;
    convoManager.inConversation = () => false;
    convoManager.startConversation = async () => {
        events.push('start');
        await gate;
        events.push('finished');
    };

    const pending = command.perform({history:{add:async()=>{}}}, 'OtherBot', 'hello');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(events, ['start']);
    release();
    await pending;
    assert.deepEqual(events, ['start','finished']);
});

test('endGoal awaits self-prompt shutdown', async t => {
    const command = getCommand('!endGoal');
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    let finished = false;
    const pending = command.perform({
        self_prompter: {
            async stop() {
                await gate;
                finished = true;
            }
        }
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(finished, false);
    release();
    assert.equal(await pending, 'Self-prompting stopped.');
    assert.equal(finished, true);
});


test('a forced command waiting on task checks is discarded after chat is cleared', async () => {
    const {agent, messages} = setup();
    let release;
    let announceStarted;
    const started = new Promise(resolve => { announceStarted = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    let goalStarts = 0;
    agent.self_prompter.start = () => { goalStarts++; };
    agent.checkTaskDone = async () => {
        announceStarted();
        await gate;
    };

    const pending = agent.handleMessage('Player', '!goal("old goal")');
    await started;
    agent.history.clear();
    release();

    assert.equal(await pending, false);
    assert.equal(goalStarts, 0);
    assert.deepEqual(messages, []);
});


test('legacy message handling awaits response delivery failures', async () => {
    const {agent} = setup();
    agent.prompter = {promptConvo: async () => 'hello player'};
    let release;
    let settled = false;
    agent.routeResponse = () => new Promise(resolve => { release = resolve; });
    const pending = agent.handleMessage('Player','hello');
    pending.finally(() => { settled = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(typeof release, 'function');
    assert.equal(settled, false);
    release();
    await pending;
    assert.equal(settled, true);
});

test('routeResponse propagates open-chat failures to its async caller', async t => {
    const oldIsOtherAgent = convoManager.isOtherAgent;
    const oldInConversation = convoManager.inConversation;
    t.after(() => {
        convoManager.isOtherAgent = oldIsOtherAgent;
        convoManager.inConversation = oldInConversation;
    });
    convoManager.isOtherAgent = () => false;
    convoManager.inConversation = () => false;
    const agent = new Agent();
    agent.name = 'TestBot';
    agent.shut_up = false;
    agent.openChat = async () => { throw new Error('chat delivery failed'); };

    await assert.rejects(agent.routeResponse('Player','hello'), /chat delivery failed/);
});


test('stfu stops the agent and awaits its confirmation delivery', async () => {
    const command = getCommand('!stfu');
    const events = [];
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const pending = command.perform({
        shutUp() { events.push('stopped'); },
        async openChat() {
            events.push('send-start');
            await gate;
            events.push('send-finished');
        }
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(events, ['stopped','send-start']);
    release();
    await pending;
    assert.deepEqual(events, ['stopped','send-start','send-finished']);
});


test('conversation interruption during task checks prevents history insertion', async () => {
    const {agent, messages, responses} = setup();
    agent.checkTaskDone = async () => {};
    const result = await agent.handleMessage('OtherBot', 'queued bot message', null, () => false);

    assert.equal(result, false);
    assert.deepEqual(messages, []);
    assert.deepEqual(responses, []);
});
