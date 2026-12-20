import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ZodError } from 'zod';
import { env } from '../../config/env';
import {
    generateNarration,
    resetNarrationStateForTest,
} from '../../modules/narration/narration.service';
import { NarrationBodySchema } from '../../schema/api/narration.schema';
import { moderateText } from '../text-moderation';

const mockFetch = vi.fn<typeof fetch>();

describe('moderateText (omni-moderation-latest)', () => {
    const originalKey = env.MODERATION_API_KEY;
    const originalBaseUrl = env.MODERATION_BASE_URL;
    const originalTtsUrl = env.ZEROTTS_URL;

    beforeEach(() => {
        env.MODERATION_API_KEY = 'test-moderation-key';
        env.MODERATION_BASE_URL = 'https://api.openai.com/v1';
        env.ZEROTTS_URL = 'https://tts.example.com';
        vi.stubGlobal('fetch', mockFetch);
        mockFetch.mockReset();
        resetNarrationStateForTest();
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        env.MODERATION_API_KEY = originalKey;
        env.MODERATION_BASE_URL = originalBaseUrl;
        env.ZEROTTS_URL = originalTtsUrl;
        resetNarrationStateForTest();
    });

    it('skips the moderation API call when MODERATION_API_KEY is empty and strips invisible chars', async () => {
        env.MODERATION_API_KEY = '';
        const result = await moderateText('Xin\u200B chào\uFEFF Bookaria\u202E!');
        expect(result).toEqual({ ok: true, sanitized: 'Xin chào Bookaria!' });
        expect(mockFetch).not.toHaveBeenCalled();
    });

    it('allows text when omni-moderation-latest returns flagged: false', async () => {
        mockFetch.mockResolvedValueOnce(
            new Response(JSON.stringify({ results: [{ flagged: false }] }), { status: 200 }),
        );
        const result = await moderateText('Chào mừng bạn đến với trang sách mới.');
        expect(result).toEqual({ ok: true, sanitized: 'Chào mừng bạn đến với trang sách mới.' });
        expect(mockFetch).toHaveBeenCalledTimes(1);
        const [url, init] = mockFetch.mock.calls[0] ?? [];
        expect(url).toBe('https://api.openai.com/v1/moderations');
        expect(init?.headers).toMatchObject({
            Authorization: 'Bearer test-moderation-key',
            'Content-Type': 'application/json',
        });
        expect(JSON.parse(String(init?.body))).toEqual({
            model: 'omni-moderation-latest',
            input: 'Chào mừng bạn đến với trang sách mới.',
        });
    });

    it('blocks text when omni-moderation-latest returns flagged: true', async () => {
        mockFetch.mockResolvedValueOnce(
            new Response(JSON.stringify({ results: [{ flagged: true }] }), { status: 200 }),
        );
        const result = await moderateText('Nội dung giả lập bị gắn cờ.');
        expect(result.ok).toBe(false);
    });

    it('fails open on non-OK status or transient network errors', async () => {
        mockFetch.mockResolvedValueOnce(new Response('error', { status: 500 }));
        await expect(moderateText('Xin chào.')).resolves.toEqual({
            ok: true,
            sanitized: 'Xin chào.',
        });

        mockFetch.mockRejectedValueOnce(new TypeError('network down'));
        await expect(moderateText('Xin chào.')).resolves.toEqual({
            ok: true,
            sanitized: 'Xin chào.',
        });
    });

    it('rethrows when caller signal is aborted', async () => {
        const controller = new AbortController();
        controller.abort(new DOMException('Cancelled', 'AbortError'));
        mockFetch.mockRejectedValueOnce(controller.signal.reason);
        await expect(moderateText('Xin chào.', controller.signal)).rejects.toBe(
            controller.signal.reason,
        );
    });

    it('rejects flagged text in generateNarration before calling ZeroTTS', async () => {
        mockFetch.mockResolvedValueOnce(
            new Response(JSON.stringify({ results: [{ flagged: true }] }), { status: 200 }),
        );
        const body = NarrationBodySchema.parse({
            text: 'Văn bản giả lập bị kiểm duyệt chặn.',
            voice: 'maichi',
        });
        await expect(
            generateNarration('user-1', body, new AbortController().signal),
        ).rejects.toBeInstanceOf(ZodError);
        expect(mockFetch).toHaveBeenCalledTimes(1);
        expect(mockFetch.mock.calls[0]?.[0]).toBe('https://api.openai.com/v1/moderations');
    });
});
