import { logger } from '../config';
import { pool, withTransaction } from '../db';
import { createR2Storage, derivativePrefix, r2Account, UPLOAD_FOLDER } from '../lib/storage';
import type { AssetRow } from '../modules/assets/assets.types';

type Storage = Pick<ReturnType<typeof createR2Storage>, 'destroy' | 'listKeys'>;
const BATCH = 100;
const INTERVAL = 60 * 60 * 1000;

/** Only delete app-managed objects, never external library URLs or arbitrary bucket prefixes. */
function managedKeys(asset: AssetRow) {
    if (!new RegExp(`^bookaria/[a-f0-9-]{36}/${asset.id}$`).test(asset.original_public_id)) return;
    if (
        asset.optimized_public_id &&
        !new RegExp(`^bookaria/processed/${asset.id}/[a-f0-9-]{36}-[0-9]+$`).test(
            asset.optimized_public_id,
        )
    )
        return;
    return [asset.original_public_id, asset.optimized_public_id].filter(
        (key): key is string => !!key,
    );
}

async function listPrefixKeys(storage: Storage, prefix: string, signal: AbortSignal) {
    let continuation: string | undefined;
    const seen = new Set<string>();
    const found: string[] = [];
    do {
        signal.throwIfAborted();
        const page = await storage.listKeys(prefix, continuation, signal);
        for (const item of page.keys) {
            if (!item.startsWith(prefix)) throw new Error('Từ chối xóa tệp ngoài prefix ảnh.');
            found.push(item);
        }
        continuation = page.next;
        if (continuation) {
            if (seen.has(continuation) || seen.size >= 100)
                throw new Error('Phân trang R2 không hợp lệ.');
            seen.add(continuation);
        }
    } while (continuation);
    return found;
}

export async function purgeDeletedAsset(id: string, storage: Storage, signal: AbortSignal) {
    return withTransaction(async (db) => {
        const result = await db.query<AssetRow>(
            `SELECT * FROM assets WHERE id=$1
            AND deleted_at < clock_timestamp()-interval '24 hours' AND storage_purged_at IS NULL
            FOR UPDATE SKIP LOCKED`,
            [id],
        );
        const asset = result.rows[0];
        if (!asset) return false;
        const keys = managedKeys(asset);
        if (!keys) return false;
        const tokens = [
            ...keys,
            ...keys.map(encodeURIComponent),
            ...keys.map(derivativePrefix),
            ...(asset.thumbnail_url ? [asset.thumbnail_url] : []),
        ];
        const protection = await db.query<{ used: boolean }>(
            `SELECT (
            EXISTS (SELECT 1 FROM pages WHERE image_asset_id=$1 OR marker_mind_public_id=ANY($2::text[])) OR
            EXISTS (SELECT 1 FROM page_assets WHERE asset_id=$1) OR
            EXISTS (SELECT 1 FROM books WHERE cover_asset_id=$1) OR
            EXISTS (SELECT 1 FROM version_assets WHERE asset_id=$1) OR
            EXISTS (SELECT 1 FROM bookaria_markers WHERE image_public_id=ANY($2::text[]) OR mind_public_id=ANY($2::text[])) OR
            EXISTS (SELECT 1 FROM assets a WHERE a.id<>$1 AND a.storage_purged_at IS NULL
                AND (a.original_public_id=ANY($2::text[]) OR a.optimized_public_id=ANY($2::text[]) OR EXISTS (
                    SELECT 1 FROM unnest($3::text[]) t WHERE strpos(a.original_public_id,t)>0 OR
                    strpos(a.optimized_public_id,t)>0 OR strpos(a.thumbnail_url,t)>0))) OR
            EXISTS (SELECT 1 FROM jobs j WHERE j.status IN ('QUEUED','RUNNING') AND (
                (j.ref_type='ASSET' AND j.ref_id=$1) OR strpos(j.payload::text,$1::text)>0 OR
                EXISTS (SELECT 1 FROM unnest($3::text[]) t WHERE strpos(j.payload::text,t)>0))) OR
            EXISTS (SELECT 1 FROM preview_links p WHERE p.expires_at > clock_timestamp()-interval '1 hour'
                AND (p.manifest->'assets' ? $1::text OR EXISTS (
                    SELECT 1 FROM unnest($3::text[]) t WHERE strpos(p.manifest::text,t)>0))) OR
            EXISTS (SELECT 1 FROM book_versions v WHERE EXISTS (
                SELECT 1 FROM unnest($3::text[]) t WHERE strpos(v.print_source::text,t)>0)) OR
            EXISTS (SELECT 1 FROM users u WHERE EXISTS (
                SELECT 1 FROM unnest($3::text[]) t WHERE strpos(u.avatar_url,t)>0))
        ) AS used`,
            [id, keys, tokens],
        );
        if (protection.rows[0]?.used !== false) return false;
        const toDelete: string[] = [];
        for (const key of keys) {
            toDelete.push(...(await listPrefixKeys(storage, derivativePrefix(key), signal)), key);
        }
        toDelete.push(
            ...(await listPrefixKeys(storage, `bookaria/thumbnails/${id}/`, signal)),
            `bookaria/thumbnails/${id}.jpg`,
        );
        for (const key of toDelete) await storage.destroy('raw', key, signal);
        signal.throwIfAborted();
        await db.query('UPDATE assets SET storage_purged_at=clock_timestamp() WHERE id=$1', [id]);
        return true;
    });
}

// Inputs are private to generation; neither expired inputs nor failed outputs belong in the library.
export async function purgeExpiredModelInput(
    id: string,
    storage: Pick<Storage, 'destroy'>,
    signal: AbortSignal,
) {
    return withTransaction(async (db) => {
        const {
            rows: [input],
        } = await db.query<{ public_id: string; user_id: string }>(
            `SELECT public_id, user_id FROM upload_intents WHERE asset_id = $1
             AND purpose = 'MODEL_INPUT' AND expires_at < now() - interval '5 minutes'
             FOR UPDATE SKIP LOCKED`,
            [id],
        );
        if (!input) return false;
        const { rowCount } = await db.query(
            `SELECT 1 FROM jobs WHERE type = 'GENERATE_MODEL' AND ref_type = 'ASSET' AND ref_id = $1
             AND status IN ('QUEUED', 'RUNNING') LIMIT 1`,
            [id],
        );
        if (rowCount) return false;
        if (input.public_id !== `${UPLOAD_FOLDER}/model-inputs/${input.user_id}/${id}`)
            throw new Error('Ảnh tạm nằm ngoài prefix R2 được quản lý.');
        await storage.destroy('image', input.public_id, signal);
        const asset = await db.query('SELECT id FROM assets WHERE id=$1', [id]);
        if (!asset.rowCount)
            await storage.destroy('image', `${UPLOAD_FOLDER}/${input.user_id}/${id}`, signal);
        await db.query('DELETE FROM upload_intents WHERE asset_id = $1', [id]);
        return true;
    });
}

/** Reclaims abandoned upload intents (`ASSET`, `PAGE_IMAGE`, `AVATAR`) and unreferenced expired `MARKER_MIND` files. */
export async function purgeExpiredUploadIntent(
    id: string,
    storage: Pick<Storage, 'destroy'>,
    signal: AbortSignal,
) {
    return withTransaction(async (db) => {
        const {
            rows: [intent],
        } = await db.query<{
            user_id: string;
            purpose: string;
            public_id: string;
            resource_type: 'image' | 'video' | 'raw';
        }>(
            `SELECT user_id, purpose, public_id, resource_type
             FROM upload_intents
             WHERE asset_id = $1
               AND purpose <> 'MODEL_INPUT'
               AND completed_at IS NULL
               AND expires_at < clock_timestamp() - interval '24 hours'
             FOR UPDATE SKIP LOCKED`,
            [id],
        );
        if (!intent) return false;

        const baseKey = `${UPLOAD_FOLDER}/${intent.user_id}/${id}`;
        const expectedKey = intent.purpose === 'MARKER_MIND' ? `${baseKey}.mind` : baseKey;
        if (intent.public_id !== expectedKey) {
            throw new Error('Tệp tải lên tạm nằm ngoài prefix R2 được quản lý.');
        }

        const encodedKey = encodeURIComponent(intent.public_id);
        const {
            rows: [ref],
        } = await db.query<{ used: boolean }>(
            `SELECT (
                EXISTS (SELECT 1 FROM assets WHERE id = $1 OR original_public_id = $2) OR
                EXISTS (SELECT 1 FROM pages WHERE marker_mind_public_id = $2) OR
                EXISTS (SELECT 1 FROM bookaria_markers WHERE image_public_id = $2 OR mind_public_id = $2) OR
                EXISTS (SELECT 1 FROM users WHERE strpos(avatar_url, $2) > 0 OR strpos(avatar_url, $3) > 0) OR
                EXISTS (SELECT 1 FROM jobs j WHERE j.status IN ('QUEUED', 'RUNNING')
                    AND ((j.ref_type = 'ASSET' AND j.ref_id = $1) OR strpos(j.payload::text, $2) > 0 OR strpos(j.payload::text, $3) > 0)) OR
                EXISTS (SELECT 1 FROM preview_links p WHERE p.expires_at > clock_timestamp() - interval '1 hour'
                    AND (strpos(p.manifest::text, $2) > 0 OR strpos(p.mind_groups::text, $2) > 0 OR strpos(p.manifest::text, $3) > 0)) OR
                EXISTS (SELECT 1 FROM book_versions v
                    WHERE strpos(v.mind_groups::text, $2) > 0 OR strpos(v.print_source::text, $2) > 0 OR v.manifest_public_id = $2)
            ) AS used`,
            [id, intent.public_id, encodedKey],
        );
        if (ref?.used) {
            if (intent.purpose === 'MARKER_MIND') {
                // Referenced .mind files remain owned by their pages/versions; clear stale intent tracking.
                await db.query('DELETE FROM upload_intents WHERE asset_id = $1', [id]);
            }
            return false;
        }

        await storage.destroy(intent.resource_type, intent.public_id, signal);
        await db.query('DELETE FROM upload_intents WHERE asset_id = $1', [id]);
        return true;
    });
}

export function startStorageMaintenance() {
    const controller = new AbortController();
    const storage = createR2Storage(r2Account());
    let cursor: string | undefined;
    let running: Promise<void> | undefined;
    const tick = () => {
        if (running || controller.signal.aborted) return;
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5 * 60_000)]);
        running = (async () => {
            const result = await pool.query<{ id: string }>(
                `SELECT id FROM assets
                WHERE deleted_at < clock_timestamp()-interval '24 hours' AND storage_purged_at IS NULL
                AND ($1::uuid IS NULL OR id>$1) ORDER BY id LIMIT $2`,
                [cursor ?? null, BATCH],
            );
            let purged = 0;
            for (const { id } of result.rows) {
                signal.throwIfAborted();
                try {
                    if (await purgeDeletedAsset(id, storage, signal)) purged++;
                } catch (error) {
                    signal.throwIfAborted();
                    logger.warn({ err: error, assetId: id }, 'Chưa dọn được tài nguyên R2');
                }
            }
            cursor = result.rows.length === BATCH ? result.rows.at(-1)?.id : undefined;
            if (purged) logger.info({ purged }, 'Đã dọn tài nguyên R2 không còn sử dụng');
            const inputs = await pool.query<{ id: string }>(
                `SELECT i.asset_id AS id FROM upload_intents i
                 WHERE i.purpose = 'MODEL_INPUT' AND i.expires_at < now() - interval '5 minutes'
                   AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.type = 'GENERATE_MODEL' AND j.ref_type = 'ASSET'
                       AND j.ref_id = i.asset_id AND j.status IN ('QUEUED', 'RUNNING'))
                 ORDER BY i.expires_at LIMIT $1`,
                [BATCH],
            );
            for (const { id } of inputs.rows) {
                signal.throwIfAborted();
                try {
                    await purgeExpiredModelInput(id, storage, signal);
                } catch (err) {
                    signal.throwIfAborted();
                    logger.warn({ err, inputId: id }, 'Chưa dọn được ảnh tạm tạo 3D');
                }
            }
            const staleIntents = await pool.query<{ id: string }>(
                `SELECT asset_id AS id FROM upload_intents
                 WHERE purpose <> 'MODEL_INPUT'
                   AND completed_at IS NULL
                   AND expires_at < clock_timestamp() - interval '24 hours'
                 ORDER BY expires_at LIMIT $1`,
                [BATCH],
            );
            for (const { id } of staleIntents.rows) {
                signal.throwIfAborted();
                try {
                    await purgeExpiredUploadIntent(id, storage, signal);
                } catch (err) {
                    signal.throwIfAborted();
                    logger.warn(
                        { err, intentAssetId: id },
                        'Chưa dọn được tệp tải lên chưa hoàn tất',
                    );
                }
            }
        })()
            .catch((error) => {
                if (!controller.signal.aborted)
                    logger.error({ err: error }, 'Bảo trì R2 chưa hoàn tất');
            })
            .finally(() => {
                running = undefined;
            });
    };
    const timer = setInterval(tick, INTERVAL);
    timer.unref();
    tick();
    return async () => {
        controller.abort();
        clearInterval(timer);
        await running;
    };
}
