import { env } from '../../config/env';
import { pool } from '../../db';
import { getMediaStorage } from '../../lib/storage';
import type { AssetType } from '../../schema';
import {
    type AiChoiceAsset,
    type InteractionAiBody,
    InteractionAiResultSchema,
} from '../../schema/api/interaction-ai.schema';
import { pageWidthMm } from '../../schema/marker.schema';
import { PageSettingsSchema, SCENE_LIMITS } from '../../schema/scene.schema';
import { AppError, fieldError } from '../../utils/api-error';
import { parseAssetMeta } from '../assets/assets.meta';
import { assetsRepository } from '../assets/assets.repository';
import { pagesRepository } from '../pages/pages.repository';
import { type CapabilityAsset, proposeInteraction } from './generation';
import { completeInteraction } from './provider';
import { resolveVisionImages } from './vision';

// shortcut: limits are per API process; use a shared limiter before deploying multiple replicas.
const activeUsers = new Set<string>();
const ASSET_QUERY_STOPWORDS = new Set([
    'thêm',
    'xóa',
    'sửa',
    'đổi',
    'chỉnh',
    'tạo',
    'khi',
    'vào',
    'rời',
    'trang',
    'chạm',
    'nếu',
    'thì',
    'giữa',
    'trên',
    'dưới',
    'hiện',
    'ẩn',
    'phát',
    'dừng',
    'ngay',
    'giây',
    'phút',
    'của',
    'với',
    'cho',
    'một',
    'hai',
    'đối',
    'tượng',
    'luồng',
    'màu',
    'chữ',
    'kích',
    'thước',
    'vị',
    'trí',
    'xoay',
    'quay',
    'tròn',
    'vòng',
    'quanh',
    'chỗ',
    'mãi',
    'lặp',
    'hạn',
    'hiệu',
    'ứng',
    'chuyển',
    'động',
    'rung',
    'lắc',
    'nhảy',
    'bay',
    'trượt',
    'lăn',
    'rơi',
    'nảy',
    'nhún',
    'phóng',
    'thu',
    'nhỏ',
    'mờ',
    'rõ',
    'sáng',
    'tối',
    'trắng',
    'đen',
    'đỏ',
    'xanh',
    'vàng',
    'tự',
    'sau',
    'trước',
    'đồng',
    'thời',
    'nhanh',
    'chậm',
    'nhẹ',
    'mạnh',
    'liên',
    'tục',
    'đều',
    'mượt',
    'thật',
    'trục',
    'độ',
    'góc',
    'chiều',
    'ngược',
    'kim',
    'hồ',
    'và',
    'hoặc',
    'rồi',
    'xong',
    'theo',
    'như',
    'cùng',
    'bằng',
    'về',
    'từ',
    'tới',
    'đến',
    'trong',
    'ngoài',
    'bên',
    'cạnh',
    'lên',
    'xuống',
    'trái',
    'phải',
    'qua',
    'lại',
    'model',
    'mô',
    'hình',
    'ảnh',
    'video',
    'âm',
    'thanh',
    'thư',
    'viện',
    'giúp',
    'tôi',
    'bạn',
    'hãy',
    'đặt',
    'bật',
    'tắt',
    'sang',
    'thành',
    'này',
    'đó',
    'tất',
    'cả',
    'nữa',
    'tiếp',
    'cái',
    'chiếc',
    'nó',
    'ấy',
    'kia',
    'đây',
    'kìa',
    'hơn',
    'nhất',
    'rất',
    'quá',
    'lắm',
    'vừa',
    'hơi',
    'nhé',
    'nhỉ',
    'nào',
    'đi',
    'thế',
    'vậy',
]);

const EXPLICIT_LIBRARY_INTENT =
    /(?:^|[^\p{L}])(?:thêm|chèn|bổ\s+sung|gắn\s+thêm|đặt\s+thêm|tạo\s+thêm|thư\s+viện|chọn\s+mẫu|dùng\s+mẫu|mẫu\s+khác|tải\s+lên|nhạc\s+nền|thuyết\s+minh|lời\s+đọc|lồng\s+(?:tiếng|nhạc)|(?:đổi|thay)\s+(?:model|mô\s+hình|3d|ảnh|hình(?:\s+ảnh)?|video|âm\s+thanh|nhạc|mẫu|tài\s+nguyên)|sang\s+(?:model|mô\s+hình|ảnh|hình|video|âm\s+thanh|nhạc|mẫu)|(?:đặt|đưa)\s+[^\n,.?!]{1,40}\s+(?:lên|vào)\s+trang)(?:$|[^\p{L}])/iu;
const LIBRARY_CLARIFICATION_PROMPT =
    /(?:chọn\s+(?:một\s+)?(?:mẫu|tài\s+nguyên|model|mô\s+hình|hình\s+ảnh|ảnh|video|âm\s+thanh)|từ\s+thư\s+viện|thêm\s+(?:mẫu|model|mô\s+hình|ảnh|video|âm\s+thanh)|muốn\s+(?:thêm|chèn|dùng\s+mẫu|đổi\s+sang))/iu;

function stripWireReferences(text: string) {
    return text
        .replace(/\n?Tham chiếu tác giả chọn:\s*\[[^\n]*$/giu, ' ')
        .replace(/\{"id":[^}]+\}/g, ' ')
        .replace(/https?:\/\/\S+/giu, ' ');
}

function normalizeLookupText(value: string) {
    return value
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/đ/gi, 'd')
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .trim();
}

function matchesNamedEntity(term: string, names: string[]) {
    const normalizedTerm = normalizeLookupText(term);
    if (normalizedTerm.length < 2) return false;
    const termTokens = normalizedTerm.split(' ').filter(Boolean);
    return names.some((rawName) => {
        const normalizedName = normalizeLookupText(rawName);
        if (!normalizedName) return false;
        if (
            normalizedName === normalizedTerm ||
            normalizedName.includes(normalizedTerm) ||
            normalizedTerm.includes(normalizedName)
        ) {
            return true;
        }
        const nameTokens = normalizedName.split(' ').filter(Boolean);
        return termTokens.every((token) => nameTokens.includes(token));
    });
}

const NON_SELECTION_INTENT =
    /(?:^|[^\p{L}])(?:xoay|quay|chuyển\s+động|hiệu\s+ứng|di\s+chuyển|rung|lắc|nhảy|bay|lặp\s+vô\s+hạn|khi\s+(?:vào|rời|chạm)|(?:hiện|ẩn)\s+)/iu;

function hasAssetLibraryIntent(instruction: string, history?: InteractionAiBody['history']) {
    const cleanInstruction = stripWireReferences(instruction);
    if (EXPLICIT_LIBRARY_INTENT.test(cleanInstruction)) return true;
    if (NON_SELECTION_INTENT.test(cleanInstruction)) return false;
    const lastMessage = history?.at(-1);
    return Boolean(
        lastMessage?.role === 'assistant' && LIBRARY_CLARIFICATION_PROMPT.test(lastMessage.content),
    );
}

function extractAssetSearchTerms(instruction: string) {
    const cleaned = stripWireReferences(instruction);
    const words = cleaned
        .split(/[^\p{L}\p{N}-]+/u)
        .map((word) => word.trim().toLowerCase())
        .filter((word) => word.length >= 2 && !ASSET_QUERY_STOPWORDS.has(word));
    const terms: string[] = [];
    const seen = new Set<string>();
    const add = (term: string) => {
        if (term.length >= 2 && !seen.has(term)) {
            seen.add(term);
            terms.push(term);
        }
    };
    for (let i = 0; i < words.length - 1; i++) {
        add(`${words[i]} ${words[i + 1]}`);
    }
    for (const word of words) add(word);
    return terms.slice(0, 10);
}

function requestedAssetTypes(instruction: string): AssetType[] {
    const types: AssetType[] = [];
    if (/(?:mô hình|model|\b3d\b)/iu.test(instruction)) types.push('MODEL');
    if (/(?:hình ảnh|\bảnh\b|\bhình\b|image)/iu.test(instruction)) types.push('IMAGE');
    if (/(?:video|phim)/iu.test(instruction)) types.push('VIDEO');
    if (/(?:âm thanh|nhạc|lời đọc|giọng|audio)/iu.test(instruction)) types.push('AUDIO');
    return types;
}

function validHttpUrl(value: string | null | undefined): string | null {
    return typeof value === 'string' && /^https?:\/\//i.test(value.trim()) ? value.trim() : null;
}

function buildAssetPreview(
    id: string,
    row: {
        type: AssetType;
        name: string;
        thumbnail_url?: string | null;
        resource_type?: 'image' | 'video' | 'raw';
        original_public_id?: string;
        optimized_public_id?: string | null;
        format?: string;
    },
    storage: ReturnType<typeof getMediaStorage>,
): AiChoiceAsset {
    const publicId = row.optimized_public_id ?? row.original_public_id;
    const rawUrl =
        storage && row.resource_type && publicId
            ? storage.deliveryUrl({
                  resourceType: row.resource_type,
                  publicId,
                  ...(row.format ? { format: row.format } : {}),
              })
            : undefined;
    const url = validHttpUrl(rawUrl);
    return {
        id,
        type: row.type,
        name: row.name.slice(0, 150),
        thumbnailUrl: validHttpUrl(row.thumbnail_url),
        ...(url ? { url } : {}),
    };
}

function matchAssetForChoice(choice: string, candidates: AiChoiceAsset[]) {
    const clean = choice
        .trim()
        .replace(/^["“']|["”']$/gu, '')
        .toLowerCase();
    const typeHints: Record<string, AssetType> = {
        '(mô hình)': 'MODEL',
        '(ảnh)': 'IMAGE',
        '(video)': 'VIDEO',
        '(âm thanh)': 'AUDIO',
    };
    let hintedType: AssetType | undefined;
    let stripped = clean;
    for (const [suffix, type] of Object.entries(typeHints)) {
        if (clean.endsWith(suffix)) {
            hintedType = type;
            stripped = clean.slice(0, -suffix.length).trim();
            break;
        }
    }
    const exact = candidates.find(
        (asset) =>
            (!hintedType || asset.type === hintedType) &&
            asset.name.trim().toLowerCase() === stripped,
    );
    if (exact) return exact;
    const partial = candidates.filter((asset) => {
        if (hintedType && asset.type !== hintedType) return false;
        const name = asset.name.trim().toLowerCase();
        return name.length >= 2 && (stripped.includes(name) || name.includes(stripped));
    });
    return partial.length === 1 ? partial[0] : undefined;
}

export function resolveChoiceAssets(
    output: { status: string; message?: string | undefined; choices?: string[] | undefined },
    candidates: AiChoiceAsset[],
    options: { allowProseFallback?: boolean } = {},
): AiChoiceAsset[] | undefined {
    if (output.status !== 'needs_clarification' || !candidates.length) return undefined;
    const resolved: AiChoiceAsset[] = [];
    const seen = new Set<string>();
    const add = (asset: AiChoiceAsset, choice?: string) => {
        if (seen.has(asset.id.toLowerCase()) || resolved.length >= 12) return;
        seen.add(asset.id.toLowerCase());
        resolved.push(choice ? { ...asset, choice } : asset);
    };
    for (const rawChoice of output.choices ?? []) {
        const matched = matchAssetForChoice(rawChoice, candidates);
        if (matched) add(matched, rawChoice);
    }
    if (
        !resolved.length &&
        options.allowProseFallback &&
        !output.choices?.length &&
        output.message &&
        LIBRARY_CLARIFICATION_PROMPT.test(output.message)
    ) {
        const lowerMessage = output.message.toLowerCase();
        const byLength = [...candidates].sort((a, b) => b.name.length - a.name.length);
        for (const asset of byLength) {
            const name = asset.name.trim().toLowerCase();
            if (name.length >= 2 && lowerMessage.includes(name)) add(asset, asset.name);
        }
    }
    return resolved.length ? resolved : undefined;
}

async function checkPage(userId: string, pageId: string, revision: number) {
    const page = await pagesRepository.getPageById(pool, userId, pageId);
    if (!page)
        throw new AppError(
            'NOT_FOUND',
            'Không tìm thấy trang. Nếu đây là trang mới, hãy lưu sách trước khi dùng AI.',
        );
    if (page.revision !== revision)
        throw new AppError(
            'REVISION_CONFLICT',
            'Trang đã thay đổi trên máy chủ. Hãy tải lại trang rồi tạo đề xuất mới.',
            { currentRevision: page.revision },
        );
    return page;
}

export function resolveSketchfabFallbackQuery(input: {
    status: string;
    aiSketchfabQuery?: string | undefined;
    libraryIntent: boolean;
    assetTypes: readonly AssetType[];
    searchTerms: readonly string[];
    choiceAssets?: readonly AiChoiceAsset[] | undefined;
}): string | undefined {
    if (input.status !== 'needs_clarification' && input.status !== 'unsupported') {
        return undefined;
    }
    if (input.aiSketchfabQuery) return input.aiSketchfabQuery;
    const hasModelCandidate = Boolean(input.choiceAssets?.some((item) => item.type === 'MODEL'));
    const wantsModel = input.libraryIntent && input.assetTypes.includes('MODEL');
    if (wantsModel && !hasModelCandidate && input.searchTerms[0]) {
        return input.searchTerms[0].slice(0, 80);
    }
    return undefined;
}

type ContextAssetRow = {
    id: string;
    type: AssetType;
    name: string;
    meta: Record<string, unknown>;
    thumbnail_url?: string | null;
    resource_type?: 'image' | 'video' | 'raw';
    original_public_id?: string;
    optimized_public_id?: string | null;
    format?: string;
};

const MAX_CONTEXT_ASSETS = 24;
const RESERVED_DISCOVERY_SLOTS = 8;

/**
 * Prioritizes active scene assets, explicit editor references, and fresh search matches
 * ahead of unused page audio assets so background tracks never crowd out relevant assets.
 */
export function selectPromptContextAssets({
    sceneIds,
    explicitEditorIds,
    extraAudioIds,
    byId,
    discoveredAssets,
    libraryIntent,
    storage,
    maxAssets = MAX_CONTEXT_ASSETS,
}: {
    sceneIds: readonly string[];
    explicitEditorIds: readonly string[];
    extraAudioIds: readonly string[];
    byId: ReadonlyMap<string, ContextAssetRow>;
    discoveredAssets: readonly ContextAssetRow[];
    libraryIntent: boolean;
    storage: ReturnType<typeof getMediaStorage>;
    maxAssets?: number;
}) {
    const assets: CapabilityAsset[] = [];
    const candidateAssets: AiChoiceAsset[] = [];
    const included = new Set<string>();
    const addAsset = (id: string, row: ContextAssetRow, asCandidate: boolean) => {
        const key = id.toLowerCase();
        if (included.has(key)) return;
        included.add(key);
        const meta = parseAssetMeta(row.type, row.meta);
        assets.push({
            id,
            type: row.type,
            name: row.name.slice(0, 100),
            animations: row.type === 'MODEL' ? (meta.animations ?? []) : [],
        });
        if (asCandidate) {
            candidateAssets.push(buildAssetPreview(id, row, storage));
        }
    };

    for (const id of sceneIds) {
        const row = byId.get(id.toLowerCase());
        if (row) addAsset(id, row, libraryIntent);
    }

    const reservedDiscovery = libraryIntent
        ? Math.min(
              discoveredAssets.filter((asset) => !included.has(asset.id.toLowerCase())).length,
              RESERVED_DISCOVERY_SLOTS,
              Math.max(0, maxAssets - assets.length),
          )
        : 0;
    const explicitCap = Math.max(assets.length, maxAssets - reservedDiscovery);

    for (const id of explicitEditorIds) {
        if (assets.length >= explicitCap) break;
        const row = byId.get(id.toLowerCase());
        if (row) addAsset(id, row, true);
    }

    for (const asset of discoveredAssets) {
        if (assets.length >= maxAssets) break;
        addAsset(asset.id, asset, true);
    }

    for (const id of explicitEditorIds) {
        if (assets.length >= maxAssets) break;
        const row = byId.get(id.toLowerCase());
        if (row) addAsset(id, row, true);
    }

    for (const id of extraAudioIds) {
        if (assets.length >= maxAssets) break;
        const row = byId.get(id.toLowerCase());
        if (row) addAsset(id, row, libraryIntent);
    }

    return { assets, candidateAssets };
}

export async function createInteractionProposal(
    userId: string,
    pageId: string,
    body: InteractionAiBody,
    signal?: AbortSignal,
) {
    const page = await checkPage(userId, pageId, body.revision);
    if (
        body.editor?.selectedRuleId &&
        !body.scene.interactions.some((rule) => rule.id === body.editor?.selectedRuleId)
    )
        throw fieldError(
            'editor.selectedRuleId',
            'Luồng đã chọn không còn trên trang. Hãy chọn lại phạm vi.',
        );
    if (
        body.editor?.selectedObjectId &&
        !body.scene.objects.some((object) => object.id === body.editor?.selectedObjectId)
    )
        throw fieldError(
            'editor.selectedObjectId',
            'Đối tượng đã chọn không còn trên trang. Hãy chọn lại phạm vi.',
        );
    if (
        body.scene.interactions.length >= SCENE_LIMITS.maxRules &&
        !body.currentProposal &&
        !body.editor
    )
        throw fieldError('scene.interactions', 'Trang đã đạt giới hạn 50 luồng tương tác.');
    if (activeUsers.has(userId))
        throw new AppError(
            'RATE_LIMITED',
            'Bạn đang có một yêu cầu AI đang xử lý. Vui lòng chờ hoàn tất.',
            { retryAfterSeconds: 5 },
        );
    if (activeUsers.size >= env.AI_MAX_CONCURRENT_REQUESTS)
        throw new AppError('RATE_LIMITED', 'Hệ thống AI đang bận. Vui lòng thử lại sau.', {
            retryAfterSeconds: 10,
        });
    activeUsers.add(userId);
    try {
        const required = new Map<string, string | undefined>();
        const add = (id: string, type: string) => {
            if (required.has(id) && required.get(id) !== type)
                throw fieldError('scene.objects', 'Tài nguyên được dùng với loại không phù hợp.');
            required.set(id, type);
        };
        for (const object of body.scene.objects) {
            if ('assetId' in object)
                add(object.assetId, object.type === 'model' ? 'MODEL' : object.type.toUpperCase());
            if (
                'presentation' in object &&
                object.presentation?.kind === 'screen' &&
                object.presentation.imageAssetId
            )
                add(object.presentation.imageAssetId, 'IMAGE');
        }
        const effectivePageSettings =
            body.editor?.pageSettings ?? PageSettingsSchema.parse(page.settings);
        if (effectivePageSettings.backgroundAudioAssetId)
            add(effectivePageSettings.backgroundAudioAssetId, 'AUDIO');
        if (effectivePageSettings.narrationAssetId)
            add(effectivePageSettings.narrationAssetId, 'AUDIO');
        const sceneIds = [...required.keys()];
        const sceneAssetIds = new Set(sceneIds.map((id) => id.toLowerCase()));
        for (const id of body.audioAssetIds) add(id, 'AUDIO');
        for (const id of body.editor?.assetIds ?? [])
            if (!required.has(id)) required.set(id, undefined);
        const libraryIntent = Boolean(
            body.editor &&
                !body.editor.selectedRuleId &&
                hasAssetLibraryIntent(body.instruction, body.history),
        );
        const canSearchLibrary = Boolean(
            body.editor &&
                !body.editor.selectedRuleId &&
                (libraryIntent || !body.editor.selectedObjectId),
        );
        const rawSearchTerms = canSearchLibrary ? extractAssetSearchTerms(body.instruction) : [];
        const sceneObjectNames = body.scene.objects.flatMap((object) =>
            object.name ? [object.name] : [],
        );
        const searchTerms = libraryIntent
            ? rawSearchTerms
            : rawSearchTerms.filter((term) => !matchesNamedEntity(term, sceneObjectNames));
        const assetTypes = libraryIntent ? requestedAssetTypes(body.instruction) : [];
        const [availableAssets, rawDiscoveredAssets, pages, geometry] = await Promise.all([
            assetsRepository.readyAssetMetadata(pool, userId, [...required.keys()]),
            searchTerms.length || assetTypes.length
                ? assetsRepository.searchReadyAssetMetadata(
                      pool,
                      userId,
                      searchTerms,
                      12,
                      assetTypes,
                  )
                : [],
            body.editor ? pagesRepository.getPages(pool, page.book_id) : [],
            body.editor ? pagesRepository.getBookGeometry(pool, page.book_id) : undefined,
        ]);
        const scenePlacedAssetNames = body.scene.objects.flatMap((object) => {
            const names: string[] = object.name ? [object.name] : [];
            if ('assetId' in object) {
                const asset = availableAssets.find(
                    (row) => row.id.toLowerCase() === object.assetId.toLowerCase(),
                );
                if (asset) names.push(asset.name);
            }
            return names;
        });
        const discoveredAssets = libraryIntent
            ? rawDiscoveredAssets
            : rawDiscoveredAssets.filter(
                  (asset) =>
                      !rawSearchTerms.some(
                          (term) =>
                              matchesNamedEntity(term, [asset.name]) &&
                              matchesNamedEntity(term, scenePlacedAssetNames),
                      ),
              );
        const explicitEditorIds = body.editor?.assetIds ?? [];
        const byId = new Map(availableAssets.map((asset) => [asset.id.toLowerCase(), asset]));
        for (const [id, type] of required) {
            const asset = byId.get(id.toLowerCase());
            if (!asset || (type && asset.type !== type))
                throw fieldError(
                    'scene',
                    'Có tài nguyên không sẵn sàng hoặc bạn không có quyền sử dụng.',
                );
        }
        const storage = getMediaStorage();
        const explicitNonSceneIds = explicitEditorIds.filter(
            (id) => !sceneAssetIds.has(id.toLowerCase()),
        );
        const explicitNonSceneSet = new Set(explicitNonSceneIds.map((id) => id.toLowerCase()));
        const extraAudioIds = body.audioAssetIds.filter((id) => {
            const key = id.toLowerCase();
            return !sceneAssetIds.has(key) && !explicitNonSceneSet.has(key);
        });
        const { assets, candidateAssets } = selectPromptContextAssets({
            sceneIds,
            explicitEditorIds: explicitNonSceneIds,
            extraAudioIds,
            byId,
            discoveredAssets,
            libraryIntent,
            storage,
        });
        const visionImages = body.editor
            ? await resolveVisionImages({
                  instruction: body.instruction,
                  editor: body.editor,
                  pageImagePublicId: page.img_original_public_id,
                  storage: getMediaStorage(),
                  signal,
              })
            : [];
        const context = {
            scene: body.scene,
            assets,
            ...(visionImages.length ? { visionImages } : {}),
            ...(body.editor
                ? {
                      editor: {
                          variables: body.editor.variables,
                          pages: pages.map(({ id, title }, index) => ({
                              id,
                              pageNumber: index + 1,
                              title,
                              ...(id === pageId ? { current: true } : {}),
                          })),
                          hasMarker: page.marker_mode !== 'NONE',
                          pageSettings: effectivePageSettings,
                          pageTitle:
                              body.editor.pageTitle !== undefined
                                  ? body.editor.pageTitle
                                  : page.title,
                          ...(body.editor.objectBounds
                              ? { objectBounds: body.editor.objectBounds }
                              : {}),
                          ...(geometry
                              ? {
                                    pageWidthMm: pageWidthMm(
                                        geometry.page_format,
                                        Number(geometry.page_width_mm),
                                    ),
                                    ...(Number.isFinite(Number(geometry.page_aspect)) &&
                                    Number(geometry.page_aspect) > 0
                                        ? { pageAspect: Number(geometry.page_aspect) }
                                        : {}),
                                }
                              : {}),
                          selectedRuleId: body.editor.selectedRuleId,
                          selectedObjectId: body.editor.selectedObjectId,
                      },
                  }
                : {}),
        };
        const conversation =
            body.history || body.currentProposal || body.editor
                ? {
                      history: body.history,
                      currentProposal: body.currentProposal,
                      editor: body.editor,
                  }
                : undefined;
        signal?.throwIfAborted();
        const result = await proposeInteraction(
            completeInteraction,
            body.instruction,
            context,
            signal,
            conversation,
        );
        await checkPage(userId, pageId, body.revision);
        const choiceAssets =
            result.output.status === 'needs_clarification'
                ? resolveChoiceAssets(result.output, candidateAssets, {
                      allowProseFallback: libraryIntent,
                  })
                : undefined;
        const sketchfabQuery = resolveSketchfabFallbackQuery({
            status: result.output.status,
            aiSketchfabQuery:
                'sketchfabQuery' in result.output ? result.output.sketchfabQuery : undefined,
            libraryIntent,
            assetTypes,
            searchTerms,
            choiceAssets,
        });
        return InteractionAiResultSchema.parse({
            ...result.output,
            ...(choiceAssets ? { choiceAssets } : {}),
            ...(sketchfabQuery ? { sketchfabQuery } : {}),
            usage: result.usage,
            revision: body.revision,
        });
    } finally {
        activeUsers.delete(userId);
    }
}
