import { getAuth } from '../../middlewares';
import { GenerateModelBodySchema, IdSchema } from '../../schema';
import { asyncHandler } from '../../utils';
import {
    createModelGeneration,
    deleteModelGeneration,
    listModelGenerations,
} from './model-generation.service';

export const modelGenerationController = asyncHandler(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const userId = getAuth(res).userId;
    if (req.method === 'GET') {
        res.json({ data: await listModelGenerations(userId) });
        return;
    }
    if (req.method === 'DELETE') {
        const jobId = IdSchema.parse(req.params.jobId);
        await deleteModelGeneration(userId, jobId);
        res.status(204).end();
        return;
    }
    res.status(202).json({
        data: await createModelGeneration(userId, GenerateModelBodySchema.parse(req.body).inputId),
    });
});
