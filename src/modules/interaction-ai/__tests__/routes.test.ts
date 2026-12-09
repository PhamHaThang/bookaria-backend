import sharp from 'sharp';
import request from 'supertest';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../../app';
import { pool } from '../../../db';
import { setMediaStorage } from '../../../lib/storage';
import type { InteractionAiBody } from '../../../schema/api/interaction-ai.schema';
import { SceneSchema } from '../../../schema/scene.schema';
import { verifyFixtureEmail } from '../../../test/verified-author';
import { completeInteraction } from '../provider';
import { clearPageImageCache } from '../vision';

vi.mock('../provider', () => ({ completeInteraction: vi.fn() }));
const suite = process.env.SKIP_DB_TESTS ? describe.skip : describe;
const app = createApp({ rateLimit: false });
const mock = vi.mocked(completeInteraction);
const scene = SceneSchema.parse({
    schemaVersion: 1,
    objects: [{ id: 'card', type: 'text', text: 'Rùa', transform: {} }],
});
const completion = {
    text: JSON.stringify({
        status: 'proposal',
        rule: {
            name: 'Hiện thẻ',
            trigger: { type: 'onPageEnter' },
            actions: [{ type: 'setVisible', objectId: 'card', value: true }],
        },
    }),
    model: 'test',
    inputTokens: 20,
    outputTokens: 10,
};
let token: string, otherToken: string, pageId: string, userId: string, otherId: string;
const payload = () => ({ instruction: 'Khi vào trang hiện thẻ', scene, revision: 0 });
const send = (
    body: ReturnType<typeof payload> &
        Partial<Pick<InteractionAiBody, 'history' | 'currentProposal' | 'editor'>> = payload(),
    bearer = token,
    target = app,
) =>
    request(target)
        .post(`/api/v1/pages/${pageId}/interaction-proposals`)
        .set('Authorization', `Bearer ${bearer}`)
        .send(body);
const parseUserMessage = (content: unknown) =>
    JSON.parse(typeof content === 'string' ? content : 'null');

suite('AI proposals API authorization and draft isolation', () => {
    beforeAll(async () => {
        const register = async () =>
            (
                await request(app)
                    .post('/api/v1/auth/register')
                    .send({
                        email: `ai-${crypto.randomUUID()}@example.com`,
                        password: 'Matkhau-123',
                        displayName: 'AI test',
                    })
            ).body.data;
        const owner = await register(),
            other = await register();
        await verifyFixtureEmail(owner.user.id);
        await verifyFixtureEmail(other.user.id);
        token = owner.accessToken;
        userId = owner.user.id;
        otherToken = other.accessToken;
        otherId = other.user.id;
        const book = await pool.query(
            "INSERT INTO books(owner_id,title) VALUES($1,'AI test') RETURNING id",
            [userId],
        );
        const image = await pool.query(
            "INSERT INTO assets(owner_id,type,name,original_public_id,resource_type,format,size_bytes,status,meta) VALUES($1,'IMAGE','test',$2,'image','png',100,'READY','{}') RETURNING id",
            [userId, crypto.randomUUID()],
        );
        const page = await pool.query(
            "INSERT INTO pages(book_id,order_index,image_asset_id,marker_mode) VALUES($1,0,$2,'NONE') RETURNING id",
            [book.rows[0].id, image.rows[0].id],
        );
        pageId = page.rows[0].id;
    });
    beforeEach(() => mock.mockResolvedValue(completion));
    afterEach(() => mock.mockReset());
    it('rejects anonymous and other owners before calling AI', async () => {
        expect(
            (
                await request(app)
                    .post(`/api/v1/pages/${pageId}/interaction-proposals`)
                    .send(payload())
            ).status,
        ).toBe(401);
        expect((await send(payload(), otherToken)).status).toBe(404);
        expect(mock).not.toHaveBeenCalled();
    });
    it('validates body/revision and scene limits before spending tokens', async () => {
        expect((await send({ ...payload(), revision: 999 })).status).toBe(409);
        expect((await send({ ...payload(), instruction: ' ' })).status).toBe(400);
        const rule = {
            id: 'x',
            trigger: { type: 'onPageEnter' },
            actions: [{ type: 'wait', ms: 1 }],
        };
        const full = SceneSchema.parse({
            ...scene,
            interactions: Array.from({ length: 50 }, (_, i) => ({ ...rule, id: `r${i}` })),
        });
        expect((await send({ ...payload(), scene: full })).status).toBe(400);
        expect(mock).not.toHaveBeenCalled();
    });
    it('uses local unsaved objects, but never persists the proposed scene', async () => {
        const before = await pool.query('SELECT scene,revision,updated_at FROM pages WHERE id=$1', [
            pageId,
        ]);
        const response = await send();
        expect(response.status).toBe(200);
        expect(response.headers['cache-control']).toBe('no-store');
        expect(response.body.data).toMatchObject({
            status: 'proposal',
            revision: 0,
            rule: { enabled: true, onRetrigger: 'ignore' },
        });
        expect(parseUserMessage(mock.mock.calls[0]?.[0][1]?.content).objects[0].id).toBe('card');
        expect(
            (await pool.query('SELECT scene,revision,updated_at FROM pages WHERE id=$1', [pageId]))
                .rows,
        ).toEqual(before.rows);
    });
    it('serves an editor plan with authorized page context without changing the saved page', async () => {
        const before = await pool.query('SELECT scene,revision FROM pages WHERE id=$1', [pageId]);
        mock.mockResolvedValueOnce({
            ...completion,
            text: JSON.stringify({
                status: 'edit_plan',
                variables: [{ key: 'score', name: 'Điểm', type: 'number', initialValue: 0 }],
                rules: [
                    {
                        name: 'Cộng điểm',
                        trigger: { type: 'onTap', objectId: 'card' },
                        actions: [
                            { type: 'setState', key: 'score', operation: 'increment', value: 1 },
                        ],
                    },
                ],
            }),
        });
        const response = await send({ ...payload(), editor: { variables: [] } });
        expect(response.status).toBe(200);
        expect(response.body.data).toMatchObject({
            status: 'edit_plan',
            plan: { rules: [{ rule: { name: 'Cộng điểm' } }], variables: [{ key: 'score' }] },
            usage: { promptVersion: 'bookaria-editor-v13' },
        });
        expect(parseUserMessage(mock.mock.calls[0]?.[0][1]?.content)).toMatchObject({
            pages: [{ id: pageId, pageNumber: 1, current: true }],
            hasMarker: false,
        });
        expect(
            (await pool.query('SELECT scene,revision FROM pages WHERE id=$1', [pageId])).rows,
        ).toEqual(before.rows);
    });
    it('passes the explicit rule scope and rejects a deleted target before calling AI', async () => {
        const rule = {
            id: 'chosen',
            name: 'Chờ',
            trigger: { type: 'onPageEnter' },
            actions: [{ type: 'wait', ms: 1000 }],
        };
        const draft = SceneSchema.parse({ ...scene, interactions: [rule] });
        mock.mockResolvedValueOnce({
            ...completion,
            text: JSON.stringify({
                status: 'edit_plan',
                variables: [],
                rules: [
                    {
                        name: rule.name,
                        trigger: rule.trigger,
                        replaceId: rule.id,
                        actions: [{ type: 'wait', ms: 2000 }],
                    },
                ],
            }),
        });
        const response = await send({
            ...payload(),
            scene: draft,
            editor: { variables: [], selectedRuleId: rule.id },
        });
        expect(response.status).toBe(200);
        expect(response.body.data.plan.rules).toMatchObject([
            { replaceId: rule.id, rule: { id: rule.id } },
        ]);
        expect(parseUserMessage(mock.mock.calls[0]?.[0][1]?.content).selectedRuleId).toBe(rule.id);
        mock.mockClear();
        const deleted = await send({
            ...payload(),
            editor: { variables: [], selectedRuleId: 'deleted' },
        });
        expect(deleted.status).toBe(400);
        expect(mock).not.toHaveBeenCalled();
    });
    it('passes bounded conversation with current capabilities and revalidates output after an object disappears', async () => {
        const response = await send({
            ...payload(),
            instruction: 'Dùng thẻ hiện tại',
            history: [{ role: 'assistant', content: 'Bạn muốn dùng thẻ nào?' }],
            currentProposal: {
                name: 'Cũ',
                trigger: { type: 'onPageEnter' },
                actions: [
                    {
                        type: 'setVisible',
                        objectId: 'removed',
                        value: true,
                        durationMs: 0,
                        delayMsSchema: 0,
                    },
                ],
            },
        });
        expect(response.status).toBe(200);
        const sent = parseUserMessage(mock.mock.calls[0]?.[0][1]?.content);
        expect(sent.history).toEqual([{ role: 'assistant', content: 'Bạn muốn dùng thẻ nào?' }]);
        expect(sent.currentProposal.actions[0].objectId).toBe('removed');
        expect(response.body.data.rule.actions[0].objectId).toBe('card');
    });
    it('rejects private assets belonging to another user before sending metadata', async () => {
        const asset = await pool.query(
            "INSERT INTO assets(owner_id,type,name,original_public_id,resource_type,format,size_bytes,status,meta) VALUES($1,'AUDIO','private',$2,'video','mp3',100,'READY','{}') RETURNING id",
            [otherId, crypto.randomUUID()],
        );
        const response = await request(app)
            .post(`/api/v1/pages/${pageId}/interaction-proposals`)
            .set('Authorization', `Bearer ${token}`)
            .send({ ...payload(), audioAssetIds: [asset.rows[0].id] });
        expect(response.status).toBe(400);
        const catalogResponse = await send({
            ...payload(),
            editor: { variables: [], assetIds: [asset.rows[0].id] },
        });
        expect(catalogResponse.status).toBe(400);
        const settingsResponse = await send({
            ...payload(),
            editor: {
                variables: [],
                pageSettings: {
                    lighting: 'neutral',
                    backgroundLoop: true,
                    backgroundAudioAssetId: asset.rows[0].id,
                    narrationAssetId: null,
                },
            },
        });
        expect(settingsResponse.status).toBe(400);
        expect(mock).not.toHaveBeenCalled();
    });
    it('discards generated output when revision changes during the request', async () => {
        mock.mockImplementationOnce(async () => {
            await pool.query('UPDATE pages SET revision=revision+1 WHERE id=$1', [pageId]);
            return completion;
        });
        try {
            expect((await send()).status).toBe(409);
        } finally {
            await pool.query('UPDATE pages SET revision=0 WHERE id=$1', [pageId]);
        }
    });
    it('enforces one in-flight request per user and releases the slot after failure', async () => {
        let release!: () => void, started!: () => void;
        const ready = new Promise<void>((resolve) => {
            started = resolve;
        });
        mock.mockImplementationOnce(async () => {
            started();
            await new Promise<void>((resolve) => {
                release = resolve;
            });
            throw new Error('test failure');
        });
        const first = send().then((response) => response);
        await ready;
        expect((await send()).status).toBe(429);

        const otherBook = await pool.query(
            "INSERT INTO books(owner_id,title) VALUES($1,'Other book') RETURNING id",
            [otherId],
        );
        const otherImage = await pool.query(
            "INSERT INTO assets(owner_id,type,name,original_public_id,resource_type,format,size_bytes,status,meta) VALUES($1,'IMAGE','other',$2,'image','png',100,'READY','{}') RETURNING id",
            [otherId, crypto.randomUUID()],
        );
        const otherPage = await pool.query(
            "INSERT INTO pages(book_id,order_index,image_asset_id,marker_mode) VALUES($1,0,$2,'NONE') RETURNING id",
            [otherBook.rows[0].id, otherImage.rows[0].id],
        );
        mock.mockResolvedValueOnce(completion);
        const secondUser = await request(app)
            .post(`/api/v1/pages/${otherPage.rows[0].id}/interaction-proposals`)
            .set('Authorization', `Bearer ${otherToken}`)
            .send(payload());
        expect(secondUser.status).toBe(200);

        release();
        await first;
        expect((await send()).status).toBe(200);
    });
    it('rate limits requests by authenticated user', async () => {
        const limited = createApp({ rateLimit: true });
        for (let i = 0; i < 60; i++)
            expect((await send({ ...payload(), instruction: ' ' }, token, limited)).status).toBe(
                400,
            );
        const response = await send(payload(), token, limited);
        expect(response.status).toBe(429);
        expect(response.headers['retry-after']).toBeDefined();
        expect(mock).not.toHaveBeenCalled();
    });
    it('attaches page and canvas vision images for page design and omits them for vision=off or rule scope', async () => {
        clearPageImageCache();
        const pagePng = await sharp({
            create: {
                width: 200,
                height: 300,
                channels: 3,
                background: { r: 245, g: 240, b: 220 },
            },
        })
            .png()
            .toBuffer();
        const canvasJpg = await sharp({
            create: {
                width: 320,
                height: 200,
                channels: 3,
                background: { r: 220, g: 230, b: 245 },
            },
        })
            .jpeg()
            .toBuffer();
        const canvasSnapshot = `data:image/jpeg;base64,${canvasJpg.toString('base64')}`;
        const readBytes = vi.fn().mockResolvedValue(pagePng);
        setMediaStorage({
            signUpload: vi.fn(),
            inspect: vi.fn(),
            destroy: vi.fn(),
            deliveryUrl: vi.fn(),
            prepareImage: vi.fn(),
            readBytes,
        });
        mock.mockResolvedValue({
            ...completion,
            text: JSON.stringify({
                status: 'answer',
                message: 'Trang nền sáng, nên đặt chữ màu tối ở vùng trống.',
            }),
        });
        try {
            const withVision = await send({
                ...payload(),
                instruction: 'Đọc chữ nhỏ trên tranh và gắn hotspot trỏ đúng',
                editor: { variables: [], canvasSnapshot, vision: 'auto' },
            });
            expect(withVision.status).toBe(200);
            const multimodalContent = mock.mock.calls[0]?.[0][1]?.content;
            expect(Array.isArray(multimodalContent)).toBe(true);
            if (!Array.isArray(multimodalContent)) throw new Error('expected array content');
            expect(multimodalContent).toHaveLength(3);
            expect(multimodalContent[1]).toMatchObject({
                type: 'image_url',
                image_url: { detail: 'high' },
            });
            expect(multimodalContent[2]).toMatchObject({
                type: 'image_url',
                image_url: { detail: 'low' },
            });

            mock.mockClear();
            const disabled = await send({
                ...payload(),
                instruction: 'Thêm chữ',
                editor: { variables: [], canvasSnapshot, vision: 'off' },
            });
            expect(disabled.status).toBe(200);
            expect(typeof mock.mock.calls[0]?.[0][1]?.content).toBe('string');

            const badSnapshot = await send({
                ...payload(),
                editor: { variables: [], canvasSnapshot: 'https://example.com/evil.png' },
            });
            expect(badSnapshot.status).toBe(400);
        } finally {
            setMediaStorage(undefined);
            clearPageImageCache();
        }
    });
    it('attaches choiceAssets thumbnails and URLs on needs_clarification without leaking URLs to the LLM', async () => {
        const assetIds: string[] = [];
        try {
            for (const [index, name] of ['basket 1', 'basket 2', 'basket 3'].entries()) {
                const inserted = await pool.query(
                    `INSERT INTO assets(
                        owner_id,type,name,original_public_id,thumbnail_url,resource_type,format,size_bytes,status,meta
                    ) VALUES($1,'MODEL',$2,$3,$4,'raw','glb',100,'READY','{}') RETURNING id`,
                    [
                        userId,
                        name,
                        `models/${crypto.randomUUID()}`,
                        `https://cdn.example.com/thumbs/basket-${index + 1}.jpg`,
                    ],
                );
                assetIds.push(inserted.rows[0].id);
            }
            setMediaStorage({
                signUpload: vi.fn(),
                inspect: vi.fn(),
                destroy: vi.fn(),
                deliveryUrl: vi.fn(
                    ({ publicId, format }) =>
                        `https://cdn.example.com/${publicId}.${format ?? 'glb'}`,
                ),
                prepareImage: vi.fn(),
                readBytes: vi.fn(),
            });
            mock.mockResolvedValue({
                ...completion,
                text: JSON.stringify({
                    status: 'needs_clarification',
                    message: 'Bạn muốn thêm mẫu basket nào vào trang?',
                    choices: ['basket 1', 'basket 2', 'basket 3', 'Trang 2'],
                }),
            });

            const response = await send({
                ...payload(),
                instruction: 'Thêm model basket vào trang',
                editor: { variables: [] },
            });

            expect(response.status).toBe(200);
            expect(response.body.data.status).toBe('needs_clarification');
            expect(response.body.data.choiceAssets).toHaveLength(3);
            expect(response.body.data.choiceAssets).toEqual([
                expect.objectContaining({
                    id: assetIds[0],
                    type: 'MODEL',
                    name: 'basket 1',
                    thumbnailUrl: 'https://cdn.example.com/thumbs/basket-1.jpg',
                    url: expect.stringMatching(/^https:\/\/cdn\.example\.com\/models\/.*\.glb$/),
                    choice: 'basket 1',
                }),
                expect.objectContaining({
                    id: assetIds[1],
                    type: 'MODEL',
                    name: 'basket 2',
                    thumbnailUrl: 'https://cdn.example.com/thumbs/basket-2.jpg',
                    url: expect.stringMatching(/^https:\/\/cdn\.example\.com\/models\/.*\.glb$/),
                    choice: 'basket 2',
                }),
                expect.objectContaining({
                    id: assetIds[2],
                    type: 'MODEL',
                    name: 'basket 3',
                    thumbnailUrl: 'https://cdn.example.com/thumbs/basket-3.jpg',
                    url: expect.stringMatching(/^https:\/\/cdn\.example\.com\/models\/.*\.glb$/),
                    choice: 'basket 3',
                }),
            ]);
            const promptSerialized = JSON.stringify(mock.mock.calls[0]?.[0] ?? '');
            expect(promptSerialized).not.toContain('https://cdn.example.com');
            expect(promptSerialized).not.toContain('thumbnailUrl');
        } finally {
            setMediaStorage(undefined);
            if (assetIds.length) {
                await pool.query('DELETE FROM assets WHERE id = ANY($1)', [assetIds]);
            }
        }
    });
    it('does not leak library assets or choiceAssets when animating an existing object with the same name', async () => {
        const assetIds: string[] = [];
        try {
            for (const [index, name] of ['basket 1', 'basket 2', 'basket 3'].entries()) {
                const inserted = await pool.query(
                    `INSERT INTO assets(
                        owner_id,type,name,original_public_id,thumbnail_url,resource_type,format,size_bytes,status,meta
                    ) VALUES($1,'MODEL',$2,$3,$4,'raw','glb',100,'READY','{}') RETURNING id`,
                    [
                        userId,
                        name,
                        `models/${crypto.randomUUID()}`,
                        `https://cdn.example.com/thumbs/existing-basket-${index + 1}.jpg`,
                    ],
                );
                assetIds.push(inserted.rows[0].id);
            }
            const sceneWithBasket = SceneSchema.parse({
                schemaVersion: 1,
                objects: [
                    {
                        id: 'basket-in-scene',
                        type: 'model',
                        name: 'basket',
                        assetId: assetIds[0],
                        transform: {},
                    },
                ],
            });
            setMediaStorage({
                signUpload: vi.fn(),
                inspect: vi.fn(),
                destroy: vi.fn(),
                deliveryUrl: vi.fn(
                    ({ publicId, format }) =>
                        `https://cdn.example.com/${publicId}.${format ?? 'glb'}`,
                ),
                prepareImage: vi.fn(),
                readBytes: vi.fn(),
            });
            mock.mockResolvedValue({
                ...completion,
                text: JSON.stringify({
                    status: 'needs_clarification',
                    message: 'Bạn muốn xoay basket theo trục nào và xoay mấy vòng?',
                    choices: ['Xoay quanh trục Y 360°', 'Xoay lặp vô hạn quanh trục Y'],
                }),
            });

            const response = await request(app)
                .post(`/api/v1/pages/${pageId}/interaction-proposals`)
                .set('Authorization', `Bearer ${token}`)
                .send({
                    instruction: 'Tạo chuyển động xoay cho basket xoay tròn',
                    scene: sceneWithBasket,
                    revision: 0,
                    history: [
                        { role: 'user', content: 'Thêm model basket vào trang' },
                        {
                            role: 'assistant',
                            content: 'Bạn muốn chọn mẫu basket nào để thêm vào trang?',
                        },
                    ],
                    editor: { variables: [], assetIds: [assetIds[0]] },
                });

            expect(response.status).toBe(200);
            expect(response.body.data.status).toBe('needs_clarification');
            expect(response.body.data.choiceAssets).toBeUndefined();
            const sentContext = parseUserMessage(mock.mock.calls[0]?.[0][1]?.content);
            expect(sentContext.assets.map((item: { id: string }) => item.id)).toEqual([
                assetIds[0],
            ]);
        } finally {
            setMediaStorage(undefined);
            if (assetIds.length) {
                await pool.query('DELETE FROM assets WHERE id = ANY($1)', [assetIds]);
            }
        }
    });

    it('returns sketchfabQuery from AI or deterministic fallback only when a requested 3D model is missing', async () => {
        // 1. AI returns English sketchfabQuery directly when model is not found in library.
        mock.mockResolvedValueOnce({
            ...completion,
            text: JSON.stringify({
                status: 'needs_clarification',
                message: 'Hiện chưa có mô hình rồng lửa trong thư viện.',
                sketchfabQuery: 'fire dragon',
            }),
        });
        const fromAi = await send({
            instruction: 'Thêm mô hình 3D con rồng lửa vào giữa trang',
            scene,
            revision: 0,
            editor: { variables: [] },
        });
        expect(fromAi.status).toBe(200);
        expect(fromAi.body.data.status).toBe('needs_clarification');
        expect(fromAi.body.data.sketchfabQuery).toBe('fire dragon');

        // 2. Deterministic fallback when user explicitly requests a 3D model and AI omits sketchfabQuery.
        mock.mockResolvedValueOnce({
            ...completion,
            text: JSON.stringify({
                status: 'needs_clarification',
                message: 'Chưa tìm thấy mô hình tàu vũ trụ trong kho tài nguyên.',
            }),
        });
        const fromFallback = await send({
            instruction: 'Thêm mô hình 3D tàu vũ trụ zyx987',
            scene,
            revision: 0,
            editor: { variables: [] },
        });
        expect(fromFallback.status).toBe(200);
        expect(fromFallback.body.data.status).toBe('needs_clarification');
        expect(fromFallback.body.data.sketchfabQuery).toBeTruthy();

        // 3. No false-positive sketchfabQuery for non-3D requests (audio / text),
        // even when a legacy AUDIO row still has zero width/height in meta.
        const legacyAudio = await pool.query<{ id: string }>(
            `INSERT INTO assets(owner_id,type,name,original_public_id,resource_type,format,size_bytes,status,meta)
             VALUES($1,'AUDIO','Legacy zero-dim audio',$2,'video','wav',100,'READY',$3::jsonb)
             RETURNING id`,
            [
                userId,
                crypto.randomUUID(),
                JSON.stringify({ width: 0, height: 0, durationSec: 0.5 }),
            ],
        );
        try {
            mock.mockResolvedValueOnce({
                ...completion,
                text: JSON.stringify({
                    status: 'needs_clarification',
                    message: 'Bạn muốn chọn bản nhạc nền nào cho trang này?',
                }),
            });
            const audioReq = await send({
                instruction: 'Thêm nhạc nền rừng xanh zyx987',
                scene,
                revision: 0,
                editor: { variables: [] },
            });
            expect(audioReq.status).toBe(200);
            expect(audioReq.body.data.sketchfabQuery).toBeUndefined();
        } finally {
            const legacyAudioId = legacyAudio.rows[0]?.id;
            if (legacyAudioId) {
                await pool.query('DELETE FROM assets WHERE id = $1', [legacyAudioId]);
            }
        }

        mock.mockResolvedValueOnce({
            ...completion,
            text: JSON.stringify({
                status: 'needs_clarification',
                message: 'Bạn muốn đặt chữ Xin chào ở màu nào?',
            }),
        });
        const textReq = await send({
            instruction: 'Thêm chữ Xin chào lên trang',
            scene,
            revision: 0,
            editor: { variables: [] },
        });
        expect(textReq.status).toBe(200);
        expect(textReq.body.data.sketchfabQuery).toBeUndefined();
    });
});
