import type { Queryable } from '../../db';
import { AppError } from '../../utils';
import { adminRepository } from '../admin/admin.repository';
import { assetsRepository } from './assets.repository';

export async function publishUploadedAsset(db: Queryable, assetId: string, userId: string) {
    const asset = await assetsRepository.publishUploadedAsset(db, assetId, userId);
    if (!asset) throw new AppError('NOT_FOUND', 'Không tìm thấy tài nguyên sẵn sàng để thêm.');
    await adminRepository.insertAuditLog(
        db,
        userId,
        'CREATE_LIBRARY_ASSET',
        assetId,
        {
            fromOwnerId: userId,
            name: asset.name,
            categoryId: asset.category_id,
            license: asset.license,
            authorName: asset.author_name,
        },
        'ASSET',
    );
    return asset;
}
