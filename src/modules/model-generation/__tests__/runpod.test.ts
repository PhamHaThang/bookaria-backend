import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { checkUploadRequest } from '../../../schema';
import { storeGeneratedModel } from '../../../worker/handlers/generate-model';
import { generateModel, ModelStream } from '../runpod';

function fixture(external = false) {
    const json = Buffer.from(
        JSON.stringify({
            meshes: [{}],
            textures: [{}],
            images: [{ bufferView: 0 }],
            buffers: external ? [{ uri: 'https://external.test/buffer.bin' }] : [{ byteLength: 0 }],
        }).padEnd(256),
    );
    const bytes = Buffer.alloc(20 + json.length);
    bytes.write('glTF');
    bytes.writeUInt32LE(2, 4);
    bytes.writeUInt32LE(bytes.length, 8);
    bytes.writeUInt32LE(json.length, 12);
    bytes.writeUInt32LE(0x4e4f534a, 16);
    json.copy(bytes, 20);
    return {
        bytes,
        events: [
            {
                type: 'file_meta',
                size: bytes.length,
                chunks: 2,
                sha256: createHash('sha256').update(bytes).digest('hex'),
            },
            { type: 'file_chunk', index: 1, data: bytes.subarray(100).toString('base64') },
            { type: 'file_chunk', index: 0, data: bytes.subarray(0, 100).toString('base64') },
            {
                type: 'result',
                action: 'pipeline',
                data: {
                    moderation: { ok: true, is_nsfw: false },
                    texture_moderation: { ok: true, is_nsfw: false },
                },
            },
            { type: 'done' },
        ],
    };
}

describe('Hunyuan streamed model boundary', () => {
    it('accepts out-of-order chunks and identical duplicates after checking SHA-256', () => {
        const { bytes, events } = fixture();
        const stream = new ModelStream();
        for (const event of events) stream.add(event);
        stream.add(events[1]);
        expect(stream.finish()).toEqual(bytes);
    });
    it('rejects missing chunks, conflicting chunks, corrupted hashes and external resources', () => {
        const { events } = fixture();
        const missing = new ModelStream();
        missing.add(events[0]);
        missing.add(events[1]);
        expect(() => missing.finish()).toThrow();
        expect(() => missing.add({ ...events[1], data: 'AAAA' })).toThrow();
        const corrupt = new ModelStream();
        corrupt.add({ ...events[0], sha256: '0'.repeat(64) });
        for (const event of events.slice(1)) corrupt.add(event);
        expect(() => corrupt.finish()).toThrow();
        const external = new ModelStream();
        for (const event of fixture(true).events) external.add(event);
        expect(() => external.finish()).toThrow();
    });
    it('rejects oversized metadata and malformed base64 and sanitizes worker errors', () => {
        const stream = new ModelStream();
        expect(() => stream.add({ ...fixture().events[0], size: 51 * 1024 * 1024 })).toThrow();
        stream.add(fixture().events[0]);
        expect(() => stream.add({ type: 'file_chunk', index: 0, data: '!!!!' })).toThrow();
        expect(() => stream.add({ type: 'error', error: 'secret worker stack trace' })).toThrow(
            'Dịch vụ không tạo được mô hình từ ảnh này',
        );
        expect(() => stream.add({ type: 'error', error: 'NSFW detected' })).toThrow(
            'Ảnh không qua bước kiểm tra nội dung an toàn',
        );
        expect(() =>
            stream.add({ type: 'error', error: 'Image alpha channel is fully transparent.' }),
        ).toThrow('trong suốt hoàn toàn');
        expect(() =>
            stream.add({ type: 'error', error: 'Hunyuan3D shape generation returned empty mesh.' }),
        ).toThrow('Không dựng được khối 3D');
        expect(() =>
            stream.add({ type: 'error', error: 'Texture pipeline returned no data.' }),
        ).toThrow('Không tạo được màu sắc và chất liệu 3D');
        expect(() =>
            stream.add({ type: 'error', error: 'Invalid image format or corrupted image' }),
        ).toThrow('Ảnh đầu vào không đọc được');
    });
    it('rejects output from a worker that did not confirm moderation', () => {
        const stream = new ModelStream();
        for (const event of fixture().events.filter((event) => event.type !== 'result'))
            stream.add(event);
        expect(() => stream.finish()).toThrow();
    });
    it('uses the moderated textured pipeline and drains the last stream page', async () => {
        const { bytes, events } = fixture();
        const request = vi
            .fn()
            .mockResolvedValueOnce({ id: 'remote-job' })
            .mockResolvedValueOnce({
                status: 'COMPLETED',
                stream: events.map((output) => ({ output })),
            })
            .mockResolvedValueOnce({ status: 'COMPLETED', stream: [] });
        const accepted = vi.fn();
        const result = await generateModel(
            Buffer.from('image'),
            new AbortController().signal,
            accepted,
            vi.fn(),
            request,
        );
        expect(result).toEqual(bytes);
        expect(accepted).toHaveBeenCalledWith('remote-job');
        expect(request.mock.calls[0]?.[2]).toMatchObject({
            input: {
                action: 'pipeline',
                texture_resolution: 2048,
                face_count: 40000,
                guidance_scale: 5.5,
            },
        });
        expect(request).toHaveBeenCalledTimes(3);
    });
    it('reports strictly monotonic progress without regressing on sub-stages or unknown events', async () => {
        const { bytes, events } = fixture();
        const streamEvents = [
            { type: 'progress', stage: 'moderation.worker_init' },
            { type: 'progress', stage: 'moderation.nsfw_inference' },
            ...events.filter((event) => event.type === 'result'),
            { type: 'progress', stage: 'texture_moderation.decode_input' },
            { type: 'progress', stage: 'unknown_future_stage' },
            { type: 'progress', stage: 'generate3d.decode_input' },
            { type: 'progress', stage: 'generate3d.worker_init' },
            { type: 'progress', stage: 'generate3d.preprocess' },
            { type: 'progress', stage: 'generate3d.preprocess' },
            { type: 'progress', stage: 'generate3d.shape_generation' },
            { type: 'progress', stage: 'generate3d.mesh_cleanup' },
            { type: 'progress', stage: 'generate3d.loading_texture_pipeline' },
            { type: 'progress', stage: 'generate3d.texture_generation' },
            { type: 'progress', stage: 'generate3d.texture_completed' },
            { type: 'progress', stage: 'generate3d.glb_export' },
            ...events.filter((event) => event.type !== 'result'),
        ];
        const request = vi
            .fn()
            .mockResolvedValueOnce({ id: 'remote-job' })
            .mockResolvedValueOnce({
                status: 'COMPLETED',
                stream: streamEvents.map((output) => ({ output })),
            })
            .mockResolvedValueOnce({ status: 'COMPLETED', stream: [] });
        const reported: number[] = [];
        const result = await generateModel(
            Buffer.from('image'),
            new AbortController().signal,
            vi.fn(),
            async (percent) => {
                reported.push(percent);
            },
            request,
        );
        expect(result).toEqual(bytes);
        expect(reported).toEqual([8, 10, 15, 16, 18, 20, 35, 55, 60, 65, 80, 85, 90]);
    });
    it('retries transient stream poll errors without resubmitting the paid run request', async () => {
        const { bytes, events } = fixture();
        const request = vi
            .fn()
            .mockResolvedValueOnce({ id: 'remote-job' })
            .mockRejectedValueOnce(new Error('temporary 502'))
            .mockResolvedValueOnce({
                status: 'COMPLETED',
                stream: events.map((output) => ({ output })),
            })
            .mockResolvedValueOnce({ status: 'COMPLETED', stream: [] });
        const result = await generateModel(
            Buffer.from('image'),
            new AbortController().signal,
            vi.fn(),
            vi.fn(),
            request,
        );
        expect(result).toEqual(bytes);
        expect(request).toHaveBeenCalledTimes(4);
    });
    it('never resubmits when the paid request response is lost and omits provider names', async () => {
        const request = vi.fn().mockRejectedValue(new Error('connection lost'));
        await expect(
            generateModel(
                Buffer.from('image'),
                new AbortController().signal,
                vi.fn(),
                vi.fn(),
                request,
            ),
        ).rejects.toSatisfy(
            (err: { code: string; retry: boolean; message: string }) =>
                err.code === 'MODEL_GENERATION_INTERRUPTED' &&
                err.retry === false &&
                !/runpod|tính phí/i.test(err.message),
        );
        expect(request).toHaveBeenCalledTimes(1);

        const timedOut = vi
            .fn()
            .mockResolvedValueOnce({ id: 'remote-job' })
            .mockResolvedValueOnce({ status: 'TIMED_OUT' });
        await expect(
            generateModel(
                Buffer.from('image'),
                new AbortController().signal,
                vi.fn(),
                vi.fn(),
                timedOut,
            ),
        ).rejects.toSatisfy(
            (err: { code: string; message: string }) =>
                err.code === 'MODEL_GENERATION_FAILED' &&
                err.message.includes('vượt quá thời gian xử lý') &&
                !/runpod/i.test(err.message),
        );

        const cancelled = vi
            .fn()
            .mockResolvedValueOnce({ id: 'remote-job' })
            .mockResolvedValueOnce({ status: 'CANCELLED' });
        await expect(
            generateModel(
                Buffer.from('image'),
                new AbortController().signal,
                vi.fn(),
                vi.fn(),
                cancelled,
            ),
        ).rejects.toSatisfy(
            (err: { code: string; message: string }) =>
                err.code === 'MODEL_GENERATION_FAILED' &&
                err.message.includes('đã bị hủy') &&
                !/runpod/i.test(err.message),
        );

        const nsfwInFailedStream = vi
            .fn()
            .mockResolvedValueOnce({ id: 'remote-job' })
            .mockResolvedValueOnce({
                status: 'FAILED',
                stream: [
                    { output: { type: 'progress', stage: 'moderation.nsfw_inference' } },
                    {
                        output: {
                            type: 'error',
                            stage: 'moderation',
                            error: 'Image violates NSFW policy.',
                        },
                    },
                ],
            });
        await expect(
            generateModel(
                Buffer.from('image'),
                new AbortController().signal,
                vi.fn(),
                vi.fn(),
                nsfwInFailedStream,
            ),
        ).rejects.toSatisfy(
            (err: { code: string; message: string }) =>
                err.code === 'MODEL_GENERATION_FAILED' &&
                err.message.includes('kiểm tra nội dung an toàn'),
        );

        const nsfwInFailedOutput = vi
            .fn()
            .mockResolvedValueOnce({ id: 'remote-job' })
            .mockResolvedValueOnce({
                status: 'FAILED',
                output: [{ type: 'error', error: 'Texture image violates NSFW policy.' }],
                stream: [],
            });
        await expect(
            generateModel(
                Buffer.from('image'),
                new AbortController().signal,
                vi.fn(),
                vi.fn(),
                nsfwInFailedOutput,
            ),
        ).rejects.toSatisfy(
            (err: { code: string; message: string }) =>
                err.code === 'MODEL_GENERATION_FAILED' &&
                err.message.includes('kiểm tra nội dung an toàn'),
        );

        const nsfwInStatusFallback = vi
            .fn()
            .mockResolvedValueOnce({ id: 'remote-job' })
            .mockResolvedValueOnce({ status: 'FAILED', stream: [] })
            .mockResolvedValueOnce({
                id: 'remote-job',
                status: 'FAILED',
                error: 'Image violates NSFW policy.',
            });
        await expect(
            generateModel(
                Buffer.from('image'),
                new AbortController().signal,
                vi.fn(),
                vi.fn(),
                nsfwInStatusFallback,
            ),
        ).rejects.toSatisfy(
            (err: { code: string; message: string }) =>
                err.code === 'MODEL_GENERATION_FAILED' &&
                err.message.includes('kiểm tra nội dung an toàn'),
        );
    });
    it('allows only bounded JPEG/PNG input uploads', () => {
        const input = {
            purpose: 'MODEL_INPUT' as const,
            fileName: 'image.png',
            mimeType: 'image/png',
            sizeBytes: 6 * 1024 * 1024,
        };
        expect(checkUploadRequest(input).ok).toBe(true);
        expect(checkUploadRequest({ ...input, sizeBytes: input.sizeBytes + 1 }).ok).toBe(false);
        expect(checkUploadRequest({ ...input, mimeType: 'image/webp' }).ok).toBe(false);
    });
    it('retries transient R2 upload failures and recovers when the object is already stored', async () => {
        const model = Buffer.from('glb-bytes');
        const putRetry = vi
            .fn()
            .mockRejectedValueOnce(new Error('R2 trả HTTP 503.'))
            .mockResolvedValueOnce(undefined);
        const headMissing = vi.fn().mockResolvedValue(null);
        await expect(
            storeGeneratedModel(
                { put: putRetry, head: headMissing },
                'bookaria/u/a',
                model,
                new AbortController().signal,
                0,
            ),
        ).resolves.toBe(model.length);
        expect(putRetry).toHaveBeenCalledTimes(2);

        const putConflict = vi
            .fn()
            .mockRejectedValueOnce(new Error('Tệp R2 đã tồn tại; không ghi đè.'));
        const headFound = vi
            .fn()
            .mockResolvedValue(new Headers({ 'content-length': String(model.length) }));
        await expect(
            storeGeneratedModel(
                { put: putConflict, head: headFound },
                'bookaria/u/a',
                model,
                new AbortController().signal,
                0,
            ),
        ).resolves.toBe(model.length);
        expect(putConflict).toHaveBeenCalledTimes(1);
    });
});
