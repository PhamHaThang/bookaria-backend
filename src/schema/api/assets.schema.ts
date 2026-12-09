import { z } from 'zod';
import {
    HttpUrlSchema,
    IdSchema,
    IsoDateTimeSchema,
    MB,
    PaginationQuerySchema,
    shortText,
} from '../common.schema';
import { AssetCategorySchema, AssetSchema, AssetScopeSchema, JobSchema } from '../dto.schema';
import {
    type AssetType,
    AssetTypeSchema,
    type UploadPurpose,
    UploadPurposeSchema,
} from '../enums.schema';

// --- Upload rules ------------------------------------------------------
export type StorageResourceType = 'image' | 'video' | 'raw';

const ASSET_MIME: Record<AssetType, readonly string[]> = {
    MODEL: ['model/gltf-binary', 'model/gltf+json'],
    IMAGE: ['image/jpeg', 'image/png', 'image/webp'],
    AUDIO: ['audio/mpeg', 'audio/wav', 'audio/x-wav', 'audio/wave'],
    VIDEO: ['video/mp4'],
};
export const ASSET_MAX_BYTES: Record<AssetType, number> = {
    MODEL: 50 * MB,
    IMAGE: 10 * MB,
    AUDIO: 100 * MB,
    VIDEO: 100 * MB,
};

const hasExt = (fileName: string, ...exts: string[]) =>
    exts.some((e) => fileName.toLowerCase().endsWith(e));

const MODEL_MIME_BY_EXT = {
    glb: new Set(['model/gltf-binary', 'application/octet-stream', '']),
    gltf: new Set(['model/gltf+json', 'application/json', '']),
};
const MIND_MIME = new Set(['application/octet-stream', '']);

export function detectAssetType(mimeType: string, fileName: string): AssetType | null {
    const mime = mimeType.toLowerCase();
    // Enforce extension-to-MIME pairing for 3D models so HTML/SVG/image payloads cannot masquerade as .glb/.gltf.
    if (hasExt(fileName, '.glb')) return MODEL_MIME_BY_EXT.glb.has(mime) ? 'MODEL' : null;
    if (hasExt(fileName, '.gltf')) return MODEL_MIME_BY_EXT.gltf.has(mime) ? 'MODEL' : null;
    if (ASSET_MIME.MODEL.includes(mime)) return null;
    for (const type of ['IMAGE', 'AUDIO', 'VIDEO'] as const) {
        if (ASSET_MIME[type].includes(mime)) return type;
    }
    return null;
}

export type UploadCheck =
    | {
          ok: true;
          assetType: AssetType | null;
          maxBytes: number;
          resourceType: StorageResourceType;
      }
    | { ok: false; code: 'FILE_TYPE_NOT_ALLOWED' | 'FILE_TOO_LARGE'; maxBytes?: number };

export function checkUploadRequest(req: {
    purpose: UploadPurpose;
    mimeType: string;
    fileName: string;
    sizeBytes: number;
}): UploadCheck {
    const mime = req.mimeType.toLowerCase();
    const reject = (
        code: 'FILE_TYPE_NOT_ALLOWED' | 'FILE_TOO_LARGE',
        maxBytes?: number,
    ): UploadCheck => ({
        ok: false,
        code,
        ...(maxBytes === undefined ? {} : { maxBytes }),
    });
    const sized = (
        allowed: boolean,
        maxBytes: number,
        resourceType: StorageResourceType,
        assetType: AssetType | null,
    ): UploadCheck => {
        if (!allowed) return reject('FILE_TYPE_NOT_ALLOWED');
        if (req.sizeBytes > maxBytes) return reject('FILE_TOO_LARGE', maxBytes);
        return { ok: true, assetType, maxBytes, resourceType };
    };

    switch (req.purpose) {
        case 'ASSET': {
            const type = detectAssetType(req.mimeType, req.fileName);
            if (!type) return reject('FILE_TYPE_NOT_ALLOWED');
            const resourceType = type === 'AUDIO' || type === 'VIDEO' ? 'video' : 'image';
            return sized(true, ASSET_MAX_BYTES[type], resourceType, type);
        }
        case 'PAGE_IMAGE':
            return sized(['image/jpeg', 'image/png'].includes(mime), 10 * MB, 'image', 'IMAGE');
        case 'MODEL_INPUT':
            return sized(['image/jpeg', 'image/png'].includes(mime), 6 * MB, 'image', 'IMAGE');
        case 'AVATAR':
            return sized(
                ['image/jpeg', 'image/png', 'image/webp'].includes(mime),
                2 * MB,
                'image',
                'IMAGE',
            );
        case 'MARKER_MIND':
            return sized(hasExt(req.fileName, '.mind') && MIND_MIME.has(mime), 5 * MB, 'raw', null);
    }
}

// --- Upload signature and completion -----------------------------------------------------------------------------

/** `POST /assets/upload-signature` */
export const UploadSignatureBodySchema = z.object({
    purpose: UploadPurposeSchema,
    fileName: z.string().min(1).max(255),
    mimeType: z.string().max(100),
    sizeBytes: z.int().positive(),
});
export type UploadSignatureBody = z.infer<typeof UploadSignatureBodySchema>;

export const UploadSignatureSchema = z.object({
    assetId: IdSchema,
    uploadUrl: HttpUrlSchema,
    method: z.literal('PUT'),
    objectKey: z.string().min(1).max(1024),
    headers: z.record(z.string(), z.string()),
    expiresAt: IsoDateTimeSchema,
});
export type UploadSignature = z.infer<typeof UploadSignatureSchema>;

export const MODEL_THUMBNAIL_DATA_URL_MAX_LENGTH = 500_000;
export const ModelThumbnailDataUrlSchema = z
    .string()
    .max(MODEL_THUMBNAIL_DATA_URL_MAX_LENGTH)
    .regex(/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/);

export const LibraryAssetAttributionSchema = z.object({
    categoryId: IdSchema.nullable().optional(),
    license: shortText(50),
    authorName: shortText(150),
    sourceUrl: HttpUrlSchema.optional(),
});
export type LibraryAssetAttribution = z.infer<typeof LibraryAssetAttributionSchema>;

/** `POST /assets/:assetId/complete`. The server verifies the file with R2, not these values. */
export const CompleteAssetBodySchema = z.object({
    name: shortText(150).optional(),
    tags: z.array(shortText(30)).max(20).default([]),
    thumbnail: ModelThumbnailDataUrlSchema.optional(),
    authorName: shortText(150).optional(),
    license: shortText(50).optional(),
    sourceUrl: HttpUrlSchema.optional(),
    library: LibraryAssetAttributionSchema.optional(),
});
export type CompleteAssetBody = z.infer<typeof CompleteAssetBodySchema>;

/** Creates a background task from an owned, temporary input upload. */
export const GenerateModelBodySchema = z.object({ inputId: IdSchema });
export const ModelGenerationSchema = JobSchema.extend({ name: shortText(150) });
export type ModelGeneration = z.infer<typeof ModelGenerationSchema>;

/** 202: a model, audio or video file still needs processing. */
export const CompleteAssetProcessingSchema = z.object({
    asset: AssetSchema.pick({ id: true, type: true, status: true, sizeBytes: true }),
    jobId: IdSchema,
    libraryRequested: z.literal(true).optional(),
});

/** 200: page images and avatars are READY immediately. */
export const CompleteAssetReadySchema = z.object({ asset: AssetSchema });

// --- Library -------------------------------------------------------------------------------------

/** `GET /assets?scope=mine|library&type=&categoryId=&q=&tag=&hasAnimation=` */
export const ListAssetsQuerySchema = PaginationQuerySchema.extend({
    scope: AssetScopeSchema.default('mine'),
    type: AssetTypeSchema.optional(),
    categoryId: IdSchema.optional(),
    q: z.string().trim().max(100).optional(),
    tag: z.string().trim().max(30).optional(),
    hasAnimation: z.stringbool().optional(),
});
export type ListAssetsQuery = z.infer<typeof ListAssetsQuerySchema>;

export const UpdateAssetBodySchema = z
    .object({
        name: shortText(150).optional(),
        tags: z.array(shortText(30)).max(20).optional(),
        sourceUrl: HttpUrlSchema.nullable().optional(),
        license: z.string().trim().max(50).nullable().optional(),
        authorName: z.string().trim().max(150).nullable().optional(),
        thumbnail: ModelThumbnailDataUrlSchema.optional(),
    })
    .refine((b) => Object.values(b).some((v) => v !== undefined), {
        error: 'Cần gửi ít nhất một trường để sửa',
    });
export type UpdateAssetBody = z.infer<typeof UpdateAssetBodySchema>;
export const AssetCategoryListSchema = z.array(AssetCategorySchema);
