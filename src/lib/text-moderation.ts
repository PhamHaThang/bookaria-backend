import { z } from 'zod';
import { env, logger } from '../config';

const INVISIBLE_CONTROL_CHARS = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/gu;
const MODERATION_TIMEOUT_MS = 5_000;
const MODERATION_MODEL = 'omni-moderation-latest';

const ModerationResponseSchema = z.object({
    results: z
        .array(
            z.object({
                flagged: z.boolean(),
            }),
        )
        .min(1),
});

export type TextModerationResult = { ok: true; sanitized: string } | { ok: false; message: string };

export async function moderateText(
    rawText: string,
    signal?: AbortSignal,
): Promise<TextModerationResult> {
    const sanitized = rawText.normalize('NFC').replace(INVISIBLE_CONTROL_CHARS, '').trim();
    if (!sanitized) {
        return { ok: false, message: 'Hãy nhập nội dung cần đọc.' };
    }

    if (!env.MODERATION_API_KEY) {
        return { ok: true, sanitized };
    }

    const combined = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(MODERATION_TIMEOUT_MS)])
        : AbortSignal.timeout(MODERATION_TIMEOUT_MS);

    try {
        const response = await fetch(`${env.MODERATION_BASE_URL.replace(/\/$/, '')}/moderations`, {
            method: 'POST',
            redirect: 'error',
            signal: combined,
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${env.MODERATION_API_KEY}`,
            },
            body: JSON.stringify({
                model: MODERATION_MODEL,
                input: sanitized,
            }),
        });
        if (!response.ok) {
            await response.body?.cancel();
            logger.warn({ status: response.status }, 'Moderation API trả về trạng thái lỗi.');
            return { ok: true, sanitized };
        }
        const parsed = ModerationResponseSchema.parse(await response.json());
        if (parsed.results[0]?.flagged) {
            return {
                ok: false,
                message:
                    'Nội dung chưa phù hợp với tiêu chuẩn an toàn của Bookaria. Hãy chỉnh lại văn bản rồi thử lại.',
            };
        }
        return { ok: true, sanitized };
    } catch (err) {
        if (signal?.aborted) throw err;
        logger.warn({ err }, 'Không thể gọi Moderation API; tạm cho phép yêu cầu tiếp tục.');
        return { ok: true, sanitized };
    }
}
