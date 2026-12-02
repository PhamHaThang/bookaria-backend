import { randomUUID } from 'node:crypto';
import { logger } from '../../config';
import type { Queryable } from '../../db';
import type { MediaStorage } from '../../lib';
import type { AssetType } from '../../schema';
import { AppError } from '../../utils';

export interface SavedModelThumbnail {
    url: string;
    key: string;
}

export function decodeThumbnailDataUrl(value: string): Buffer {
    const comma = value.indexOf(',');
    if (comma < 0) {
        throw new AppError('VALIDATION_ERROR', 'Ảnh thu nhỏ của mô hình không hợp lệ.');
    }
    const bytes = Buffer.from(value.slice(comma + 1), 'base64');
    if (bytes.byteLength === 0 || bytes.byteLength > 512 * 1024) {
        throw new AppError('VALIDATION_ERROR', 'Ảnh thu nhỏ vượt quá kích thước cho phép.');
    }
    return bytes;
}

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function managedModelThumbnailKey(
    storage: Pick<MediaStorage, 'deliveryUrl'>,
    assetId: string,
    url: string | null,
): string | null {
    if (!url) return null;
    const match = new RegExp(
        `(bookaria/thumbnails/${escapeRegExp(assetId)}(?:/[a-f0-9-]+)?\\.jpg)`,
    ).exec(url);
    const candidate = match?.[1];
    if (!candidate) return null;
    return storage.deliveryUrl({ resourceType: 'raw', publicId: candidate }) === url
        ? candidate
        : null;
}

async function persistModelThumbnail(
    storage: MediaStorage,
    assetId: string,
    dataUrl: string,
    version?: string,
): Promise<SavedModelThumbnail> {
    if (!storage.saveThumbnail) {
        throw new Error('Kho lưu trữ chưa hỗ trợ lưu ảnh thu nhỏ.');
    }
    const bytes = decodeThumbnailDataUrl(dataUrl);
    try {
        const url = await storage.saveThumbnail(assetId, bytes, undefined, version);
        const key = version
            ? `bookaria/thumbnails/${assetId}/${version}.jpg`
            : `bookaria/thumbnails/${assetId}.jpg`;
        return { url, key };
    } catch (error) {
        if (error instanceof AppError && error.code === 'FILE_TYPE_NOT_ALLOWED') {
            throw new AppError('VALIDATION_ERROR', error.message);
        }
        throw error;
    }
}

export async function saveInitialModelThumbnail(
    storage: MediaStorage,
    assetId: string,
    dataUrl: string,
): Promise<SavedModelThumbnail> {
    return persistModelThumbnail(storage, assetId, dataUrl);
}

export async function replaceModelThumbnail(
    storage: MediaStorage,
    current: { id: string; type: AssetType; status: string; thumbnail_url: string | null },
    dataUrl: string,
): Promise<SavedModelThumbnail & { previousUrl: string | null }> {
    if (current.type !== 'MODEL') {
        throw new AppError('VALIDATION_ERROR', 'Chỉ tài nguyên mô hình 3D mới hỗ trợ đổi ảnh bìa.');
    }
    if (current.status !== 'READY') {
        throw new AppError(
            'VALIDATION_ERROR',
            'Chỉ có thể đổi ảnh bìa khi tài nguyên đã sẵn sàng.',
        );
    }
    const version = randomUUID();
    const saved = await persistModelThumbnail(storage, current.id, dataUrl, version);
    return { ...saved, previousUrl: current.thumbnail_url };
}

export async function destroyModelThumbnailKey(storage: MediaStorage, key: string): Promise<void> {
    await storage.destroy('raw', key).catch((err) => {
        logger.warn({ err, key }, 'Could not remove replaced model thumbnail');
    });
}

export async function cleanupPreviousModelThumbnail(
    db: Queryable,
    storage: MediaStorage,
    assetId: string,
    previousUrl: string | null,
    replacedKey: string,
): Promise<void> {
    const previousKey = managedModelThumbnailKey(storage, assetId, previousUrl);
    if (!previousKey || previousKey === replacedKey) return;
    const { rows } = await db.query<{ used: boolean }>(
        `SELECT (
            EXISTS (SELECT 1 FROM assets WHERE id <> $1 AND deleted_at IS NULL AND thumbnail_url = $2) OR
            EXISTS (SELECT 1 FROM preview_links WHERE expires_at > clock_timestamp() - interval '1 hour' AND strpos(manifest::text, $2) > 0) OR
            EXISTS (SELECT 1 FROM book_versions WHERE strpos(print_source::text, $2) > 0)
        ) AS used`,
        [assetId, previousUrl],
    );
    if (rows[0]?.used !== false) return;
    await destroyModelThumbnailKey(storage, previousKey);
}
