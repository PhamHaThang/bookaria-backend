import sharp from 'sharp';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
    clearPageImageCache,
    loadCachedPageImage,
    normalizeVisionImage,
    resolveVisionImages,
    selectVisionDetail,
} from '../vision';

async function pngBytes(width: number, height: number, alpha = 1) {
    return sharp({
        create: { width, height, channels: 4, background: { r: 30, g: 140, b: 220, alpha } },
    })
        .png()
        .toBuffer();
}

describe('interaction AI vision preparation and gating', () => {
    beforeEach(() => clearPageImageCache());

    it('normalizes oversized transparent PNGs into bounded white-flattened JPEGs', async () => {
        const raw = await pngBytes(1600, 1200, 0);
        const dataUrl = await normalizeVisionImage(raw);
        expect(dataUrl).toMatch(/^data:image\/jpeg;base64,/);
        const decoded = Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64');
        const meta = await sharp(decoded).metadata();
        expect(meta).toMatchObject({ format: 'jpeg', width: 512, height: 384 });
    });

    it('caches page artwork in memory and degrades cleanly on storage failure', async () => {
        const bytes = await pngBytes(400, 600);
        const readBytes = vi.fn().mockResolvedValue(bytes);
        const first = await loadCachedPageImage('bookaria/page-1', { readBytes });
        const second = await loadCachedPageImage('bookaria/page-1', { readBytes });
        expect(first).toBeDefined();
        expect(second).toBe(first);
        expect(readBytes).toHaveBeenCalledTimes(1);

        clearPageImageCache();
        const failing = vi.fn().mockRejectedValue(new Error('network error'));
        await expect(
            loadCachedPageImage('bookaria/missing', { readBytes: failing }),
        ).resolves.toBeUndefined();
    });

    it('selects vision detail dynamically and disables vision on rule scope or vision=off', async () => {
        expect(selectVisionDetail('Đổi màu chữ cho nổi hơn')).toBe('low');
        expect(selectVisionDetail('Đặt thẻ ở góc trên bên phải')).toBe('low');
        expect(selectVisionDetail('Đọc chữ nhỏ trên tranh để đặt hotspot trỏ đúng')).toBe('high');

        const rawPage = await pngBytes(320, 480);
        const rawCanvas = await sharp({
            create: {
                width: 900,
                height: 600,
                channels: 3,
                background: { r: 240, g: 240, b: 230 },
            },
        })
            .jpeg()
            .toBuffer();
        const canvasSnapshot = `data:image/jpeg;base64,${rawCanvas.toString('base64')}`;
        const readBytes = vi.fn().mockResolvedValue(rawPage);

        expect(
            await resolveVisionImages({
                instruction: 'Đợi 2 giây',
                editor: { variables: [], selectedRuleId: 'r1', canvasSnapshot },
                pageImagePublicId: 'p1',
                storage: { readBytes },
            }),
        ).toEqual([]);
        expect(
            await resolveVisionImages({
                instruction: 'Đặt nhãn',
                editor: { variables: [], vision: 'off', canvasSnapshot },
                pageImagePublicId: 'p1',
                storage: { readBytes },
            }),
        ).toEqual([]);
        expect(readBytes).not.toHaveBeenCalled();

        const resolved = await resolveVisionImages({
            instruction: 'Đọc chữ nhỏ trên tranh để đặt hotspot trỏ đúng',
            editor: { variables: [], vision: 'auto', canvasSnapshot },
            pageImagePublicId: 'p1',
            storage: { readBytes },
        });
        expect(resolved).toHaveLength(2);
        expect(resolved[0]).toMatchObject({ kind: 'page', detail: 'high' });
        expect(resolved[1]).toMatchObject({ kind: 'canvas', detail: 'low' });
        const canvasBuf = Buffer.from(
            resolved[1]?.dataUrl.slice(resolved[1].dataUrl.indexOf(',') + 1) ?? '',
            'base64',
        );
        expect((await sharp(canvasBuf).metadata()).width).toBe(512);
    });
});
