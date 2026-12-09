import sharp from 'sharp';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Queryable } from '../../../db';
import type { MediaStorage } from '../../../lib/storage';
import { ASSET_MAX_BYTES } from '../../../schema';
import { AppError } from '../../../utils';
import {
    importSketchfabModel,
    mapSketchfabLicense,
    searchSketchfabModels,
    sketchfabAuthHeader,
} from '../sketchfab';

const MODEL_UID = '799f8c4511f84fab8c3f12887f7e6b36';
const ADMIN_ID = '11111111-1111-4111-8111-111111111111';
const CATEGORY_ID = '22222222-2222-4222-8222-222222222222';
const JOB_ID = '33333333-3333-4333-8333-333333333333';

function makeValidGlbBuffer(): Buffer {
    const json = Buffer.from(JSON.stringify({ asset: { version: '2.0' } }), 'utf8');
    const pad = (4 - (json.byteLength % 4)) % 4;
    const paddedJson = Buffer.concat([json, Buffer.alloc(pad, 0x20)]);
    const totalLength = 12 + 8 + paddedJson.byteLength;
    const header = Buffer.alloc(20);
    header.writeUInt32LE(0x46546c67, 0); // glTF
    header.writeUInt32LE(2, 4); // version 2
    header.writeUInt32LE(totalLength, 8);
    header.writeUInt32LE(paddedJson.byteLength, 12);
    header.writeUInt32LE(0x4e4f534a, 16); // JSON
    return Buffer.concat([header, paddedJson]);
}

function createFakeStorage() {
    const puts: Array<{ key: string; bytes: Uint8Array; contentType: string; format: string }> = [];
    const destroyed: Array<{ type: string; id: string }> = [];
    const thumbnails: Array<{ assetId: string; bytes: Uint8Array }> = [];
    const storage: MediaStorage = {
        signUpload: vi.fn(),
        inspect: vi.fn(),
        destroy: vi.fn(async (type, id) => {
            destroyed.push({ type, id });
        }),
        deliveryUrl: vi.fn(({ publicId }) => `https://media.bookaria.test/${publicId}`),
        prepareImage: vi.fn(),
        put: vi.fn(async (key, bytes, contentType, format) => {
            puts.push({ key, bytes, contentType, format });
        }),
        saveThumbnail: vi.fn(async (assetId, bytes) => {
            thumbnails.push({ assetId, bytes });
            return `https://media.bookaria.test/bookaria/thumbnails/${assetId}.jpg`;
        }),
    };
    return { storage, puts, destroyed, thumbnails };
}

describe('sketchfab helpers', () => {
    it('chuẩn hoá header xác thực Token / Bearer', () => {
        expect(sketchfabAuthHeader('')).toBeNull();
        expect(sketchfabAuthHeader('  abc123  ')).toBe('Token abc123');
        expect(sketchfabAuthHeader('Token xyz')).toBe('Token xyz');
        expect(sketchfabAuthHeader('Bearer oauth-token')).toBe('Bearer oauth-token');
    });

    it('ánh xạ giấy phép Sketchfab sang chuẩn Bookaria', () => {
        expect(mapSketchfabLicense('cc0', 'CC0 Public Domain')).toBe('CC0');
        expect(mapSketchfabLicense('by', 'CC Attribution')).toBe('CC-BY-4.0');
        expect(mapSketchfabLicense('cc-by', 'CC Attribution')).toBe('CC-BY-4.0');
        expect(mapSketchfabLicense(undefined, 'CC Attribution-NonCommercial')).toBe('CC-BY-NC-4.0');
        expect(mapSketchfabLicense('by-nc-sa', 'CC Attribution-NonCommercial-ShareAlike')).toBe(
            'CC-BY-NC-SA-4.0',
        );
        expect(mapSketchfabLicense('unknown', 'Custom Free License')).toBe('Custom Free License');
    });
});

describe('searchSketchfabModels', () => {
    it('gọi Sketchfab API với đúng bộ lọc và chuẩn hoá kết quả', async () => {
        let requestedUrl = '';
        let requestedAuth: string | null = null;
        const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
            requestedUrl = String(input);
            requestedAuth = new Headers(init?.headers).get('Authorization');
            return new Response(
                JSON.stringify({
                    cursors: { next: 'next-cur', previous: null },
                    results: [
                        {
                            uid: MODEL_UID,
                            name: 'Low Poly T-Rex',
                            viewerUrl: `https://sketchfab.com/3d-models/low-poly-t-rex-${MODEL_UID}`,
                            embedUrl: `https://sketchfab.com/models/${MODEL_UID}/embed`,
                            isDownloadable: true,
                            faceCount: 12450,
                            vertexCount: 6800,
                            animationCount: 2,
                            staffpickedAt: '2026-01-01T00:00:00Z',
                            user: {
                                displayName: 'Dino Studio',
                                profileUrl: 'https://sketchfab.com/dinostudio',
                            },
                            license: { slug: 'by', label: 'CC Attribution' },
                            thumbnails: {
                                images: [
                                    {
                                        url: 'https://media.sketchfab.com/thumb-200.jpg',
                                        width: 200,
                                    },
                                    {
                                        url: 'https://media.sketchfab.com/thumb-720.jpg',
                                        width: 720,
                                    },
                                ],
                            },
                            tags: [{ name: 'dinosaur' }, { name: 'Dinosaur' }, { name: 'ar' }],
                            archives: { glb: { size: 3_145_728 } },
                        },
                        {
                            uid: 'abcdef0123456789abcdef0123456789',
                            name: 'Point Cloud Galaxy',
                            viewerUrl:
                                'https://sketchfab.com/3d-models/galaxy-abcdef0123456789abcdef0123456789',
                            isDownloadable: true,
                            faceCount: 0,
                            vertexCount: 500000,
                            animationCount: 0,
                            user: { displayName: 'Space Lab' },
                            license: { slug: 'by', label: 'CC Attribution' },
                            archives: { glb: { size: 13_000_000 } },
                        },
                    ],
                }),
                { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
        });

        const result = await searchSketchfabModels(
            { q: 'dinosaur', sortBy: 'likeCount', animated: true, maxFaces: 50_000 },
            undefined,
            { fetchImpl, token: 'secret-token' },
        );

        const parsedUrl = new URL(requestedUrl);
        expect(parsedUrl.origin + parsedUrl.pathname).toBe('https://api.sketchfab.com/v3/search');
        expect(parsedUrl.searchParams.get('type')).toBe('models');
        expect(parsedUrl.searchParams.get('downloadable')).toBe('true');
        expect(parsedUrl.searchParams.get('archives_flavours')).toBe('glb');
        expect(parsedUrl.searchParams.get('min_face_count')).toBe('1');
        expect(parsedUrl.searchParams.get('q')).toBe('dinosaur');
        expect(parsedUrl.searchParams.get('sort_by')).toBe('-likeCount');
        expect(parsedUrl.searchParams.get('animated')).toBe('true');
        expect(parsedUrl.searchParams.get('max_face_count')).toBe('50000');
        expect(requestedAuth).toBe('Token secret-token');

        expect(result.configured).toBe(true);
        expect(result.nextCursor).toBe('next-cur');
        expect(result.previousCursor).toBeNull();
        expect(result.results).toHaveLength(1);
        expect(result.results[0]).toMatchObject({
            uid: MODEL_UID,
            name: 'Low Poly T-Rex',
            authorName: 'Dino Studio',
            license: 'CC-BY-4.0',
            thumbnailUrl: 'https://media.sketchfab.com/thumb-720.jpg',
            faceCount: 12450,
            animationCount: 2,
            glbBytes: 3_145_728,
            tags: ['dinosaur', 'ar'],
            isStaffPicked: true,
        });
    });

    it('trả configured=false khi chưa cấu hình SKETCHFAB_API_TOKEN nhưng vẫn tìm được', async () => {
        const fetchImpl: typeof fetch = vi.fn(
            async () =>
                new Response(JSON.stringify({ results: [], cursors: {} }), {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' },
                }),
        );
        const result = await searchSketchfabModels({ sortBy: 'relevance' }, undefined, {
            fetchImpl,
            token: '',
        });
        expect(result.configured).toBe(false);
        expect(result.results).toEqual([]);
    });

    it('chuyển HTTP 429 thành lỗi RATE_LIMITED', async () => {
        const fetchImpl: typeof fetch = vi.fn(async () => new Response('', { status: 429 }));
        await expect(
            searchSketchfabModels({ sortBy: 'relevance' }, undefined, { fetchImpl, token: '' }),
        ).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    });
});

describe('importSketchfabModel', () => {
    const actor = {
        userId: ADMIN_ID,
        role: 'ADMIN' as const,
        sessionId: '44444444-4444-4444-8444-444444444444',
        emailVerified: true,
    };
    let glbBytes: Buffer;

    beforeEach(() => {
        glbBytes = makeValidGlbBuffer();
    });

    it('từ chối khi chưa cấu hình SKETCHFAB_API_TOKEN', async () => {
        const { storage } = createFakeStorage();
        await expect(
            importSketchfabModel(actor, { uid: MODEL_UID }, undefined, { token: '', storage }),
        ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    });

    it('từ chối khi gói GLB vượt quá giới hạn dung lượng', async () => {
        const { storage } = createFakeStorage();
        const fetchImpl: typeof fetch = vi.fn(async (input) => {
            const url = String(input);
            if (url.endsWith(`/models/${MODEL_UID}`)) {
                return new Response(
                    JSON.stringify({
                        uid: MODEL_UID,
                        name: 'Huge Model',
                        isDownloadable: true,
                        user: { displayName: 'Creator' },
                        license: { slug: 'by', label: 'CC Attribution' },
                    }),
                    { status: 200 },
                );
            }
            if (url.endsWith(`/models/${MODEL_UID}/download`)) {
                return new Response(
                    JSON.stringify({
                        glb: {
                            url: 'https://sketchfab-prod-media.s3.amazonaws.com/archives/huge.glb',
                            size: ASSET_MAX_BYTES.MODEL + 1,
                        },
                    }),
                    { status: 200 },
                );
            }
            throw new Error(`Unexpected URL ${url}`);
        });

        await expect(
            importSketchfabModel(actor, { uid: MODEL_UID }, undefined, {
                token: 'token-123',
                storage,
                fetchImpl,
            }),
        ).rejects.toMatchObject({ code: 'FILE_TOO_LARGE' });
    });

    it('từ chối khi dữ liệu tải về không phải GLB hợp lệ', async () => {
        const { storage } = createFakeStorage();
        const fetchImpl: typeof fetch = vi.fn(async (input) => {
            const url = String(input);
            if (url.endsWith(`/models/${MODEL_UID}`)) {
                return new Response(
                    JSON.stringify({
                        uid: MODEL_UID,
                        name: 'Bad Model',
                        isDownloadable: true,
                        user: { displayName: 'Creator' },
                        license: { slug: 'cc0', label: 'CC0' },
                    }),
                    { status: 200 },
                );
            }
            if (url.endsWith(`/models/${MODEL_UID}/download`)) {
                return new Response(
                    JSON.stringify({
                        glb: {
                            url: 'https://sketchfab-prod-media.s3.amazonaws.com/archives/bad.glb',
                            size: 16,
                        },
                    }),
                    { status: 200 },
                );
            }
            return new Response(Buffer.from('not-a-valid-glb'), { status: 200 });
        });

        await expect(
            importSketchfabModel(actor, { uid: MODEL_UID }, undefined, {
                token: 'token-123',
                storage,
                fetchImpl,
            }),
        ).rejects.toMatchObject({ code: 'FILE_TYPE_NOT_ALLOWED' });
    });

    it('tải GLB + thumbnail lên R2, tạo asset PROCESSING và đưa job OPTIMIZE_ASSET vào hàng đợi', async () => {
        const { storage, puts, thumbnails } = createFakeStorage();
        let insertedJobPayload: string | undefined;
        let insertedAssetParams: unknown[] | undefined;

        const fakeTx = {
            query: vi.fn(async (sql: string, values?: unknown[]) => {
                if (sql.includes('FROM users WHERE id = $1')) {
                    return {
                        rows: [{ used: '0', quota: String(100 * 1024 * 1024) }],
                        rowCount: 1,
                    } as never;
                }
                if (sql.includes('FROM asset_categories WHERE id = $1')) {
                    return { rows: [{ id: CATEGORY_ID }], rowCount: 1 } as never;
                }
                if (sql.includes('INSERT INTO assets')) {
                    insertedAssetParams = values;
                    return {
                        rows: [
                            {
                                id: values?.[0],
                                owner_id: ADMIN_ID,
                                type: 'MODEL',
                                name: values?.[3],
                                size_bytes: String(glbBytes.byteLength),
                                status: 'PROCESSING',
                            },
                        ],
                        rowCount: 1,
                    } as never;
                }
                if (sql.includes('INSERT INTO jobs')) {
                    insertedJobPayload = String(values?.[2]);
                    return { rows: [{ id: JOB_ID }], rowCount: 1 } as never;
                }
                throw new Error(`Unexpected SQL: ${sql}`);
            }),
        };

        const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
            const url = String(input);
            if (url.endsWith(`/models/${MODEL_UID}`)) {
                return new Response(
                    JSON.stringify({
                        uid: MODEL_UID,
                        name: 'Solar System',
                        viewerUrl: `https://sketchfab.com/3d-models/solar-system-${MODEL_UID}`,
                        isDownloadable: true,
                        user: { displayName: 'Astro Lab' },
                        license: { slug: 'by', label: 'CC Attribution' },
                        thumbnails: {
                            images: [{ url: 'https://media.sketchfab.com/solar.jpg', width: 720 }],
                        },
                        tags: [{ name: 'space' }, { name: 'planet' }],
                    }),
                    { status: 200 },
                );
            }
            if (url.endsWith(`/models/${MODEL_UID}/download`)) {
                return new Response(
                    JSON.stringify({
                        glb: {
                            url: 'https://sketchfab-prod-media.s3.amazonaws.com/archives/solar.glb',
                            size: glbBytes.byteLength,
                        },
                    }),
                    { status: 200 },
                );
            }
            if (url === 'https://sketchfab-prod-media.s3.amazonaws.com/archives/solar.glb') {
                // Không gửi Authorization header tới S3 pre-signed URL.
                expect(new Headers(init?.headers).get('Authorization')).toBeNull();
                return new Response(new Uint8Array(glbBytes), { status: 200 });
            }
            if (url === 'https://media.sketchfab.com/solar.jpg') {
                const wideThumb = await sharp({
                    create: {
                        width: 640,
                        height: 360,
                        channels: 3,
                        background: { r: 30, g: 40, b: 60 },
                    },
                })
                    .jpeg()
                    .toBuffer();
                return new Response(new Uint8Array(wideThumb), { status: 200 });
            }
            throw new Error(`Unexpected URL ${url}`);
        });

        const result = await importSketchfabModel(
            actor,
            {
                uid: MODEL_UID,
                name: 'Hệ Mặt Trời 3D',
                categoryId: CATEGORY_ID,
                tags: ['thiên văn', 'hệ mặt trời'],
            },
            undefined,
            {
                token: 'token-123',
                storage,
                fetchImpl,
                db: fakeTx as unknown as Queryable,
                runInTransaction: (fn) => fn(fakeTx as unknown as Queryable),
            },
        );

        expect(result).toMatchObject({
            jobId: JOB_ID,
            libraryRequested: true,
            asset: {
                type: 'MODEL',
                status: 'PROCESSING',
                sizeBytes: glbBytes.byteLength,
            },
        });
        expect(puts).toHaveLength(1);
        expect(puts[0]).toMatchObject({
            contentType: 'model/gltf-binary',
            format: 'glb',
        });
        expect(thumbnails).toHaveLength(1);
        const savedThumb = thumbnails[0];
        expect(savedThumb).toBeDefined();
        const savedMeta = await sharp(Buffer.from(savedThumb?.bytes ?? [])).metadata();
        expect(savedMeta.width).toBe(500);
        expect(savedMeta.height).toBe(500);
        expect(insertedJobPayload).toBe(JSON.stringify({ publishToLibrary: true }));
        expect(insertedAssetParams?.[3]).toBe('Hệ Mặt Trời 3D');
        expect(insertedAssetParams?.[12]).toBe(CATEGORY_ID);
        expect(insertedAssetParams?.[13]).toBe('CC-BY-4.0');
        expect(insertedAssetParams?.[14]).toBe('Astro Lab');
        expect(insertedAssetParams?.[15]).toBe(
            `https://sketchfab.com/3d-models/solar-system-${MODEL_UID}`,
        );
    });

    it('dọn dẹp tệp R2 nếu transaction DB thất bại', async () => {
        const { storage, destroyed } = createFakeStorage();
        const fakeTx = {
            query: vi.fn(async () => {
                throw new AppError('QUOTA_EXCEEDED', 'Hết dung lượng.');
            }),
        };
        const fetchImpl: typeof fetch = vi.fn(async (input) => {
            const url = String(input);
            if (url.endsWith(`/models/${MODEL_UID}`)) {
                return new Response(
                    JSON.stringify({
                        uid: MODEL_UID,
                        name: 'Tree',
                        isDownloadable: true,
                        user: { displayName: 'Nature' },
                        license: { slug: 'cc0', label: 'CC0' },
                    }),
                    { status: 200 },
                );
            }
            if (url.endsWith(`/models/${MODEL_UID}/download`)) {
                return new Response(
                    JSON.stringify({
                        glb: {
                            url: 'https://sketchfab-prod-media.s3.amazonaws.com/archives/tree.glb',
                            size: glbBytes.byteLength,
                        },
                    }),
                    { status: 200 },
                );
            }
            return new Response(new Uint8Array(glbBytes), { status: 200 });
        });

        await expect(
            importSketchfabModel(actor, { uid: MODEL_UID }, undefined, {
                token: 'token-123',
                storage,
                fetchImpl,
                db: fakeTx as unknown as Queryable,
                runInTransaction: (fn) => fn(fakeTx as unknown as Queryable),
            }),
        ).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED' });

        expect(destroyed).toHaveLength(1);
        expect(destroyed[0]?.type).toBe('image');
    });

    it('nhập vào kho cá nhân (publishToLibrary=false) giữ nguyên thông tin ghi nguồn và bỏ danh mục thư viện', async () => {
        const { storage } = createFakeStorage();
        let insertedJobPayload: string | undefined;
        let insertedAssetParams: unknown[] | undefined;

        const fakeTx = {
            query: vi.fn(async (sql: string, values?: unknown[]) => {
                if (sql.includes('FROM users WHERE id = $1')) {
                    return {
                        rows: [{ used: '0', quota: String(100 * 1024 * 1024) }],
                        rowCount: 1,
                    } as never;
                }
                if (sql.includes('INSERT INTO assets')) {
                    insertedAssetParams = values;
                    return {
                        rows: [
                            {
                                id: values?.[0],
                                owner_id: ADMIN_ID,
                                type: 'MODEL',
                                name: values?.[3],
                                size_bytes: String(glbBytes.byteLength),
                                status: 'PROCESSING',
                            },
                        ],
                        rowCount: 1,
                    } as never;
                }
                if (sql.includes('INSERT INTO jobs')) {
                    insertedJobPayload = String(values?.[2]);
                    return { rows: [{ id: JOB_ID }], rowCount: 1 } as never;
                }
                throw new Error(`Unexpected SQL: ${sql}`);
            }),
        };

        const fetchImpl: typeof fetch = vi.fn(async (input) => {
            const url = String(input);
            if (url.endsWith(`/models/${MODEL_UID}`)) {
                return new Response(
                    JSON.stringify({
                        uid: MODEL_UID,
                        name: 'Shiba',
                        viewerUrl: `https://sketchfab.com/3d-models/shiba-${MODEL_UID}`,
                        isDownloadable: true,
                        user: { displayName: 'zixisun02' },
                        license: { slug: 'cc-by', label: 'CC Attribution' },
                    }),
                    { status: 200 },
                );
            }
            if (url.endsWith(`/models/${MODEL_UID}/download`)) {
                return new Response(
                    JSON.stringify({
                        glb: {
                            url: 'https://sketchfab-prod-media.s3.amazonaws.com/archives/shiba.glb',
                            size: glbBytes.byteLength,
                        },
                    }),
                    { status: 200 },
                );
            }
            return new Response(new Uint8Array(glbBytes), { status: 200 });
        });

        const result = await importSketchfabModel(
            { ...actor, role: 'AUTHOR' },
            { uid: MODEL_UID, categoryId: CATEGORY_ID },
            undefined,
            {
                token: 'token-123',
                storage,
                fetchImpl,
                db: fakeTx as unknown as Queryable,
                runInTransaction: (fn) => fn(fakeTx as unknown as Queryable),
                publishToLibrary: false,
            },
        );

        expect(result.libraryRequested).toBeUndefined();
        expect(insertedJobPayload).toBe(JSON.stringify({}));
        expect(insertedAssetParams?.[12]).toBeNull();
        expect(insertedAssetParams?.[13]).toBe('CC-BY-4.0');
        expect(insertedAssetParams?.[14]).toBe('zixisun02');
    });
});
