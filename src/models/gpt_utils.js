/**
 * Apply narrowly scoped options for local OpenAI-compatible providers.
 * Qwen command-generation models use a separate reasoning field and support
 * disabling template thinking so command output remains in message.content.
 */
export function applyLocalModelOptions(model, request) {
    if (typeof model === 'string' && model.toLowerCase().includes('qwen')) {
        request.chat_template_kwargs = {
            ...(request.chat_template_kwargs || {}),
            enable_thinking: false,
        };
    }
    return request;
}

/** Prefer the normal completion, but support endpoints that return only reasoning_content. */
export function extractCompletionText(completion) {
    const message = completion?.choices?.[0]?.message;
    const content = message?.content;
    if (typeof content === 'string' && content.length > 0) return content;
    const reasoning = message?.reasoning_content;
    return typeof reasoning === 'string' ? reasoning : '';
}
