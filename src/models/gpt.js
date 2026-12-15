import OpenAIApi from 'openai';
import { getKey, hasKey } from '../utils/keys.js';
import { strictFormat } from '../utils/text.js';
import { applyLocalModelOptions, extractCompletionText } from './gpt_utils.js';

export function supportsStopSequences(modelName) {
    const name = String(modelName ?? '').trim().toLowerCase();
    return !/(^|[/:])(?:o\d+|gpt-5)(?:[-./:]|$)/.test(name);
}

function requestSignal(options) {
    return options?.signal ?? (typeof options?.addEventListener === 'function' ? options : undefined);
}

function appendStopSequence(content, stopSequence) {
    if (!Array.isArray(content)) return `${content ?? ''}${stopSequence}`;
    const parts = content.map(part => part && typeof part === 'object' ? { ...part } : part);
    for (let i = parts.length - 1; i >= 0; i--) {
        if ((parts[i]?.type === 'input_text' || parts[i]?.type === 'text') && typeof parts[i].text === 'string') {
            parts[i].text += stopSequence;
            return parts;
        }
    }
    parts.push({ type: 'input_text', text: stopSequence });
    return parts;
}

function toChatCompletionContent(content) {
    if (!Array.isArray(content)) return content;
    return content.map(part => {
        if (part?.type === 'input_text') return { type: 'text', text: part.text };
        if (part?.type === 'input_image') {
            return { type: 'image_url', image_url: typeof part.image_url === 'string' ? { url: part.image_url } : part.image_url };
        }
        return part && typeof part === 'object' ? { ...part } : part;
    });
}

export class GPT {
    static prefix = 'openai';
    constructor(model_name, url, params) {
        this.model_name = model_name;
        this.params = params;
        this.url = url; // store so that we know whether a custom URL has been set

        const config = {};
        if (url)
            config.baseURL = url;

        if (hasKey('OPENAI_ORG_ID'))
            config.organization = getKey('OPENAI_ORG_ID');

        config.apiKey = getKey('OPENAI_API_KEY');

        this.openai = new OpenAIApi(config);
    }

    async sendRequest(turns, systemMessage, stop_seq='***', requestOptions = {}) {
        const signal = requestSignal(requestOptions);
        const model = this.model_name || "gpt-5.4-mini";
        let res;

        try {
            console.log('Awaiting openai api response from model', model);
            // if a custom URL is set, use chat.completions
            // because custom "OpenAI-compatible" endpoints likely do not have responses endpoint
            if (this.url) {
                let messages = [{'role': 'system', 'content': systemMessage}].concat(turns);
                messages = strictFormat(messages);
                const pack = {
                    model: model,
                    messages,
                    stop: stop_seq,
                    ...(this.params || {})
                };
                applyLocalModelOptions(model, pack);
                if (!supportsStopSequences(model)) {
                    delete pack.stop;
                }
                const completion = await this.openai.chat.completions.create(pack, signal ? { signal } : undefined);
                if (completion.choices[0].finish_reason == 'length')
                    console.warn('Model response stopped with finish_reason=length; returning partial response.');
                console.log('Received.');
                res = extractCompletionText(completion);
            }
            // otherwise, use responses
            else {
                const toResponsesContent = content => {
                    const stopped = appendStopSequence(content, stop_seq);
                    if (!Array.isArray(stopped)) return stopped;
                    return stopped.map(block => {
                        if (block?.type === 'text')
                            return { ...block, type: 'input_text' };
                        if (block?.type === 'image_url') {
                            const imageUrl = typeof block.image_url === 'string'
                                ? block.image_url
                                : block.image_url?.url;
                            return {
                                type: 'input_image',
                                image_url: imageUrl,
                                ...(block.detail ? { detail: block.detail } : {})
                            };
                        }
                        return block;
                    });
                };
                let messages = strictFormat(turns);
                messages = messages.map(message => ({
                    ...message,
                    content: toResponsesContent(message.content)
                }));
                const response = await this.openai.responses.create({
                    model: model,
                    instructions: systemMessage,
                    input: messages,
                    ...(this.params || {})
                }, signal ? { signal } : undefined);
                console.log('Received.');
                res = response.output_text;
                const stop_seq_index = res.indexOf(stop_seq);
                res = stop_seq_index !== -1 ? res.slice(0, stop_seq_index) : res;
            }
        }
        catch (err) {
            if (signal?.aborted) throw signal.reason ?? err;
            if ((err.message == 'Context length exceeded' || err.code == 'context_length_exceeded') && turns.length > 1) {
                console.log('Context length exceeded, trying again with shorter context.');
                if (signal?.aborted) throw signal.reason ?? err;
                return await this.sendRequest(turns.slice(1), systemMessage, stop_seq, requestOptions);
            } else if (err.message.includes('image_url')) {
                console.log(err);
                res = 'Vision is only supported by certain models.';
            } else {
                console.log(err);
                res = 'My brain disconnected, try again.';
            }
        }
        return res;
    }

    sendVisionRequest(messages, systemMessage, imageBuffer, requestOptions = {}) {
        let imageMessages = [...messages];
        imageMessages.push({
            role: "user",
            content: [
                { type: "input_text", text: systemMessage },
                {
                    type: "input_image",
                    image_url: `data:image/jpeg;base64,${imageBuffer.toString('base64')}`
                }
            ]
        });
        if (this.url) {
            imageMessages = imageMessages.map(message => ({
                ...message,
                content: toChatCompletionContent(message.content)
            }));
        }
        return this.sendRequest(imageMessages, systemMessage, undefined, requestOptions);
    }

    async embed(text) {
        if (text.length > 8191)
            text = text.slice(0, 8191);
        const embedding = await this.openai.embeddings.create({
            model: this.model_name || "text-embedding-3-small",
            input: text,
            encoding_format: "float",
        });
        return embedding.data[0].embedding;
    }

}

const sendAudioRequest = async (text, model, voice, url) => {
    const payload = {
        model: model,
        voice: voice,
        input: text
    };

    const config = {};

    if (url)
        config.baseURL = url;

    if (hasKey('OPENAI_ORG_ID'))
        config.organization = getKey('OPENAI_ORG_ID');

    config.apiKey = getKey('OPENAI_API_KEY');

    const openai = new OpenAIApi(config);

    const mp3 = await openai.audio.speech.create(payload);
    const buffer = Buffer.from(await mp3.arrayBuffer());
    const base64 = buffer.toString("base64");
    return base64;
};

export const TTSConfig = {
    sendAudioRequest: sendAudioRequest,
    baseUrl: 'https://api.openai.com/v1',
};
