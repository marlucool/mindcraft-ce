import Anthropic from '@anthropic-ai/sdk';
import { strictFormat } from '../utils/text.js';
import { getKey } from '../utils/keys.js';
import { defaultClaudeMaxTokens } from './claude_limits.js';
import { asBlocks, markTextRequest } from './prompt_cache.js';
import { isFreshTurn } from './prompt_layout.js';

function requestSignal(options) {
    return options?.signal ?? (typeof options?.addEventListener === 'function' ? options : undefined);
}

export class Claude {
    static prefix = 'anthropic';
    constructor(model_name, url, params) {
        this.model_name = model_name;
        this.params = params || {};

        let config = {};
        if (url)
            config.baseURL = url;
        
        config.apiKey = getKey('ANTHROPIC_API_KEY');

        this.anthropic = new Anthropic(config);
    }

    async sendRequest(turns, systemMessage, _imageBuffer = null, requestOptions = {}) {
        const signal = requestSignal(requestOptions);
        // The fresh block is sent once, after the conversation. Pull it off before
        // formatting so strictFormat cannot merge it into a cached history block.
        const sourceTurns = [...(turns ?? [])];
        let fresh = '';
        if (isFreshTurn(sourceTurns.at(-1))) {
            fresh = sourceTurns.pop().content;
        }
        // Convert user/system turns to independent text blocks before strictFormat:
        // adjacent turns may be merged as content arrays, but their cached bytes stay
        // separate so a later turn does not invalidate an earlier cache marker.
        let messages = strictFormat(sourceTurns.map(asBlocks));
        // Claude 4.6 and later reject a request ending on an assistant turn (a prefill).
        // A fresh user block closes conversational requests; one-shot requests need a filler.
        if (!fresh && messages.length > 0 && messages[messages.length - 1].role === 'assistant')
            messages.push({role: 'user', content: '_'});
        const body = markTextRequest({ system: systemMessage, messages }, { fresh });
        messages = body.messages;
        // The default goes in a copy: the native tool path reads this.params as well, and a default written
        // into it here used to become that path's limit too.
        const params = {...this.params};
        const model = this.model_name || 'claude-sonnet-4-6';
        if (!params.max_tokens) {
            // max_tokens must be greater than thinking.budget_tokens, and older Claude models cap output
            // below the newer default, so the default depends on the model (see claude_limits.js).
            params.max_tokens = defaultClaudeMaxTokens(model, params.thinking?.budget_tokens);
        }
        let res = null;
        try {
            console.log(`Awaiting anthropic response from ${this.model_name}...`)
            // Newer models now and then end a turn with no text at all; one more try fixes it.
            for (let attempt = 1; attempt <= 2; attempt++) {
                const resp = await this.anthropic.messages.create({
                    model,
                    system: body.system,
                    messages,
                    ...params
                }, signal ? { signal } : undefined);

                console.log('Received.')
                if (resp.stop_reason === 'refusal') {
                    console.warn('Claude declined to respond:', resp.stop_details?.category ?? 'no category');
                    return "Sorry, I can't respond to that.";
                }
                // The first text block with something in it. A lone tab is a real answer ("nothing to say").
                const textContent = resp.content.find(content => content.type === 'text' && content.text);
                if (textContent) {
                    res = textContent.text;
                    break;
                }
                console.warn(`No text content found in the response (stop_reason ${resp.stop_reason}, attempt ${attempt} of 2).`);
                res = 'No response from Claude.';
                // A reply cut off at max_tokens would be cut off again.
                if (resp.stop_reason !== 'end_turn') break;
            }
        }
        catch (err) {
            if (signal?.aborted) throw signal.reason ?? err;
            if (err.message.includes("does not support image input")) {
                res = "Vision is only supported by certain models.";
            } else {
                res = "My brain disconnected, try again.";
            }
            console.log(err);
        }
        return res;
    }

    async sendVisionRequest(turns, systemMessage, imageBuffer, requestOptions = {}) {
        const imageMessages = [...turns];
        imageMessages.push({
            role: "user",
            content: [
                {
                    type: "text",
                    text: systemMessage
                },
                {
                    type: "image",
                    source: {
                        type: "base64",
                        media_type: "image/jpeg",
                        data: imageBuffer.toString('base64')
                    }
                }
            ]
        });

        return this.sendRequest(imageMessages, systemMessage, undefined, requestOptions);
    }

    async embed(text) {
        const error = new Error('Embeddings are not supported by Claude.');
        // This is a local capability limitation, not a provider request. The usage
        // meter must not count it as an unknown-token API call.
        error.code = 'embedding_not_supported';
        throw error;
    }
}
