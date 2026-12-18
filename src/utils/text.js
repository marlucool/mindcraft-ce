/**
 * Remove model-internal <think> traces. An unclosed trace is discarded to end-of-response
 * rather than being exposed as assistant output.
 */
export function stripThinking(content) {
    const source = typeof content === 'string' ? content : '';
    // The default conversation template uses a literal tab as a quiet-turn sentinel.
    // Preserve it across providers that call this shared filter inside their adapter.
    if (source === '\t') return '\t';
    const markers = /<think>|<\/think>/gi;
    let result = '';
    let cursor = 0;
    let insideThinking = false;
    let match;

    while ((match = markers.exec(source)) !== null) {
        const isOpening = match[0].toLowerCase() === '<think>';
        if (isOpening) {
            if (!insideThinking) result += source.slice(cursor, match.index);
            insideThinking = true;
        } else if (insideThinking) {
            insideThinking = false;
        }
        // A closing-only trace is malformed but still marks the preceding
        // segment as reasoning (for example: "private thought</think>answer").
        // Discard that segment instead of joining it to the visible answer.
        cursor = markers.lastIndex;
    }

    // An unfinished reasoning block is discarded through end-of-response.
    if (!insideThinking) result += source.slice(cursor);
    return result.trim();
}

export function stringifyTurns(turns) {
    let res = '';
    for (let turn of turns) {
        if (turn.role === 'assistant') {
            res += `\nYour output:\n${turn.content}`;
        } else if (turn.role === 'system') {
            res += `\nSystem output: ${turn.content}`;
        } else {
            res += `\nUser input: ${turn.content}`;
        
        }
    }
    return res.trim();
}

export function toSinglePrompt(turns, system=null, stop_seq='***', model_nickname='assistant') {
    let prompt = system ? `${system}${stop_seq}` : '';
    let role = '';
    turns.forEach((message) => {
        role = message.role;
        if (role === 'assistant') role = model_nickname;
        prompt += `${role}: ${message.content}${stop_seq}`;
    });
    if (role !== model_nickname) // if the last message was from the user/system, add a prompt for the model. otherwise, pretend we are extending the model's own message
        prompt += model_nickname + ": ";
    return prompt;
}

function _getWords(text) {
    if (typeof text !== 'string') return [];
    return text
        .replace(/([a-z])([A-Z])/g, '$1 $2')
        .replace(/[^a-zA-Z]+/g, ' ')
        .trim()
        .toLowerCase()
        .split(' ')
        .filter(Boolean);
}

export function wordOverlapScore(text1, text2) {
    // Jaccard similarity over unique, non-empty tokens. Counting duplicate words
    // inflated scores above 1 and made an empty query look like a perfect match.
    const words1 = new Set(_getWords(String(text1 ?? '')).filter(Boolean));
    const words2 = new Set(_getWords(String(text2 ?? '')).filter(Boolean));
    if (words1.size === 0 || words2.size === 0) return 0;
    let intersection = 0;
    for (const word of words1) {
        if (words2.has(word)) intersection++;
    }
    const union = words1.size + words2.size - intersection;
    return union === 0 ? 0 : intersection / union;
}

// ensures stricter turn order and roles:
// - system messages are treated as user messages and prefixed with SYSTEM:
// - combines repeated messages from users
// - separates repeat assistant messages with filler user messages
// This function is intentionally pure: callers can safely reuse their original
// history after provider-specific formatting.
function contentParts(content) {
    if (Array.isArray(content)) {
        return content
            .filter(block => block && !(block.type === 'text' &&
                (typeof block.text !== 'string' || !block.text.trim())))
            .map(block => ({ ...block }));
    }
    if (typeof content === 'string') {
        const text = content.trim();
        return text ? [{ type: 'text', text }] : [];
    }
    if (content === undefined || content === null) return [];
    return [{ type: 'text', text: String(content) }];
}

function mergeContent(left, right) {
    if (typeof left === 'string' && typeof right === 'string') {
        const a = left.trim();
        const b = right.trim();
        return a && b ? `${a}\n${b}` : a || b;
    }
    return [...contentParts(left), ...contentParts(right)];
}

// Enforces stricter turn order and roles:
// - system messages are treated as user messages and prefixed with SYSTEM:
// - combines repeated messages from users without flattening multimodal parts
// - separates repeat assistant messages with filler user messages
// This function is intentionally pure: callers can safely reuse their original
// history after provider-specific formatting.
export function strictFormat(turns) {
    let prev_role = null;
    const messages = [];
    const filler = () => ({role: 'user', content: '_'});

    for (const source of turns) {
        const msg = {
            ...source,
            content: Array.isArray(source.content)
                ? contentParts(source.content)
                : typeof source.content === 'string' ? source.content.trim() : source.content,
        };

        if (msg.role === 'system') {
            msg.role = 'user';
            if (Array.isArray(msg.content)) {
                msg.content = [{ type: 'text', text: 'SYSTEM: ' }, ...msg.content];
            } else {
                msg.content = 'SYSTEM: ' + (msg.content ?? '');
            }
        }

        if (msg.role === prev_role && msg.role === 'assistant') {
            messages.push(filler());
            messages.push(msg);
        }
        else if (msg.role === prev_role) {
            const index = messages.length - 1;
            messages[index] = {
                ...messages[index],
                content: mergeContent(messages[index].content, msg.content),
            };
        }
        else {
            messages.push(msg);
        }
        prev_role = msg.role;
    }

    if (messages.length > 0 && messages[0].role !== 'user') {
        messages.unshift(filler()); // anthropic requires user message to start
    }
    if (messages.length === 0) {
        messages.push(filler());
    }
    return messages;
}

// A slash that looks similar but cannot start a Minecraft server command.
const PLAIN_SLASH = '∕';

/**
 * Keep every chunk sent by Mineflayer as chat. A later chunk beginning with '/' can
 * otherwise be interpreted as a server command, including on older servers that trim spaces.
 */
export function keepChatPiecesPlain(message, limit = 256) {
    if (!(limit > 0)) return message;
    return message.split('\n').map(line => {
        let kept = '';
        for (let i = 0; i < line.length; i += limit) {
            kept += line.substring(i, i + limit).replace(/^(\s*)\//, `$1${PLAIN_SLASH}`);
        }
        return kept;
    }).join('\n');
}
