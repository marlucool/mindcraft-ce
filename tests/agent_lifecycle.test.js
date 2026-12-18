import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { Agent } from '../src/agent/agent.js';
import { AgentSystem } from '../src/agent/agents/system.js';
import convoManager from '../src/agent/conversation.js';
import settings from '../src/agent/settings.js';

test('a native agent records its death without starting a new action loop', async t => {
    const agent = new Agent();
    const events = [];
    const history = [];
    Object.assign(agent, {
        name: 'Andy',
        bot: Object.assign(new EventEmitter(), {
            entity: { position: { x: 1, y: 64, z: -3 } },
            game: { dimension: 'overworld' },
            clearControlStates() {},
            pathfinder: { stop() {} },
            modes: { unPauseAll() {} }
        }),
        prompter: { use_brain: true },
        actions: {
            cancelResume: () => events.push('cancel resume'),
            stop: async () => { events.push('stop'); }
        },
        npc: { init() {} },
        memory_bank: { rememberPlace: (...args) => events.push(args) },
        history: {
            add: async (role, note) => { history.push({ role, content: note }); },
            save: async () => { events.push('save'); }
        },
        handleMessage: async () => { events.push('model request'); }
    });
    agent.agentSystem = new AgentSystem(agent);
    t.mock.method(globalThis, 'setTimeout', () => {});
    agent.startEvents();
    t.mock.restoreAll();

    agent.bot.emit('death');
    const [listener] = agent.bot.listeners('messagestr');
    await listener('Andy was killed', 'system', { translate: 'death.attack.generic' });

    assert.deepEqual(events, ['cancel resume', 'stop', ['last_death_position', 1, 64, -3], 'save']);
    assert.equal(agent.agentSystem.generation, 1);
    assert.equal(history[0].role, 'system');
    assert.match(history[0].content, /Andy was killed/);
    assert.deepEqual(agent.agentSystem.brain.message_history, history);
});

test('a legacy stop ends the command chain and suppresses an already pending turn', async () => {
    const agent = new Agent();
    const replies = [];
    let stops = 0;
    let requests = 0;
    let finishPrevious;
    let announcePrevious;
    const previousStarted = new Promise(resolve => { announcePrevious = resolve; });
    Object.assign(agent, {
        name: 'Andy',
        bot: Object.assign(new EventEmitter(), {modes: {flushBehaviorLog: () => ''}}),
        checkTaskDone: async () => {},
        actions: {
            stop: async () => { stops++; },
            cancelResume() {}
        },
        self_prompter: {
            isActive: () => false,
            shouldInterrupt: () => false,
            handleUserPromptedCmd() {}
        },
        history: {add: async () => {}, save() {}, getHistory: () => []},
        routeResponse: (_source, text) => replies.push(text),
        prompter: {
            async promptConvo() {
                requests++;
                if (requests === 1) {
                    announcePrevious();
                    return new Promise(resolve => { finishPrevious = resolve; });
                }
                return '!stop';
            }
        }
    });

    const previous = agent.handleMessage('Player', 'Follow me.', 4);
    await previousStarted;
    await agent.handleMessage('Player', 'Stop.', 4);
    finishPrevious('Starting the earlier task.');
    await previous;

    assert.equal(requests, 2);
    assert.equal(stops, 1);
    assert.ok(!replies.includes('Starting the earlier task.'));
});
test('cleanKill saves history and exits when the bot is already disconnected', async t => {
    const agent = new Agent();
    const events = [];
    Object.assign(agent, {
        name: 'CornBotVL',
        bot: {},
        agentSystem: { cancelTask: () => events.push('cancel') },
        history: {
            add: (role, message) => events.push(['add', role, message]),
            save: () => events.push('save')
        }
    });
    t.mock.method(console, 'error', () => {});
    t.mock.method(process, 'exit', code => events.push(['exit', code]));

    await agent.cleanKill('Connection closed', 0);

    assert.deepEqual(events, [
        'cancel',
        ['add', 'system', 'Connection closed'],
        'save',
        ['exit', 0]
    ]);
});

test('cleanKill saves history and exits when the disconnected bot chat throws', async t => {
    const agent = new Agent();
    const events = [];
    Object.assign(agent, {
        name: 'CornBotVL',
        bot: {
            chat() { throw new Error('socket closed'); }
        },
        agentSystem: { cancelTask: () => events.push('cancel') },
        history: {
            add: (role, message) => events.push(['add', role, message]),
            save: () => events.push('save')
        }
    });
    const errors = [];
    t.mock.method(console, 'error', (...args) => errors.push(args));
    t.mock.method(process, 'exit', code => events.push(['exit', code]));

    await agent.cleanKill('Connection lost', 2);

    assert.deepEqual(events, [
        'cancel',
        ['add', 'system', 'Connection lost'],
        'save',
        ['exit', 2]
    ]);
    assert.ok(errors.some(args => String(args[0]).includes('failed to send exit message')));
});
test('cleanKill still sends the normal exit message when chat is available', async t => {
    const agent = new Agent();
    const events = [];
    Object.assign(agent, {
        name: 'CornBotVL',
        bot: { chat: message => events.push(['chat', message]) },
        agentSystem: { cancelTask: () => events.push('cancel') },
        history: {
            add: (role, message) => events.push(['add', role, message]),
            save: () => events.push('save')
        }
    });
    t.mock.method(console, 'error', () => {});
    t.mock.method(process, 'exit', code => events.push(['exit', code]));

    await agent.cleanKill('Normal shutdown', 0);

    assert.deepEqual(events, [
        'cancel',
        ['add', 'system', 'Normal shutdown'],
        ['chat', 'Exiting.'],
        'save',
        ['exit', 0]
    ]);
});


test('periodic update loop recovers after a transient update failure', async t => {
    const agent = new Agent();
    let attempts = 0;
    const errors = t.mock.method(console, 'error', () => {});
    agent.update = async () => {
        attempts++;
        if (attempts === 1) throw new Error('temporary mode update failure');
    };

    assert.equal(await agent.updateSafely(300), false);
    assert.equal(await agent.updateSafely(300), true);
    assert.equal(attempts, 2);
    assert.equal(agent._consecutiveUpdateFailures, 0);
    assert.equal(errors.mock.calls.length, 1);
});


test('restart conversation rejection is logged instead of becoming unhandled', async t => {
    const agent = new Agent();
    agent.name = 'TestBot';
    agent.bot = Object.assign(new EventEmitter(), {
        autoEat: {
            setOpts() {},
            enableAuto() {}
        }
    });
    const oldOtherAgentInGame = convoManager.otherAgentInGame;
    const oldReceiveFromBot = convoManager.receiveFromBot;
    t.after(() => {
        convoManager.otherAgentInGame = oldOtherAgentInGame;
        convoManager.receiveFromBot = oldReceiveFromBot;
    });
    convoManager.otherAgentInGame = () => true;
    convoManager.receiveFromBot = async () => {
        throw new Error('conversation resume failed');
    };
    const warnings = t.mock.method(console, 'warn', () => {});

    await agent._setupEventHandlers({last_sender:'OtherBot'}, null);
    await new Promise(resolve => setImmediate(resolve));

    assert.ok(warnings.mock.calls.some(call =>
        String(call.arguments[0]).includes('Failed to resume the previous bot conversation')
    ));
});

test('a forced stop completes cleanup while its announcement is pending', async t => {
    const agent = new Agent();
    const events = [];
    const warnings = t.mock.method(console, 'warn', () => {});
    let rejectAnnouncement;
    const pendingAnnouncement = new Promise((_, reject) => { rejectAnnouncement = reject; });
    const bot = new EventEmitter();
    bot.on('idle', () => events.push('idle'));
    Object.assign(agent, {
        name: 'Andy',
        bot,
        checkTaskDone: async () => {},
        actions: {
            stop: async () => { events.push('stop'); },
            cancelResume: () => events.push('cancel resume')
        },
        self_prompter: { isActive: () => false },
        routeResponse: (_source, text) => text.startsWith('*')
            ? pendingAnnouncement : events.push(text)
    });

    try {
        // Give the command's promise chain time to run while keeping the announcement pending.
        const stopped = agent.handleMessage('Player', '!stop');
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(events, ['stop', 'cancel resume', 'idle', 'Agent stopped.']);
        assert.equal(await stopped, true);
    } finally {
        rejectAnnouncement(new Error('chat unavailable'));
        await new Promise(resolve => setImmediate(resolve));
    }
    assert.ok(warnings.mock.calls.some(call => call.arguments[1] === 'chat unavailable'));
});


test('a direct !stop is not discarded when a concurrent history clear advances the epoch', async () => {
    const agent = new Agent();
    const events = [];
    let releaseTaskCheck;
    const taskCheck = new Promise(resolve => { releaseTaskCheck = resolve; });
    const bot = new EventEmitter();
    Object.assign(agent, {
        name: 'Andy',
        bot,
        legacyStopGeneration: 0,
        checkTaskDone: () => taskCheck,
        history: { clearEpoch: 1 },
        actions: {
            stop: async () => { events.push('stop'); },
            cancelResume() { events.push('cancel resume'); }
        },
        self_prompter: { isActive: () => false },
        clearBotLogs() { events.push('clear logs'); },
        routeResponse: async (_source, text) => { events.push(text); }
    });

    const pending = agent.handleMessage('Player', '!stop');
    agent.history.clearEpoch++;
    releaseTaskCheck();
    await pending;

    assert.ok(events.includes('stop'), 'direct stop must still reach ActionRuntime');
    assert.equal(agent.legacyStopGeneration, 1);
});

test('a model-selected !stop does not cancel a replacement action started during its announcement', async t => {
    const agent = new Agent();
    const oldOwner = { id: 1 };
    const replacementOwner = { id: 2 };
    let releaseHistoryAdd;
    let historyAddStarted;
    const historyAddStartedPromise = new Promise(resolve => { historyAddStarted = resolve; });
    const pendingHistoryAdd = new Promise(resolve => { releaseHistoryAdd = resolve; });
    let stopCalls = 0;
    const previousSyntax = settings.show_command_syntax;
    settings.show_command_syntax = 'full';
    t.after(() => { settings.show_command_syntax = previousSyntax; });

    Object.assign(agent, {
        name: 'Andy',
        bot: Object.assign(new EventEmitter(), { modes: { flushBehaviorLog: () => '' } }),
        checkTaskDone: async () => {},
        legacyStopGeneration: 0,
        actions: {
            owner: oldOwner,
            stop: async () => { stopCalls++; },
            cancelResume() {}
        },
        self_prompter: {
            isActive: () => false,
            shouldInterrupt: () => false,
            handleUserPromptedCmd() {}
        },
        history: {
            add: async (_role, _content, options) => {
                // The first add records the inbound message. Hold the second add,
                // which records the model-selected stop, so ownership can change
                // before the stop is dispatched.
                if (options?.compact === false) {
                    historyAddStarted();
                    await pendingHistoryAdd;
                }
            },
            save: async () => {},
            getHistory: () => []
        },
        prompter: { promptConvo: async () => '!stop' },
        routeResponse: async () => {},
        clearBotLogs() {},
    });

    const pending = agent.handleMessage('Player', 'Please stop.', 1);
    await historyAddStartedPromise;
    agent.actions.owner = replacementOwner;
    releaseHistoryAdd();
    await pending;

    assert.equal(stopCalls, 0, 'the delayed stop must not cancel the replacement action');
    assert.equal(agent.actions.owner, replacementOwner);
});

test('a legacy model-selected command is not dispatched after a stop during its announcement', async t => {
    const previousSyntax = settings.show_command_syntax;
    settings.show_command_syntax = 'full';
    t.after(() => { settings.show_command_syntax = previousSyntax; });
    const agent = new Agent();
    const historyAdds = [];
    let releaseAnnouncement;
    let announcementStarted;
    const announcementStartedPromise = new Promise(resolve => { announcementStarted = resolve; });
    const pendingAnnouncement = new Promise(resolve => { releaseAnnouncement = resolve; });
    Object.assign(agent, {
        name: 'Andy',
        bot: Object.assign(new EventEmitter(), { modes: { flushBehaviorLog: () => '' } }),
        checkTaskDone: async () => {},
        legacyStopGeneration: 0,
        blocked_actions: [],
        history: {
            clearEpoch: 0,
            add: async (role, content) => { historyAdds.push({role, content}); },
            save: async () => {},
            getHistory: () => []
        },
        self_prompter: {
            isActive: () => false,
            shouldInterrupt: () => false,
            handleUserPromptedCmd() {}
        },
        prompter: { profile: {}, promptConvo: async () => '!help' },
        routeResponse: async () => {
            announcementStarted();
            await pendingAnnouncement;
        }
    });

    const pending = agent.handleMessage('Player', 'Show help.', 1);
    await announcementStartedPromise;
    agent.legacyStopGeneration++;
    releaseAnnouncement();
    await pending;

    assert.ok(!historyAdds.some(entry =>
        entry.role === 'system' && String(entry.content).includes('*COMMAND DOCS')
    ), 'the interrupted command must not execute after its announcement');
});

test('a direct new-action request is discarded if history is cleared during its announcement', async () => {
    const agent = new Agent();
    const historyAdds = [];
    let releaseAnnouncement;
    let announcementStarted;
    const announcementStartedPromise = new Promise(resolve => { announcementStarted = resolve; });
    const pendingAnnouncement = new Promise(resolve => { releaseAnnouncement = resolve; });
    Object.assign(agent, {
        name: 'Andy',
        bot: new EventEmitter(),
        checkTaskDone: async () => {},
        legacyStopGeneration: 0,
        history: {
            clearEpoch: 1,
            add: async (...args) => { historyAdds.push(args); },
            save: async () => {},
            getHistory: () => []
        },
        routeResponse: async () => {
            announcementStarted();
            await pendingAnnouncement;
        }
    });

    const pending = agent.handleMessage('Player', '!newAction');
    await announcementStartedPromise;
    agent.history.clearEpoch++;
    releaseAnnouncement();
    const result = await pending;

    assert.equal(result, false, 'the pre-clear new-action request must be rejected');
    assert.deepEqual(historyAdds, [], 'pre-clear input must not be written into the replacement history');
});

test('a model-selected stop dispatches before its announcement finishes', async t => {
    const agent = new Agent();
    let stopCalls = 0;
    let releaseAnnouncement;
    let announcementStarted;
    const announcementStartedPromise = new Promise(resolve => { announcementStarted = resolve; });
    const pendingAnnouncement = new Promise(resolve => { releaseAnnouncement = resolve; });
    const previousSyntax = settings.show_command_syntax;
    settings.show_command_syntax = 'full';
    t.after(() => { settings.show_command_syntax = previousSyntax; });

    Object.assign(agent, {
        name: 'Andy',
        bot: Object.assign(new EventEmitter(), { modes: { flushBehaviorLog: () => '' } }),
        checkTaskDone: async () => {},
        legacyStopGeneration: 0,
        actions: {
            owner: null,
            stop: async () => { stopCalls++; return 'Agent stopped.'; },
            cancelResume() {}
        },
        self_prompter: {
            isActive: () => false,
            shouldInterrupt: () => false,
            handleUserPromptedCmd() {}
        },
        history: { add: async () => {}, save: async () => {}, getHistory: () => [] },
        prompter: { promptConvo: async () => '!stop' },
        routeResponse: async () => {
            announcementStarted();
            await pendingAnnouncement;
        },
        clearBotLogs() {}
    });

    const pending = agent.handleMessage('Player', 'Stop now.', 1);
    await announcementStartedPromise;
    assert.equal(stopCalls, 1, 'the model-selected stop must dispatch while its announcement is still pending');
    releaseAnnouncement();
    await pending;
});

test('a model-selected !stop runs even when the transcript cannot be saved', async t => {
    const agent = new Agent();
    let stopCalls = 0;
    const warnings = t.mock.method(console, 'warn', () => {});
    const previousSyntax = settings.show_command_syntax;
    settings.show_command_syntax = 'full';
    t.after(() => { settings.show_command_syntax = previousSyntax; });

    Object.assign(agent, {
        name: 'Andy',
        bot: Object.assign(new EventEmitter(), { modes: { flushBehaviorLog: () => '' } }),
        checkTaskDone: async () => {},
        legacyStopGeneration: 0,
        actions: {
            owner: null,
            stop: async () => { stopCalls++; },
            cancelResume() {}
        },
        self_prompter: {
            isActive: () => false,
            shouldInterrupt: () => false,
            handleUserPromptedCmd() {}
        },
        history: {
            add: async () => {},
            save: async () => { throw new Error('disk full'); },
            getHistory: () => []
        },
        prompter: { promptConvo: async () => '!stop' },
        routeResponse: async () => { throw new Error('chat delivery failed'); },
        clearBotLogs() {},
    });

    await agent.handleMessage('Player', 'Stop now.', 1);

    assert.equal(stopCalls, 1, 'transcript storage failure must not block a stop');
    assert.ok(warnings.mock.calls.some(call => String(call.arguments[0]).includes('transcript could not be saved')));
});


test('an interrupted legacy reply is removed before it can be persisted as assistant history', async () => {
    const agent = new Agent();
    const turns = [];
    let saveCalls = 0;
    let delivered = 0;
    Object.assign(agent, {
        name: 'Andy',
        bot: Object.assign(new EventEmitter(), { modes: { flushBehaviorLog: () => '' } }),
        legacyStopGeneration: 0,
        checkTaskDone: async () => {},
        history: {
            clearEpoch: 0,
            turns,
            add: async (name, content) => {
                turns.push({ role: name === 'system' ? 'system' : 'user', content });
            },
            append: (name, content) => {
                const turn = { role: 'assistant', content };
                turns.push(turn);
                return turn;
            },
            remove: turn => {
                const index = turns.indexOf(turn);
                if (index < 0) return false;
                turns.splice(index, 1);
                return true;
            },
            save: async () => {
                saveCalls++;
                if (saveCalls === 2) agent.legacyStopGeneration++;
            },
            getHistory: () => turns,
            compactHistory: async () => {}
        },
        self_prompter: {
            isActive: () => false,
            shouldInterrupt: () => false
        },
        prompter: {
            promptConvo: async () => 'A reply that must not be delivered.'
        },
        routeResponse: async () => { delivered++; }
    });

    await agent.handleMessage('Player', 'Hello.', 1);

    assert.ok(turns.some(turn => turn.role === 'user' && String(turn.content).includes('Hello.')));
    assert.ok(!turns.some(turn => turn.role === 'assistant' && turn.content.includes('must not be delivered')));
    assert.equal(delivered, 0);
});


test('a legacy model-selected command still executes when its announcement fails', async t => {
    const previousSyntax = settings.show_command_syntax;
    settings.show_command_syntax = 'full';
    t.after(() => { settings.show_command_syntax = previousSyntax; });
    const warnings = t.mock.method(console, 'warn', () => {});
    const agent = new Agent();
    const history = [];
    const remembered = [];
    Object.assign(agent, {
        name: 'Andy',
        bot: Object.assign(new EventEmitter(), {
            modes: {flushBehaviorLog: () => ''},
            entity: {position: {x:1,y:64,z:2}},
        }),
        checkTaskDone: async () => {},
        history: {
            clearEpoch: 0,
            add: async (role, content) => { history.push({role,content}); },
            save: async () => {},
            getHistory: () => history,
        },
        self_prompter: {
            isActive: () => false,
            shouldInterrupt: () => false,
            handleUserPromptedCmd() {},
        },
        prompter: {profile:{},promptConvo:async () => '!rememberHere("camp")'},
        memory_bank: {rememberPlace: (...args) => remembered.push(args)},
        routeResponse: async () => { throw new Error('chat delivery failed'); },
    });

    await agent.handleMessage('Player', 'Remember this location.', 1);

    assert.deepEqual(remembered, [['camp',1,64,2]]);
    assert.ok(history.some(turn => turn.role === 'system' && turn.content === 'Location saved as "camp".'));
    assert.ok(warnings.mock.calls.some(call => String(call.arguments[0]).includes('continuing execution')));
});

test('a failed transcript save does not block an explicit new-action request', async t => {
    const previousCoding = settings.allow_insecure_coding;
    settings.allow_insecure_coding = true;
    t.after(() => { settings.allow_insecure_coding = previousCoding; });
    const warnings = t.mock.method(console, 'warn', () => {});
    const agent = new Agent();
    const history = [];
    let generated = 0;
    Object.assign(agent, {
        name: 'Andy',
        legacyStopGeneration: 0,
        checkTaskDone: async () => {},
        history: {
            clearEpoch: 0,
            add: async (role, content) => { history.push({role,content}); },
            save: async () => { throw new Error('disk full'); },
            getHistory: () => history,
        },
        actions: {runAction: async (_label, action) => { await action(); return {status:'ok',message:'finished'}; }},
        coder: {generateCode: async receivedHistory => {
            assert.equal(receivedHistory, agent.history);
            generated++;
            return 'Generated a safe test result.';
        }},
        routeResponse: async () => {},
    });

    await agent.handleMessage('Player', '!newAction("Do a harmless test task")');

    assert.equal(generated, 1);
    assert.ok(history.some(turn => turn.role === 'Player' && turn.content.includes('!newAction')));
    assert.ok(warnings.mock.calls.some(call => String(call.arguments[0]).includes('in-memory history')));
});
