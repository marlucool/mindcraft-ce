import { writeFileSync, readFileSync, mkdirSync, existsSync, renameSync } from 'fs';
import { NPCData } from './npc/data.js';
import settings from './settings.js';


export class History {
    constructor(agent) {
        this.agent = agent;
        this.name = agent.name;
        this.memory_fp = `./bots/${this.name}/memory.json`;
        this.full_history_fp = undefined;

        mkdirSync(`./bots/${this.name}/histories`, { recursive: true });

        this.turns = [];

        // Natural language memory as a summary of recent messages + previous memory
        this.memory = '';

        // Maximum number of messages to keep in context before saving chunk to memory
        this.max_messages = settings.max_messages;

        // Number of messages to remove from current history and save into memory
        this.summary_chunk_size = 5;
        this.compactionPromise = null;
        this.clearEpoch = 0;
        this.compactionFailures = 0;
        this.compactionRetryAt = 0;
        // chunking reduces expensive calls to promptMemSaving and appendFullHistory
        // and improves the quality of the memory summary
    }

    getHistory() { // expects an Examples object
        // If compaction is over the configured limit (including during a persistent
        // archive failure), keep the model prompt bounded without deleting any stored
        // turns. The full transcript remains in this.turns and memory.json.
        if (!Number.isInteger(this.max_messages) || this.max_messages <= 0) {
            return JSON.parse(JSON.stringify(this.turns));
        }
        const maxMessages = this.max_messages;
        if (this.turns.length >= maxMessages) {
            const keep = Math.max(1, maxMessages - 1);
            const recent = keep > 0 ? this.turns.slice(-keep) : [];
            return JSON.parse(JSON.stringify([
                {
                    role: 'system',
                    content: 'Earlier conversation turns are retained in history storage but temporarily omitted from this prompt because memory compaction has not completed.'
                },
                ...recent
            ]));
        }
        return JSON.parse(JSON.stringify(this.turns));
    }

    async summarizeMemories(turns) {
        console.log("Storing memories...");
        let summary = await this.agent.prompter.promptMemSaving(turns);
        if (typeof summary !== 'string' || !summary.trim()) {
            throw new Error('Memory summarization returned no usable summary.');
        }
        summary = summary.trim();

        if (summary.length > 500) {
            summary = summary.slice(0, 500);
            summary += '...(Memory truncated to 500 chars. Compress it more next time)';
        }

        console.log("Memory updated to: ", summary);
        return summary;
    }

    async compactHistory() {
        // Serialize compactions so concurrent messages cannot summarize and remove the same turns twice.
        if (this.compactionPromise) {
            const completed = await this.compactionPromise;
            if (!completed) return;
            return await this.compactHistory();
        }
        if (this.turns.length < this.max_messages) return;
        // Never summarize the sole/latest turn: it may be the new player request
        // that the agent still needs to answer, especially with max_messages=1.
        if (this.turns.length <= 1) return false;
        // A persistent disk/provider fault must not trigger a paid summarization
        // request for every incoming message while the archive remains unavailable.
        if (Date.now() < this.compactionRetryAt) return false;

        const sourceTurns = this.turns;
        const clearEpoch = this.clearEpoch;
        const chunkSize = Math.min(this.summary_chunk_size, sourceTurns.length - 1);
        const chunk = sourceTurns.slice(0, chunkSize);
        const remaining = this.turns.slice(chunk.length);
        while (remaining.length > 1 && remaining[0].role === 'assistant') {
            chunk.push(remaining.shift());
        }

        const compaction = (async () => {
            try {
                const nextMemory = await this.summarizeMemories(chunk);
                // A clear or replacement while the model was running invalidates this
                // snapshot. Never let a stale summary repopulate cleared conversation state.
                // A turn can be removed in-place while the summary model is pending
                // (for example, when a legacy reply is rolled back). Array identity and
                // clearEpoch alone do not detect that mutation. Never archive or commit
                // a snapshot unless every captured turn is still present.
                const capturedTurns = new Set(chunk);
                const snapshotIsCurrent = () => this.clearEpoch === clearEpoch
                    && this.turns === sourceTurns
                    && chunk.every(turn => this.turns.includes(turn));
                if (!snapshotIsCurrent()) {
                    console.warn('Discarding stale history compaction after captured turns changed.');
                    return false;
                }
                // Archive source turns before committing the summary/removal. An archive
                // failure must leave the old memory and active turns intact.
                await this.appendFullHistory(chunk);
                if (!snapshotIsCurrent()) {
                    console.warn('Discarding stale history compaction after history changed during archiving.');
                    return false;
                }
                this.memory = nextMemory;
                // Remove only the exact objects captured by this compaction. Do not use
                // a positional splice: newer turns may have shifted after a rollback.
                for (const turn of capturedTurns) {
                    const index = this.turns.indexOf(turn);
                    if (index >= 0) this.turns.splice(index, 1);
                }
                this.compactionFailures = 0;
                this.compactionRetryAt = 0;
                return true;
            } catch (error) {
                // Keep both the previous summary and all source turns. Back off before
                // retrying so a persistent disk/provider fault cannot cause a request storm.
                this.compactionFailures = (this.compactionFailures || 0) + 1;
                const retryDelay = Math.min(60000, 1000 * (2 ** Math.min(this.compactionFailures - 1, 6)));
                this.compactionRetryAt = Date.now() + retryDelay;
                console.error(
                    'Memory compaction failed; retaining the previous memory and conversation turns. Retry in ' + retryDelay + 'ms:',
                    error
                );
                return false;
            }
        })();

        this.compactionPromise = compaction;
        try {
            return await compaction;
        } finally {
            if (this.compactionPromise === compaction) this.compactionPromise = null;
        }
    }

    async appendFullHistory(to_store) {
        let historyPath = this.full_history_fp;
        if (historyPath === undefined) {
            const string_timestamp = new Date().toLocaleString().replace(/[/:]/g, '-').replace(/ /g, '').replace(/,/g, '_');
            historyPath = `./bots/${this.name}/histories/${string_timestamp}.json`;
            writeFileSync(historyPath, '[]', 'utf8');
        }

        const data = readFileSync(historyPath, 'utf8');
        const full_history = JSON.parse(data);
        full_history.push(...to_store);

        // Write a complete replacement, then atomically swap it into place. Propagate
        // failures so compactHistory can retain its source turns for a later retry.
        const temporary = `${historyPath}.${process.pid}.tmp`;
        writeFileSync(temporary, JSON.stringify(full_history, null, 4), 'utf8');
        renameSync(temporary, historyPath);
        this.full_history_fp = historyPath;
    }

    append(name, content) {
        let role = 'assistant';
        if (name === 'system') {
            role = 'system';
        }
        else if (name !== this.name) {
            role = 'user';
            content = `${name}: ${content}`;
        }
        const turn = { role, content };
        this.turns.push(turn);
        return turn;
    }

    remove(turn) {
        const index = this.turns.indexOf(turn);
        if (index < 0) return false;
        this.turns.splice(index, 1);
        return true;
    }

    async add(name, content, { compact = true } = {}) {
        const turn = this.append(name, content);
        if (compact && this.turns.length >= this.max_messages) {
            await this.compactHistory();
        }
        return turn;
    }

    async save() {
        try {
            const data = {
                memory: this.memory,
                turns: this.turns,
                self_prompting_state: this.agent.self_prompter.state,
                self_prompt: this.agent.self_prompter.isStopped() ? null : this.agent.self_prompter.prompt,
                taskStart: this.agent.task.taskStartTime,
                last_sender: this.agent.last_sender,
                agent_system: this.agent.agentSystem?.snapshot(),
                route_memory: this.agent.memory_bank?.getRouteData?.()
            };
            const temporary = `${this.memory_fp}.${process.pid}.tmp`;
            writeFileSync(temporary, JSON.stringify(data, null, 2));
            renameSync(temporary, this.memory_fp);
            console.log('Saved memory to:', this.memory_fp);
        } catch (error) {
            console.error('Failed to save history:', error);
            throw error;
        }
    }

    load() {
        try {
            if (!existsSync(this.memory_fp)) {
                console.log('No memory file found.');
                return null;
            }
            const data = JSON.parse(readFileSync(this.memory_fp, 'utf8'));
            if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Memory file must contain an object');
            this.clearEpoch++;
            this.compactionFailures = 0;
            this.compactionRetryAt = 0;
            this.memory = typeof data.memory === 'string' ? data.memory : '';
            this.turns = Array.isArray(data.turns) ? data.turns.filter(t => t && ['system','user','assistant'].includes(t.role) && typeof t.content === 'string') : [];
            this.agent.memory_bank?.loadRouteData?.(data.route_memory);
            this.agent.agentSystem?.restore(data.agent_system, this.getHistory());
            console.log('Loaded memory:', this.memory);
            return data;
        } catch (error) {
            console.error('Failed to load history:', error);
            const backup = `${this.memory_fp}.corrupt-${Date.now()}`;
            try { renameSync(this.memory_fp, backup); console.warn('Preserved unreadable memory at:', backup); }
            catch (backupError) { console.warn('Could not preserve unreadable memory:', backupError.message); }
            this.clear();
            return null;
        }
    }

    clear() {
        // Invalidate a summary request that may still be awaiting a model response.
        this.clearEpoch++;
        this.compactionFailures = 0;
        this.compactionRetryAt = 0;
        this.turns = [];
        this.memory = '';
    }
}
