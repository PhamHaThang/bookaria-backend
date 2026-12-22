import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { env } from '../../config';
import { JobError } from '../jobs/jobs.types';

const MAX_GLB = 50 * 1024 * 1024;
const id = z
    .string()
    .regex(/^[A-Za-z0-9_-]+$/)
    .max(200);
const metaSchema = z.object({
    size: z.int().positive().max(MAX_GLB),
    chunks: z.int().positive().max(100),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
});

const invalid = () =>
    new JobError('INVALID_MODEL', 'Dịch vụ trả về mô hình 3D không đầy đủ hoặc không hợp lệ.');

const WORKER_ERROR_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
    [
        /nsfw|not.safe|unsafe|inappropriate/i,
        'Ảnh không qua bước kiểm tra nội dung an toàn. Hãy chọn ảnh khác.',
    ],
    [
        /fully transparent|alpha channel/i,
        'Ảnh đầu vào bị trong suốt hoàn toàn nên không tách được chủ thể. Hãy chọn ảnh có vật thể rõ nét.',
    ],
    [
        /empty mesh|no surface found|shape generation/i,
        'Không dựng được khối 3D từ ảnh này. Hãy chọn ảnh có một chủ thể rõ nét, tách bạch khỏi nền.',
    ],
    [
        /texture/i,
        'Không tạo được màu sắc và chất liệu 3D từ ảnh này. Hãy thử ảnh rõ sáng và ít bóng gắt hơn.',
    ],
    [
        /invalid image|corrupted|decode|unsupported image|exceeds/i,
        'Ảnh đầu vào không đọc được hoặc vượt giới hạn xử lý. Hãy dùng ảnh JPG hoặc PNG hợp lệ.',
    ],
];

/** Map raw 3D worker failures to safe, actionable Vietnamese messages without exposing internals. */
export function classifyModelWorkerError(raw: unknown): string {
    let text = '';
    if (typeof raw === 'string') text = raw;
    else if (raw && typeof raw === 'object') {
        try {
            text = JSON.stringify(raw);
        } catch {
            text = String(raw);
        }
    } else text = String(raw ?? '');

    for (const [pattern, message] of WORKER_ERROR_PATTERNS) {
        if (pattern.test(text)) return message;
    }
    return 'Dịch vụ không tạo được mô hình từ ảnh này. Hãy kiểm tra ảnh đầu vào và thử lại sau.';
}

function readOutputError(output: unknown): unknown {
    if (!output) return undefined;
    if (Array.isArray(output)) {
        for (const item of output) {
            const found = readOutputError(item);
            if (found !== undefined) return found;
        }
        return undefined;
    }
    if (typeof output === 'object') {
        const record = output as Record<string, unknown>;
        if (record.error) return record.error;
        if (record.type === 'error') return record;
    }
    return undefined;
}

/** The worker streams binary chunks; verify the complete file before it enters the library. */
export class ModelStream {
    private meta: z.infer<typeof metaSchema> | undefined;
    private chunks = new Map<number, Buffer>();
    private size = 0;
    private done = false;
    private moderated = false;

    add(input: unknown) {
        const event = z.record(z.string(), z.unknown()).parse(input);
        if (event.type === 'error' || event.error) {
            throw new JobError('MODEL_GENERATION_FAILED', classifyModelWorkerError(event.error));
        }
        if (event.type === 'result' && event.action === 'pipeline') {
            const verdict = z.object({ ok: z.literal(true), is_nsfw: z.literal(false) });
            z.object({
                moderation: verdict,
                texture_moderation: z.union([verdict, verdict.array().min(1)]),
            }).parse(event.data);
            this.moderated = true;
        } else if (event.type === 'file_meta') {
            const meta = metaSchema.parse(event);
            if (this.meta && JSON.stringify(meta) !== JSON.stringify(this.meta)) throw invalid();
            this.meta = meta;
        } else if (event.type === 'file_chunk') {
            const index = z.int().nonnegative().parse(event.index);
            const data = z.string().min(4).max(1_000_000).parse(event.data);
            if (
                !this.meta ||
                index >= this.meta.chunks ||
                !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data)
            )
                throw invalid();
            const bytes = Buffer.from(data, 'base64');
            const previous = this.chunks.get(index);
            if (previous) {
                if (!previous.equals(bytes)) throw invalid();
                return;
            }
            this.size += bytes.length;
            if (this.size > this.meta.size) throw invalid();
            this.chunks.set(index, bytes);
        } else if (event.type === 'done') this.done = true;
    }

    finish() {
        if (!this.done || !this.moderated || !this.meta || this.chunks.size !== this.meta.chunks)
            throw invalid();
        const bytes = Buffer.concat(
            Array.from(
                { length: this.meta.chunks },
                (_, index) => this.chunks.get(index) as Buffer,
            ),
        );
        if (
            bytes.length !== this.meta.size ||
            createHash('sha256').update(bytes).digest('hex') !== this.meta.sha256
        )
            throw invalid();
        if (
            bytes.length < 20 ||
            bytes.toString('ascii', 0, 4) !== 'glTF' ||
            bytes.readUInt32LE(4) !== 2 ||
            bytes.readUInt32LE(8) !== bytes.length ||
            bytes.readUInt32LE(16) !== 0x4e4f534a
        )
            throw invalid();
        const end = 20 + bytes.readUInt32LE(12);
        if (end > bytes.length) throw invalid();
        const model = z
            .object({
                meshes: z.array(z.unknown()).min(1),
                textures: z.array(z.unknown()).min(1),
                images: z.array(z.object({ uri: z.string().optional() })).min(1),
                buffers: z.array(z.object({ uri: z.string().optional() })).default([]),
            })
            .parse(JSON.parse(bytes.toString('utf8', 20, end)));
        if ([...model.images, ...model.buffers].some(({ uri }) => uri && !uri.startsWith('data:')))
            throw invalid();
        return bytes;
    }
}

export function requireModelService() {
    if (!env.RUNPOD_MODEL_API_KEY || !env.RUNPOD_MODEL_ENDPOINT_ID) {
        throw new JobError('MODEL_UNAVAILABLE', 'Chưa cấu hình dịch vụ tạo mô hình 3D.');
    }
}

export async function runpodRequest(
    path: string,
    signal: AbortSignal,
    body?: object,
    network = fetch,
): Promise<Record<string, unknown>> {
    requireModelService();
    const response = await network(
        `https://api.runpod.ai/v2/${env.RUNPOD_MODEL_ENDPOINT_ID}/${path}`,
        {
            method: body ? 'POST' : 'GET',
            redirect: 'error',
            headers: {
                Authorization: `Bearer ${env.RUNPOD_MODEL_API_KEY}`,
                ...(body && { 'Content-Type': 'application/json' }),
            },
            ...(body && { body: JSON.stringify(body) }),
            signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
        },
    );
    if (!response.ok) {
        await response.body?.cancel();
        throw new JobError(
            'MODEL_PROVIDER_ERROR',
            response.status === 429 || response.status >= 500
                ? `Dịch vụ tạo mô hình 3D đang bận hoặc tạm thời không phản hồi (HTTP ${response.status}). Vui lòng thử lại sau ít phút.`
                : `Không kết nối được dịch vụ tạo mô hình 3D (HTTP ${response.status}).`,
        );
    }
    const reader = response.body?.getReader();
    if (!reader) throw invalid();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.length;
            if (size > 75 * 1024 * 1024) throw invalid();
            chunks.push(value);
        }
    } finally {
        await reader.cancel();
    }
    return z
        .record(z.string(), z.unknown())
        .parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
}

export async function cancelModel(remoteId: string) {
    await runpodRequest(`cancel/${id.parse(remoteId)}`, AbortSignal.timeout(10_000), {}).catch(
        () => {},
    );
}

const MODEL_GENERATION_STAGES: Record<string, number> = {
    'moderation.decode_input': 6,
    'moderation.worker_init': 8,
    'moderation.nsfw_inference': 10,
    moderation: 15,
    'texture_moderation.decode_input': 15,
    'texture_moderation.worker_init': 15,
    'texture_moderation.nsfw_inference': 15,
    texture_moderation: 15,
    'generate3d.decode_input': 16,
    'generate3d.worker_init': 18,
    'generate3d.preprocess': 20,
    'generate3d.shape_generation': 35,
    'generate3d.mesh_cleanup': 55,
    'generate3d.loading_texture_pipeline': 60,
    'generate3d.texture_generation': 65,
    'generate3d.texture_completed': 80,
    'generate3d.glb_export': 85,
};

export async function generateModel(
    image: Buffer,
    signal: AbortSignal,
    accepted: (remoteId: string) => Promise<void>,
    progress: (percent: number) => Promise<void>,
    request = runpodRequest,
) {
    let remoteId: string | undefined;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(31 * 60_000)]);
    try {
        // Never retry this POST: a lost response may already represent a paid GPU job.
        const submitted = await request('run', deadline, {
            input: {
                action: 'pipeline',
                image_base64: image.toString('base64'),
                texture_resolution: 2048,
                face_count: 40000,
                guidance_scale: 5.5,
            },
            policy: { executionTimeout: 1200000, ttl: 1800000 },
        });
        remoteId = id.parse(submitted.id);
        await accepted(remoteId);
        const stream = new ModelStream();
        let lastProgress = 5;
        const reportProgress = async (next: number | undefined) => {
            if (next === undefined || next <= lastProgress) return;
            lastProgress = next;
            await progress(next);
        };
        let consecutivePollFailures = 0;
        for (;;) {
            let state: Record<string, unknown>;
            try {
                state = await request(`stream/${remoteId}`, deadline);
                consecutivePollFailures = 0;
            } catch (pollError) {
                if (deadline.aborted || ++consecutivePollFailures >= 3) throw pollError;
                await delay(2000, undefined, { signal: deadline });
                continue;
            }
            const parsedStream = z
                .array(z.object({ output: z.unknown() }))
                .max(500)
                .safeParse(state.stream ?? []);
            if (parsedStream.success) {
                for (const entry of parsedStream.data) {
                    stream.add(entry.output);
                    const event = z.record(z.string(), z.unknown()).parse(entry.output);
                    if (event.type === 'progress')
                        await reportProgress(MODEL_GENERATION_STAGES[String(event.stage)]);
                    if (event.type === 'result' && event.action === 'pipeline')
                        await reportProgress(15);
                    if (event.type === 'file_meta') await reportProgress(90);
                }
            }
            if (
                state.error ||
                ['FAILED', 'CANCELLED', 'TIMED_OUT'].includes(String(state.status))
            ) {
                const status = String(state.status);
                let workerError = state.error || readOutputError(state.output);
                if (!workerError && status !== 'TIMED_OUT' && status !== 'CANCELLED') {
                    // RunPod /stream/{id} trả { status: "FAILED", stream: [] } và không kèm error/output.
                    const statusState = await request(`status/${remoteId}`, deadline).catch(
                        () => undefined,
                    );
                    workerError = statusState?.error || readOutputError(statusState?.output);
                }
                const message =
                    status === 'TIMED_OUT'
                        ? 'Quá trình tạo mô hình 3D đã vượt quá thời gian xử lý. Hãy thử lại với ảnh đơn giản, ít chi tiết phức tạp hơn.'
                        : status === 'CANCELLED'
                          ? 'Tác vụ tạo mô hình 3D đã bị hủy trước khi hoàn tất.'
                          : workerError
                            ? classifyModelWorkerError(workerError)
                            : 'Dịch vụ tạo 3D không thể xử lý ảnh này. Hãy kiểm tra ảnh đầu vào và thử lại sau.';
                throw new JobError('MODEL_GENERATION_FAILED', message);
            }
            if (!parsedStream.success) throw invalid();
            if (state.status === 'COMPLETED' && parsedStream.data.length === 0) {
                return stream.finish();
            }
            await delay(2000, undefined, { signal: deadline });
        }
    } catch (error) {
        if (remoteId) await cancelModel(remoteId);
        if (error instanceof JobError) throw error;
        throw new JobError(
            'MODEL_GENERATION_INTERRUPTED',
            remoteId
                ? 'Quá trình tạo mô hình 3D bị gián đoạn trước khi hoàn tất. Vui lòng thử tạo lại sau ít phút.'
                : 'Không gửi được yêu cầu tới dịch vụ tạo mô hình 3D. Vui lòng thử lại sau ít phút.',
        );
    }
}
