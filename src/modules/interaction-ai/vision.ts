import sharp from 'sharp';
import type { MediaStorage } from '../../lib/storage';
import type { InteractionAiBody } from '../../schema/api/interaction-ai.schema';

export type VisionDetail = 'low' | 'high';
export type VisionImage = {
    kind: 'page' | 'canvas';
    dataUrl: string;
    detail: VisionDetail;
};

const MAX_PAGE_BYTES = 10 * 1024 * 1024;
const VISION_MAX_EDGE_PX = 512;
const VISION_JPEG_QUALITY = 72;
const PAGE_CACHE_LIMIT = 64;
const PAGE_CACHE_TTL_MS = 15 * 60_000;
const PAGE_READ_TIMEOUT_MS = 2500;

const DETAIL_HIGH_HINT =
    /(?:đọc\s+(?:chữ|nội\s+dung)|chữ\s+nhỏ|chi\s+tiết\s+nhỏ|mũi\s+tên|hotspot|trỏ\s+đúng|chú\s+thích\s+lên|trong\s+tranh\s+có\s+gì)/iu;

const pageCache = new Map<string, { dataUrl: string; expiresAt: number }>();

/** Resizes untrusted page artwork into a compact opaque JPEG data URL for multimodal LLMs. */
export async function normalizeVisionImage(bytes: Uint8Array): Promise<string> {
    const output = await sharp(bytes, { limitInputPixels: 40_000_000 })
        .rotate()
        .resize({
            width: VISION_MAX_EDGE_PX,
            height: VISION_MAX_EDGE_PX,
            fit: 'inside',
            withoutEnlargement: true,
        })
        .flatten({ background: 'white' })
        .jpeg({ quality: VISION_JPEG_QUALITY })
        .toBuffer();
    return `data:image/jpeg;base64,${output.toString('base64')}`;
}

export function clearPageImageCache() {
    pageCache.clear();
}

export function selectVisionDetail(instruction: string): VisionDetail {
    return DETAIL_HIGH_HINT.test(instruction) ? 'high' : 'low';
}

export async function loadCachedPageImage(
    publicId: string,
    storage?: Pick<MediaStorage, 'readBytes'>,
    signal?: AbortSignal,
): Promise<string | undefined> {
    if (!publicId || !storage?.readBytes) return undefined;
    const now = Date.now();
    const cached = pageCache.get(publicId);
    if (cached && cached.expiresAt > now) {
        pageCache.delete(publicId);
        pageCache.set(publicId, cached);
        return cached.dataUrl;
    }
    if (cached) pageCache.delete(publicId);
    const bounded = AbortSignal.any([
        AbortSignal.timeout(PAGE_READ_TIMEOUT_MS),
        ...(signal ? [signal] : []),
    ]);
    try {
        const raw = await storage.readBytes('image', publicId, MAX_PAGE_BYTES, bounded);
        const dataUrl = await normalizeVisionImage(raw);
        if (pageCache.size >= PAGE_CACHE_LIMIT) {
            const oldest = pageCache.keys().next().value;
            if (oldest !== undefined) pageCache.delete(oldest);
        }
        pageCache.set(publicId, { dataUrl, expiresAt: now + PAGE_CACHE_TTL_MS });
        return dataUrl;
    } catch (error) {
        if (signal?.aborted) throw error;
        return undefined;
    }
}

export async function resolveVisionImages({
    instruction,
    editor,
    pageImagePublicId,
    storage,
    signal,
}: {
    instruction: string;
    editor?: InteractionAiBody['editor'] | undefined;
    pageImagePublicId?: string | undefined;
    storage?: Pick<MediaStorage, 'readBytes'> | undefined;
    signal?: AbortSignal | undefined;
}): Promise<VisionImage[]> {
    // Rule-scoped edits modify timeline logic only and do not benefit from vision tokens.
    if (!editor || editor.selectedRuleId || editor.vision === 'off') return [];
    const images: VisionImage[] = [];
    const pageDataUrl = pageImagePublicId
        ? await loadCachedPageImage(pageImagePublicId, storage, signal)
        : undefined;
    if (pageDataUrl) {
        images.push({
            kind: 'page',
            dataUrl: pageDataUrl,
            detail: selectVisionDetail(instruction),
        });
    }
    if (editor.canvasSnapshot) {
        const comma = editor.canvasSnapshot.indexOf(',');
        const raw = comma >= 0 ? editor.canvasSnapshot.slice(comma + 1) : '';
        if (raw) {
            try {
                const normalized = await normalizeVisionImage(Buffer.from(raw, 'base64'));
                images.push({
                    kind: 'canvas',
                    dataUrl: normalized,
                    detail: 'low',
                });
            } catch {
                // Ignore corrupt client snapshot and continue with page artwork/text context.
            }
        }
    }
    return images;
}
