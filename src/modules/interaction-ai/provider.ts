import { z } from 'zod';
import { env } from '../../config/env';
import { AppError } from '../../utils/api-error';
import type { Complete, Message } from './generation';

const responseSchema = z.object({
    model: z.string().max(200),
    choices: z
        .array(
            z.object({
                finish_reason: z.string().nullable(),
                message: z.object({
                    content: z.string().max(32000).nullable(),
                    refusal: z.string().nullable().optional(),
                }),
            }),
        )
        .min(1),
    usage: z
        .object({ prompt_tokens: z.int().nonnegative(), completion_tokens: z.int().nonnegative() })
        .optional(),
});

const streamChunkSchema = z.object({
    model: z.string().max(200).optional(),
    choices: z
        .array(
            z.object({
                finish_reason: z.string().nullable().optional(),
                delta: z
                    .object({
                        content: z.string().nullable().optional(),
                        refusal: z.string().nullable().optional(),
                    })
                    .optional(),
            }),
        )
        .optional(),
    usage: z
        .object({ prompt_tokens: z.int().nonnegative(), completion_tokens: z.int().nonnegative() })
        .nullable()
        .optional(),
});

const VISION_MIN_TIMEOUT_MS = 90_000;
const MAX_JSON_BYTES = 256_000;
const MAX_SSE_BYTES = 512_000;

function hasVisionParts(messages: Message[]) {
    return messages.some(
        (message) =>
            Array.isArray(message.content) &&
            message.content.some((part) => part.type === 'image_url'),
    );
}

async function readBoundedText(
    body: ReadableStream<Uint8Array>,
    maxBytes: number,
): Promise<string> {
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        if (bytes > maxBytes) throw new Error('provider response too large');
        chunks.push(chunk.value);
    }
    return Buffer.concat(chunks).toString('utf8');
}

async function readSseCompletion(body: ReadableStream<Uint8Array>) {
    const reader = body.getReader();
    const decoder = new TextDecoder('utf8');
    let bytes = 0;
    let buffer = '';
    let content = '';
    let model = '';
    let finishReason: string | null = null;
    let refusal: string | null = null;
    let inputTokens: number | null = null;
    let outputTokens: number | null = null;

    const processLine = (rawLine: string) => {
        const line = rawLine.trim();
        if (!line.startsWith('data:')) return;
        const data = line.slice(5).trim();
        if (!data || data === '[DONE]') return;
        const parsed = streamChunkSchema.parse(JSON.parse(data));
        if (parsed.model) model = parsed.model;
        if (parsed.usage) {
            inputTokens = parsed.usage.prompt_tokens;
            outputTokens = parsed.usage.completion_tokens;
        }
        const choice = parsed.choices?.[0];
        if (!choice) return;
        if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
            finishReason = choice.finish_reason;
        }
        if (choice.delta?.refusal) refusal = choice.delta.refusal;
        if (choice.delta?.content) {
            content += choice.delta.content;
            if (content.length > 32000) throw new Error('provider response too large');
        }
    };

    while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        if (bytes > MAX_SSE_BYTES) throw new Error('provider response too large');
        buffer += decoder.decode(chunk.value, { stream: true });
        const lines = buffer.split(/\r?\n/u);
        buffer = lines.pop() ?? '';
        for (const line of lines) processLine(line);
    }
    buffer += decoder.decode();
    for (const line of buffer.split(/\r?\n/u)) processLine(line);

    if (finishReason !== 'stop' || refusal || !content) {
        throw new Error('incomplete provider response');
    }
    return {
        text: content,
        model: model || env.AI_MODEL,
        inputTokens,
        outputTokens,
    };
}

export const completeInteraction: Complete = async (messages, signal) => {
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(new URL(env.AI_BASE_URL).hostname);
    if (!env.AI_MODEL || (!local && !env.AI_API_KEY))
        throw new AppError(
            'AI_UNAVAILABLE',
            'Backend chưa cấu hình mô hình AI. Bạn vẫn có thể tạo tương tác bằng bộ mẫu.',
        );
    const streaming = hasVisionParts(messages);
    const timeoutMs = streaming
        ? Math.min(120_000, Math.max(env.AI_TIMEOUT_MS, VISION_MIN_TIMEOUT_MS))
        : env.AI_TIMEOUT_MS;
    const controller = new AbortController();
    const combined = AbortSignal.any([
        controller.signal,
        AbortSignal.timeout(timeoutMs),
        ...(signal ? [signal] : []),
    ]);
    try {
        const response = await fetch(`${env.AI_BASE_URL.replace(/\/$/, '')}/chat/completions`, {
            method: 'POST',
            redirect: 'error',
            signal: combined,
            headers: {
                'Content-Type': 'application/json',
                ...(env.AI_API_KEY ? { Authorization: `Bearer ${env.AI_API_KEY}` } : {}),
            },
            body: JSON.stringify({
                model: env.AI_MODEL,
                messages,
                stream: streaming,
                ...(streaming ? { stream_options: { include_usage: true } } : {}),
                max_completion_tokens: 4096,
                response_format: { type: 'json_object' },
            }),
        });
        if (!response.ok || !response.body) throw new Error('provider unavailable');
        if (streaming && response.headers.get('content-type')?.includes('text/event-stream')) {
            return await readSseCompletion(response.body);
        }
        const parsed = responseSchema.parse(
            JSON.parse(await readBoundedText(response.body, MAX_JSON_BYTES)),
        );
        const choice = parsed.choices[0];
        if (choice?.finish_reason !== 'stop' || choice.message.refusal || !choice.message.content)
            throw new Error('incomplete provider response');
        return {
            text: choice.message.content,
            model: parsed.model,
            inputTokens: parsed.usage?.prompt_tokens ?? null,
            outputTokens: parsed.usage?.completion_tokens ?? null,
        };
    } catch {
        // Provider bodies may contain account details; never expose them through errors or logs.
        throw new AppError(
            'AI_UNAVAILABLE',
            combined.aborted
                ? 'AI đã hết thời gian chờ hoặc yêu cầu đã bị hủy. Hãy thử yêu cầu ngắn hơn.'
                : 'Không nhận được kết quả AI hoàn chỉnh. Kiểm tra cấu hình mô hình hoặc thử lại sau.',
        );
    } finally {
        controller.abort();
    }
};
