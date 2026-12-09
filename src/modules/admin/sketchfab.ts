import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { z } from 'zod';
import { env, logger } from '../../config';
import { pool, type Queryable, withTransaction } from '../../db';
import {
    assertValidModelBytes,
    getMediaStorage,
    type MediaStorage,
    UPLOAD_FOLDER,
} from '../../lib/storage';
import type { Auth } from '../../middlewares';
import {
    ASSET_MAX_BYTES,
    CompleteAssetProcessingSchema,
    ERROR_MESSAGES,
    type ImportSketchfabModelBody,
    type SketchfabModel,
    SketchfabModelSchema,
    type SketchfabSearchQuery,
    type SketchfabSearchResult,
    SketchfabSearchResultSchema,
} from '../../schema';
import { AppError } from '../../utils';
import { parseAssetMeta } from '../assets/assets.meta';
import { assetsRepository } from '../assets/assets.repository';
import { destroyModelThumbnailKey } from '../assets/assets.thumbnail';
import { adminRepository } from './admin.repository';

const SKETCHFAB_API_BASE = 'https://api.sketchfab.com/v3';
const SKETCHFAB_SEARCH_TIMEOUT_MS = 15_000;
const SKETCHFAB_DOWNLOAD_TIMEOUT_MS = 90_000;
const SKETCHFAB_THUMBNAIL_MAX_BYTES = 5 * 1024 * 1024;
const SKETCHFAB_THUMBNAIL_SIZE = 500;
const SKETCHFAB_PAGE_SIZE = 12;

const LICENSE_MAP: Record<string, string> = {
    cc0: 'CC0',
    by: 'CC-BY-4.0',
    'cc-by': 'CC-BY-4.0',
    'by-sa': 'CC-BY-SA-4.0',
    'cc-by-sa': 'CC-BY-SA-4.0',
    'by-nc': 'CC-BY-NC-4.0',
    'cc-by-nc': 'CC-BY-NC-4.0',
    'by-nc-sa': 'CC-BY-NC-SA-4.0',
    'cc-by-nc-sa': 'CC-BY-NC-SA-4.0',
    'by-nd': 'CC-BY-ND-4.0',
    'cc-by-nd': 'CC-BY-ND-4.0',
    'by-nc-nd': 'CC-BY-NC-ND-4.0',
    'cc-by-nc-nd': 'CC-BY-NC-ND-4.0',
    st: 'Sketchfab Standard',
    standard: 'Sketchfab Standard',
};

const LICENSE_LABEL_MAP: Record<string, string> = {
    'cc0 public domain': 'CC0',
    'cc attribution': 'CC-BY-4.0',
    'cc attribution-sharealike': 'CC-BY-SA-4.0',
    'cc attribution-noncommercial': 'CC-BY-NC-4.0',
    'cc attribution-noncommercial-sharealike': 'CC-BY-NC-SA-4.0',
    'cc attribution-noderivs': 'CC-BY-ND-4.0',
    'cc attribution-noncommercial-noderivs': 'CC-BY-NC-ND-4.0',
};

const SORT_BY_MAP = {
    relevance: 'relevance',
    likeCount: '-likeCount',
    viewCount: '-viewCount',
    publishedAt: '-publishedAt',
} as const;

const rawThumbnailImageSchema = z.object({
    url: z.string(),
    width: z.number().optional(),
    height: z.number().optional(),
});

const rawSketchfabModelSchema = z.object({
    uid: z.string(),
    name: z.string().default('Mô hình 3D Sketchfab'),
    viewerUrl: z.string().optional(),
    embedUrl: z.string().optional(),
    isDownloadable: z.boolean().optional(),
    faceCount: z.number().nonnegative().optional(),
    vertexCount: z.number().nonnegative().optional(),
    animationCount: z.number().nonnegative().optional(),
    staffpickedAt: z.string().nullable().optional(),
    user: z
        .object({
            displayName: z.string().optional(),
            username: z.string().optional(),
            profileUrl: z.string().nullable().optional(),
        })
        .nullable()
        .optional(),
    license: z
        .object({
            slug: z.string().optional(),
            label: z.string().optional(),
        })
        .nullable()
        .optional(),
    thumbnails: z
        .object({
            images: z.array(rawThumbnailImageSchema).default([]),
        })
        .nullable()
        .optional(),
    tags: z
        .array(
            z.union([
                z.string(),
                z.object({
                    name: z.string().optional(),
                    slug: z.string().optional(),
                }),
            ]),
        )
        .default([]),
    archives: z
        .object({
            glb: z
                .object({
                    size: z.number().nonnegative().optional(),
                })
                .nullable()
                .optional(),
        })
        .nullable()
        .optional(),
});

const rawSearchResponseSchema = z.object({
    results: z.array(rawSketchfabModelSchema).default([]),
    cursors: z
        .object({
            next: z.string().nullable().optional(),
            previous: z.string().nullable().optional(),
        })
        .nullable()
        .optional(),
});

const rawDownloadArchiveSchema = z.object({
    url: z.string().url(),
    size: z.number().int().nonnegative().optional(),
    expires: z.number().optional(),
});

const rawDownloadResponseSchema = z.object({
    glb: rawDownloadArchiveSchema.nullable().optional(),
    gltf: rawDownloadArchiveSchema.nullable().optional(),
});

export interface SketchfabDeps {
    fetchImpl?: typeof fetch;
    token?: string;
    storage?: MediaStorage;
    db?: Queryable;
    runInTransaction?: <T>(fn: (db: Queryable) => Promise<T>) => Promise<T>;
    publishToLibrary?: boolean;
}

export function sketchfabAuthHeader(token = env.SKETCHFAB_API_TOKEN): string | null {
    const trimmed = token.trim();
    if (!trimmed) return null;
    if (/^(?:Token|Bearer)\s+\S+$/i.test(trimmed)) return trimmed;
    return `Token ${trimmed}`;
}

export function mapSketchfabLicense(slug?: string | null, label?: string | null): string {
    const normalizedSlug = (slug ?? '').trim().toLowerCase();
    if (normalizedSlug && LICENSE_MAP[normalizedSlug]) {
        return LICENSE_MAP[normalizedSlug];
    }
    const cleanLabel = (label ?? '').trim();
    const mappedByLabel = LICENSE_LABEL_MAP[cleanLabel.toLowerCase()];
    if (mappedByLabel) return mappedByLabel;
    if (cleanLabel) return cleanLabel.slice(0, 50);
    return 'CC-BY-4.0';
}

function isAllowedRemoteAssetUrl(raw: string): boolean {
    try {
        const url = new URL(raw);
        if (url.protocol !== 'https:' || url.username || url.password) return false;
        const host = url.hostname.toLowerCase();
        return (
            host === 'sketchfab.com' ||
            host.endsWith('.sketchfab.com') ||
            host.endsWith('.sketchfab-static.com') ||
            host.endsWith('.amazonaws.com') ||
            host.endsWith('.cloudfront.net')
        );
    } catch {
        return false;
    }
}

function pickThumbnailUrl(
    images: Array<{ url: string; width?: number | undefined }>,
): string | null {
    const valid = images.filter((img) => isAllowedRemoteAssetUrl(img.url));
    if (!valid.length) return null;
    const sorted = [...valid].sort((a, b) => (a.width ?? 0) - (b.width ?? 0));
    const preferred = sorted.find((img) => (img.width ?? 0) >= 480);
    return (preferred ?? sorted.at(-1))?.url ?? null;
}

function cleanTags(
    raw: Array<string | { name?: string | undefined; slug?: string | undefined }>,
): string[] {
    const seen = new Set<string>();
    const output: string[] = [];
    for (const item of raw) {
        const text = (typeof item === 'string' ? item : (item.name ?? item.slug ?? ''))
            .trim()
            .replace(/\s+/g, ' ');
        if (!text || text.length > 30) continue;
        const key = text.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        output.push(text);
        if (output.length >= 20) break;
    }
    return output;
}

function safeHttpUrl(value: string | null | undefined): string | null {
    if (!value) return null;
    try {
        const url = new URL(value);
        if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
        return url.href;
    } catch {
        return null;
    }
}

function normalizeSketchfabModel(
    raw: z.infer<typeof rawSketchfabModelSchema>,
): SketchfabModel | null {
    const uid = raw.uid.trim().toLowerCase();
    if (!/^[a-f0-9]{32}$/.test(uid)) return null;
    const viewerUrl = safeHttpUrl(raw.viewerUrl) ?? `https://sketchfab.com/3d-models/${uid}`;
    const embedUrl = safeHttpUrl(raw.embedUrl) ?? `https://sketchfab.com/models/${uid}/embed`;
    const authorName =
        (raw.user?.displayName || raw.user?.username || 'Sketchfab Creator').trim().slice(0, 150) ||
        'Sketchfab Creator';
    const license = mapSketchfabLicense(raw.license?.slug, raw.license?.label);
    const licenseLabel = (raw.license?.label || license).trim().slice(0, 100) || license;

    const parsed = SketchfabModelSchema.safeParse({
        uid,
        name: (raw.name.trim() || 'Mô hình 3D Sketchfab').slice(0, 200),
        authorName,
        authorUrl: safeHttpUrl(raw.user?.profileUrl),
        viewerUrl,
        embedUrl,
        thumbnailUrl: pickThumbnailUrl(raw.thumbnails?.images ?? []),
        license,
        licenseLabel,
        faceCount: Math.max(0, Math.round(raw.faceCount ?? 0)),
        vertexCount: Math.max(0, Math.round(raw.vertexCount ?? 0)),
        animationCount: Math.max(0, Math.round(raw.animationCount ?? 0)),
        tags: cleanTags(raw.tags),
        glbBytes:
            typeof raw.archives?.glb?.size === 'number' && Number.isFinite(raw.archives.glb.size)
                ? Math.max(0, Math.round(raw.archives.glb.size))
                : null,
        isStaffPicked: Boolean(raw.staffpickedAt),
    });
    return parsed.success ? parsed.data : null;
}

function combineSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
    const timeout = AbortSignal.timeout(timeoutMs);
    return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function readBoundedBytes(
    response: Response,
    maxBytes: number,
    signal: AbortSignal,
    tooLargeMessage: string,
): Promise<Buffer> {
    const contentLength = Number(response.headers.get('content-length'));
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        await response.body?.cancel();
        throw new AppError('FILE_TOO_LARGE', tooLargeMessage, { maxBytes });
    }
    if (!response.body) {
        throw new AppError('INTERNAL_ERROR', 'Không đọc được dữ liệu tải xuống từ Sketchfab.');
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
        while (true) {
            signal.throwIfAborted();
            const part = await reader.read();
            if (part.done) break;
            total += part.value.byteLength;
            if (total > maxBytes) {
                throw new AppError('FILE_TOO_LARGE', tooLargeMessage, { maxBytes });
            }
            chunks.push(part.value);
        }
    } finally {
        await reader.cancel().catch(() => {});
    }
    signal.throwIfAborted();
    return Buffer.concat(chunks, total);
}

async function fetchSketchfabJson(
    path: string,
    fetchImpl: typeof fetch,
    authHeader: string | null,
    signal: AbortSignal,
): Promise<Response> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (authHeader) headers.Authorization = authHeader;
    try {
        return await fetchImpl(`${SKETCHFAB_API_BASE}${path}`, {
            method: 'GET',
            headers,
            redirect: 'error',
            signal,
        });
    } catch (error) {
        if (signal.aborted) throw error;
        logger.warn({ err: error, path }, 'Sketchfab API request failed');
        throw new AppError(
            'INTERNAL_ERROR',
            'Không thể kết nối tới Sketchfab lúc này. Vui lòng thử lại sau.',
        );
    }
}

export async function searchSketchfabModels(
    query: SketchfabSearchQuery,
    signal?: AbortSignal,
    deps: Pick<SketchfabDeps, 'fetchImpl' | 'token'> = {},
): Promise<SketchfabSearchResult> {
    const fetchImpl = deps.fetchImpl ?? fetch;
    const authHeader = sketchfabAuthHeader(deps.token);
    const params = new URLSearchParams({
        type: 'models',
        downloadable: 'true',
        archives_flavours: 'glb',
        min_face_count: '1',
        count: String(SKETCHFAB_PAGE_SIZE),
    });
    if (query.q) params.set('q', query.q);
    if (query.cursor) params.set('cursor', query.cursor);
    if (query.animated !== undefined) params.set('animated', String(query.animated));
    if (query.maxFaces !== undefined) params.set('max_face_count', String(query.maxFaces));
    if (query.sortBy !== 'relevance' || query.q) {
        params.set('sort_by', SORT_BY_MAP[query.sortBy]);
    } else {
        params.set('sort_by', '-likeCount');
    }

    const requestSignal = combineSignal(signal, SKETCHFAB_SEARCH_TIMEOUT_MS);
    const response = await fetchSketchfabJson(
        `/search?${params.toString()}`,
        fetchImpl,
        authHeader,
        requestSignal,
    );

    if (response.status === 429) {
        await response.body?.cancel();
        throw new AppError(
            'RATE_LIMITED',
            'Sketchfab đang giới hạn tần suất tìm kiếm. Vui lòng thử lại sau ít phút.',
        );
    }
    if (response.status === 401 || response.status === 403) {
        await response.body?.cancel();
        throw new AppError(
            'VALIDATION_ERROR',
            'SKETCHFAB_API_TOKEN không hợp lệ hoặc đã hết hạn. Hãy kiểm tra lại cấu hình máy chủ.',
        );
    }
    if (!response.ok) {
        await response.body?.cancel();
        throw new AppError(
            'INTERNAL_ERROR',
            `Sketchfab trả về lỗi HTTP ${response.status} khi tìm kiếm.`,
        );
    }

    const payload = rawSearchResponseSchema.parse(await response.json());
    const results = payload.results
        .map(normalizeSketchfabModel)
        .filter((item): item is SketchfabModel => item !== null && item.faceCount > 0);

    return SketchfabSearchResultSchema.parse({
        configured: Boolean(authHeader),
        results,
        nextCursor: payload.cursors?.next || null,
        previousCursor: payload.cursors?.previous || null,
    });
}

async function fetchAllowedRemote(
    initialUrl: string,
    fetchImpl: typeof fetch,
    signal: AbortSignal,
): Promise<Response> {
    let current = initialUrl;
    for (let hop = 0; hop < 3; hop++) {
        if (!isAllowedRemoteAssetUrl(current)) {
            throw new AppError('INTERNAL_ERROR', 'Đường dẫn tải từ Sketchfab không hợp lệ.');
        }
        const response = await fetchImpl(current, {
            method: 'GET',
            redirect: 'manual',
            signal,
        });
        if (response.status >= 300 && response.status < 400) {
            const location = response.headers.get('location');
            await response.body?.cancel();
            if (!location) {
                throw new AppError('INTERNAL_ERROR', 'Chuyển hướng tải từ Sketchfab không hợp lệ.');
            }
            current = new URL(location, current).href;
            continue;
        }
        return response;
    }
    throw new AppError('INTERNAL_ERROR', 'Quá nhiều lần chuyển hướng khi tải tệp từ Sketchfab.');
}

async function fetchSketchfabThumbnail(
    url: string | null,
    fetchImpl: typeof fetch,
    signal: AbortSignal,
): Promise<Buffer | null> {
    if (!url || !isAllowedRemoteAssetUrl(url)) return null;
    try {
        const response = await fetchImpl(url, {
            method: 'GET',
            redirect: 'error',
            signal: combineSignal(signal, 15_000),
        });
        if (!response.ok) {
            await response.body?.cancel();
            return null;
        }
        const rawBytes = await readBoundedBytes(
            response,
            SKETCHFAB_THUMBNAIL_MAX_BYTES,
            signal,
            'Ảnh thu nhỏ Sketchfab vượt quá giới hạn.',
        );
        // Cắt ảnh 16:9 của Sketchfab thành khung vuông 1:1 ưu tiên chủ thể (khuôn mặt/chi tiết chính).
        return await sharp(rawBytes, { limitInputPixels: 40_000_000 })
            .rotate()
            .resize({
                width: SKETCHFAB_THUMBNAIL_SIZE,
                height: SKETCHFAB_THUMBNAIL_SIZE,
                fit: 'cover',
                position: 'attention',
            })
            .jpeg({ quality: 88 })
            .toBuffer();
    } catch (error) {
        logger.warn(
            { err: error, url },
            'Could not download Sketchfab thumbnail; worker will render one',
        );
        return null;
    }
}

export async function importSketchfabModel(
    actor: Auth,
    body: ImportSketchfabModelBody,
    signal?: AbortSignal,
    deps: SketchfabDeps = {},
) {
    const authHeader = sketchfabAuthHeader(deps.token);
    if (!authHeader) {
        throw new AppError(
            'VALIDATION_ERROR',
            'Chưa cấu hình SKETCHFAB_API_TOKEN trên máy chủ để nhập mô hình từ Sketchfab.',
        );
    }

    const storage = deps.storage ?? getMediaStorage();
    if (!storage?.put) {
        throw new AppError('INTERNAL_ERROR', 'Kho tải tệp chưa được cấu hình.');
    }

    const db = deps.db ?? pool;
    const runInTransaction = deps.runInTransaction ?? withTransaction;
    const fetchImpl = deps.fetchImpl ?? fetch;
    const publishToLibrary = deps.publishToLibrary ?? true;
    const categoryId = publishToLibrary ? (body.categoryId ?? null) : null;

    if (categoryId && !(await adminRepository.findCategory(db, categoryId))) {
        throw new AppError('NOT_FOUND', 'Không tìm thấy danh mục.');
    }

    const requestSignal = combineSignal(signal, SKETCHFAB_DOWNLOAD_TIMEOUT_MS);

    // 1. Lấy metadata gốc từ Sketchfab để xác thực bản quyền, tác giả và trạng thái cho phép tải.
    const modelRes = await fetchSketchfabJson(
        `/models/${body.uid}`,
        fetchImpl,
        authHeader,
        requestSignal,
    );
    if (modelRes.status === 404) {
        await modelRes.body?.cancel();
        throw new AppError('NOT_FOUND', 'Không tìm thấy mô hình này trên Sketchfab.');
    }
    if (modelRes.status === 401 || modelRes.status === 403) {
        await modelRes.body?.cancel();
        throw new AppError(
            'VALIDATION_ERROR',
            'SKETCHFAB_API_TOKEN không hợp lệ hoặc không có quyền truy cập mô hình này.',
        );
    }
    if (modelRes.status === 429) {
        await modelRes.body?.cancel();
        throw new AppError(
            'RATE_LIMITED',
            'Sketchfab đang giới hạn tần suất truy vấn. Vui lòng thử lại sau ít phút.',
        );
    }
    if (!modelRes.ok) {
        await modelRes.body?.cancel();
        throw new AppError('INTERNAL_ERROR', 'Không lấy được thông tin mô hình từ Sketchfab.');
    }

    const rawModel = rawSketchfabModelSchema.parse(await modelRes.json());
    if (rawModel.isDownloadable === false) {
        throw new AppError(
            'FILE_TYPE_NOT_ALLOWED',
            'Mô hình này trên Sketchfab không cho phép tải xuống.',
        );
    }
    const model = normalizeSketchfabModel(rawModel);
    if (!model) {
        throw new AppError('INTERNAL_ERROR', 'Dữ liệu mô hình trả về từ Sketchfab không hợp lệ.');
    }
    if (typeof rawModel.faceCount === 'number' && rawModel.faceCount <= 0) {
        throw new AppError(
            'FILE_TYPE_NOT_ALLOWED',
            'Mô hình này không có lưới tam giác (point cloud) nên không hỗ trợ hiển thị 3D trên Bookaria.',
        );
    }

    // 2. Lấy đường dẫn tải tạm (hiệu lực 300 giây) cho định dạng GLB.
    const downloadRes = await fetchSketchfabJson(
        `/models/${body.uid}/download`,
        fetchImpl,
        authHeader,
        requestSignal,
    );
    if (downloadRes.status === 404) {
        await downloadRes.body?.cancel();
        throw new AppError('NOT_FOUND', 'Không tìm thấy liên kết tải của mô hình trên Sketchfab.');
    }
    if (downloadRes.status === 401 || downloadRes.status === 403) {
        await downloadRes.body?.cancel();
        throw new AppError(
            'VALIDATION_ERROR',
            'Tài khoản Sketchfab chưa có quyền tải mô hình này hoặc token đã hết hạn.',
        );
    }
    if (downloadRes.status === 429) {
        await downloadRes.body?.cancel();
        throw new AppError(
            'RATE_LIMITED',
            'Sketchfab đang giới hạn lượt tải. Vui lòng thử lại sau ít phút.',
        );
    }
    if (!downloadRes.ok) {
        await downloadRes.body?.cancel();
        throw new AppError('INTERNAL_ERROR', 'Không lấy được liên kết tải từ Sketchfab.');
    }

    const downloadInfo = rawDownloadResponseSchema.parse(await downloadRes.json());
    const glbArchive = downloadInfo.glb;
    if (!glbArchive?.url) {
        throw new AppError(
            'FILE_TYPE_NOT_ALLOWED',
            'Mô hình này chưa có gói GLB sẵn trên Sketchfab để nhập trực tiếp.',
        );
    }
    if (!isAllowedRemoteAssetUrl(glbArchive.url)) {
        throw new AppError('INTERNAL_ERROR', 'Đường dẫn tải mô hình từ Sketchfab không hợp lệ.');
    }
    if (glbArchive.size !== undefined && glbArchive.size > ASSET_MAX_BYTES.MODEL) {
        throw new AppError('FILE_TOO_LARGE', ERROR_MESSAGES.FILE_TOO_LARGE, {
            maxBytes: ASSET_MAX_BYTES.MODEL,
        });
    }

    // 3. Tải trực tiếp tệp GLB từ đường dẫn ký sẵn (không gửi Authorization tới S3).
    let archiveRes: Response;
    try {
        archiveRes = await fetchAllowedRemote(glbArchive.url, fetchImpl, requestSignal);
    } catch (error) {
        if (error instanceof AppError || requestSignal.aborted) throw error;
        logger.warn({ err: error, uid: body.uid }, 'Failed downloading GLB archive from Sketchfab');
        throw new AppError(
            'INTERNAL_ERROR',
            'Không tải được tệp GLB từ Sketchfab. Vui lòng thử lại.',
        );
    }
    if (!archiveRes.ok) {
        await archiveRes.body?.cancel();
        throw new AppError(
            'INTERNAL_ERROR',
            `Tải tệp GLB từ Sketchfab thất bại (HTTP ${archiveRes.status}).`,
        );
    }

    const glbBytes = await readBoundedBytes(
        archiveRes,
        ASSET_MAX_BYTES.MODEL,
        requestSignal,
        ERROR_MESSAGES.FILE_TOO_LARGE,
    );
    assertValidModelBytes(glbBytes, 'glb');

    // 4. Đẩy tệp GLB gốc (và ảnh thu nhỏ nếu tải được) lên R2 rồi tạo job OPTIMIZE_ASSET.
    const assetId = randomUUID();
    const publicId = `${UPLOAD_FOLDER}/${actor.userId}/${assetId}`;
    await storage.put(publicId, glbBytes, 'model/gltf-binary', 'glb', requestSignal);

    let thumbnailUrl: string | null = null;
    let savedThumbnailKey: string | null = null;
    if (storage.saveThumbnail && model.thumbnailUrl) {
        const thumbBytes = await fetchSketchfabThumbnail(
            model.thumbnailUrl,
            fetchImpl,
            requestSignal,
        );
        if (thumbBytes?.byteLength) {
            try {
                thumbnailUrl = await storage.saveThumbnail(assetId, thumbBytes, requestSignal);
                savedThumbnailKey = `bookaria/thumbnails/${assetId}.jpg`;
            } catch (error) {
                logger.warn(
                    { err: error, assetId },
                    'Could not save Sketchfab thumbnail; worker will render one',
                );
            }
        }
    }

    const finalName = (body.name ?? model.name).trim().slice(0, 150) || 'Mô hình 3D Sketchfab';
    const finalAuthor = (body.authorName ?? model.authorName).trim().slice(0, 150);
    const finalLicense = (body.license ?? model.license).trim().slice(0, 50);
    const finalTags = cleanTags(body.tags ?? model.tags);

    try {
        return await runInTransaction(async (tx) => {
            const quota = await assetsRepository.getQuota(tx, actor.userId, {
                lockForUpdate: true,
            });
            if (!quota) throw new AppError('UNAUTHENTICATED');
            if (quota.used + glbBytes.byteLength > quota.quota) {
                throw new AppError('QUOTA_EXCEEDED', ERROR_MESSAGES.QUOTA_EXCEEDED, {
                    used: quota.used,
                    quota: quota.quota,
                });
            }
            if (categoryId && !(await adminRepository.findCategory(tx, categoryId))) {
                throw new AppError('NOT_FOUND', 'Không tìm thấy danh mục.');
            }

            const asset = await assetsRepository.insertAsset(tx, {
                id: assetId,
                ownerId: actor.userId,
                type: 'MODEL',
                name: finalName,
                publicId,
                resourceType: 'image',
                thumbnailUrl,
                format: 'glb',
                sizeBytes: glbBytes.byteLength,
                status: 'PROCESSING',
                meta: parseAssetMeta('MODEL', {
                    purpose: 'ASSET',
                    sketchfabUid: model.uid,
                }),
                tags: finalTags,
                library: {
                    categoryId,
                    license: finalLicense,
                    authorName: finalAuthor,
                    sourceUrl: model.viewerUrl,
                },
            });

            const jobId = await assetsRepository.insertOptimizationJob(
                tx,
                asset.id,
                actor.userId,
                publishToLibrary,
            );

            return CompleteAssetProcessingSchema.parse({
                asset: {
                    id: asset.id,
                    type: asset.type,
                    status: asset.status,
                    sizeBytes: Number(asset.size_bytes),
                },
                jobId,
                ...(publishToLibrary ? { libraryRequested: true as const } : {}),
            });
        });
    } catch (error) {
        await storage.destroy('image', publicId).catch((destroyErr) => {
            logger.warn({ err: destroyErr, publicId }, 'Could not clean up Sketchfab GLB object');
        });
        if (savedThumbnailKey) {
            await destroyModelThumbnailKey(storage, savedThumbnailKey);
        }
        throw error;
    }
}
