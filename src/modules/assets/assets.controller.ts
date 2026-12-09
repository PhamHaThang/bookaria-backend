import type { Request, Response } from 'express';
import { getAuth } from '../../middlewares';
import {
    CompleteAssetBodySchema,
    IdSchema,
    ImportSketchfabModelBodySchema,
    ListAssetsQuerySchema,
    SketchfabSearchQuerySchema,
    UpdateAssetBodySchema,
    UploadSignatureBodySchema,
} from '../../schema';
import { AppError, asyncHandler } from '../../utils';
import { importSketchfabModel, searchSketchfabModels } from '../admin/sketchfab';
import { assetCategoriesService, assetsService } from './assets.service';

export const assetController = {
    createUploadSignature: asyncHandler(async (req: Request, res: Response) => {
        const body = UploadSignatureBodySchema.parse(req.body);
        const result = await assetsService.createUploadSignature(getAuth(res).userId, body);
        res.status(200).json({
            data: result,
        });
    }),
    completeUpload: asyncHandler(async (req: Request, res: Response) => {
        const assetId = assetIdOf(req.params);
        const body = CompleteAssetBodySchema.parse(req.body);
        const actor = getAuth(res);
        if (body.library && actor.role !== 'ADMIN') throw new AppError('FORBIDDEN');
        const result = await assetsService.completeUpload(actor.userId, assetId, body);
        res.status(result.status).json(result.body);
    }),
    getAssets: asyncHandler(async (req: Request, res: Response) => {
        const userId = getAuth(res).userId;
        const query = ListAssetsQuerySchema.parse(req.query);
        const result = await assetsService.getAssets(userId, query);
        res.status(200).json(result);
    }),
    getAssetById: asyncHandler(async (req: Request, res: Response) => {
        const userId = getAuth(res).userId;
        const assetId = assetIdOf(req.params);
        const asset = await assetsService.getAsset(userId, assetId);
        res.status(200).json({ data: asset });
    }),
    updateAsset: asyncHandler(async (req: Request, res: Response) => {
        const userId = getAuth(res).userId;
        const assetId = assetIdOf(req.params);
        const body = UpdateAssetBodySchema.parse(req.body);
        const asset = await assetsService.updateAsset(userId, assetId, body);
        res.status(200).json({ data: asset });
    }),
    deleteAsset: asyncHandler(async (req: Request, res: Response) => {
        const userId = getAuth(res).userId;
        const assetId = assetIdOf(req.params);
        await assetsService.deleteAsset(userId, assetId);
        res.status(204).end();
    }),
    getAssetUsages: asyncHandler(async (req: Request, res: Response) => {
        const userId = getAuth(res).userId;
        const assetId = assetIdOf(req.params);
        const usages = await assetsService.getAssetUsages(userId, assetId);
        res.status(200).json({ data: usages });
    }),
    searchSketchfab: asyncHandler(async (req: Request, res: Response) => {
        const query = SketchfabSearchQuerySchema.parse(req.query);
        const controller = new AbortController();
        const cancel = () => {
            if (!res.writableEnded) controller.abort();
        };
        req.once('aborted', cancel);
        res.once('close', cancel);
        res.setHeader('Cache-Control', 'no-store');
        try {
            const result = await searchSketchfabModels(query, controller.signal);
            if (!controller.signal.aborted) res.json({ data: result });
        } catch (error) {
            if (!controller.signal.aborted) throw error;
        } finally {
            req.off('aborted', cancel);
            res.off('close', cancel);
        }
    }),
    importSketchfab: asyncHandler(async (req: Request, res: Response) => {
        const body = ImportSketchfabModelBodySchema.parse(req.body);
        const controller = new AbortController();
        const cancel = () => {
            if (!res.writableEnded) controller.abort();
        };
        req.once('aborted', cancel);
        res.once('close', cancel);
        res.setHeader('Cache-Control', 'no-store');
        try {
            const result = await importSketchfabModel(getAuth(res), body, controller.signal, {
                publishToLibrary: false,
            });
            if (!controller.signal.aborted) res.status(202).json({ data: result });
        } catch (error) {
            if (!controller.signal.aborted) throw error;
        } finally {
            req.off('aborted', cancel);
            res.off('close', cancel);
        }
    }),
};
export const assetCategoriesController = {
    getAssetCategories: asyncHandler(async (_req: Request, res: Response) => {
        const categories = await assetCategoriesService.getCategories();
        res.status(200).json({ data: categories });
    }),
};

// --- Helpers -----------------------------------------------------
function assetIdOf(params: { assetId?: string }): string {
    const parsed = IdSchema.safeParse(params.assetId);
    if (!parsed.success) throw new AppError('NOT_FOUND', 'Không tìm thấy tài nguyên.');
    return parsed.data;
}
