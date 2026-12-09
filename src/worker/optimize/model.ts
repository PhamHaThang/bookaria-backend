import {
    type Document,
    type JSONDocument,
    type Material,
    NodeIO,
    type Texture,
    type TextureInfo,
} from '@gltf-transform/core';
import { ALL_EXTENSIONS, EXTTextureWebP } from '@gltf-transform/extensions';
import { draco, simplify, unpartition, weld } from '@gltf-transform/functions';
import draco3d from 'draco3dgltf';
import { MeshoptDecoder, MeshoptSimplifier } from 'meshoptimizer';
import sharp, { type Sharp } from 'sharp';
import { JobError } from '../../modules/jobs/jobs.types';
import { ASSET_MAX_BYTES, MB, MODEL_MAX_DOWNLOAD_BYTES } from '../../schema';

// Số bytes tối đã của model sau khi tối ưu.
export const MAX_OUTPUT_MODEL_BYTES = MODEL_MAX_DOWNLOAD_BYTES;

// Số lượng tam giác mục tiêu sau khi tối ưu.
const TARGET_TRIANGLES = 50_000;

// Các định dạng texture được hỗ trợ.
const TEXTURE_SUPPORTED_FORMATS: readonly string[] = [
    'image/png',
    'image/jpeg',
    'image/webp',
] as const;

// 16 megapixel
const TEXTURE_MAX_PIXELS = 16_777_216;

// 1024px
const TEXTURE_MAX_DIMENSION = 1024;

// Ngưỡng phân loại kênh alpha cho vật liệu BLEND bị xuất nhầm (thường gặp ở GLB từ Sketchfab).
const ALPHA_TRANSPARENT_MAX = 15;
const ALPHA_OPAQUE_MIN = 245;
const ALPHA_CUTOUT_MAX_SEMI_RATIO = 0.15;

type TextureAlphaKind = 'OPAQUE' | 'MASK' | 'BLEND';

async function classifyTextureAlpha(texture: Texture): Promise<TextureAlphaKind> {
    const bytes = texture.getImage();
    if (!bytes) return 'OPAQUE';
    const image = sharp(Buffer.from(bytes), { limitInputPixels: TEXTURE_MAX_PIXELS });
    const metadata = await image.metadata();
    if (!metadata.hasAlpha) return 'OPAQUE';

    const alpha = await image.ensureAlpha().extractChannel(3).raw().toBuffer();
    if (!alpha.length) return 'OPAQUE';

    let transparent = 0;
    let semi = 0;
    for (let i = 0; i < alpha.length; i++) {
        const value = alpha[i] ?? 255;
        if (value <= ALPHA_TRANSPARENT_MAX) transparent++;
        else if (value < ALPHA_OPAQUE_MIN) semi++;
    }
    if (transparent === 0 && semi === 0) return 'OPAQUE';
    if (semi / alpha.length <= ALPHA_CUTOUT_MAX_SEMI_RATIO) return 'MASK';
    return 'BLEND';
}

function materialsWithVertexAlpha(doc: Document): Set<Material> {
    const result = new Set<Material>();
    for (const mesh of doc.getRoot().listMeshes()) {
        for (const primitive of mesh.listPrimitives()) {
            const material = primitive.getMaterial();
            const colors = primitive.getAttribute('COLOR_0');
            if (material && colors?.getType() === 'VEC4') {
                result.add(material);
            }
        }
    }
    return result;
}

function copyTextureInfo(src: TextureInfo | null, dst: TextureInfo | null): void {
    if (!src || !dst) return;
    dst.setTexCoord(src.getTexCoord());
    dst.setWrapS(src.getWrapS());
    dst.setWrapT(src.getWrapT());
    const mag = src.getMagFilter();
    if (mag !== null) dst.setMagFilter(mag);
    const min = src.getMinFilter();
    if (min !== null) dst.setMinFilter(min);
    const transform = src.getExtension('KHR_texture_transform');
    if (transform) dst.setExtension('KHR_texture_transform', transform);
}

async function mergeRgbAndAlphaTextures(
    emissiveTexture: Texture,
    alphaTexture: Texture,
): Promise<{ bytes: Uint8Array; mimeType: 'image/png' | 'image/webp' } | null> {
    const rgbBytes = emissiveTexture.getImage();
    const alphaBytes = alphaTexture.getImage();
    if (!rgbBytes || !alphaBytes) return null;

    const alphaMeta = await sharp(Buffer.from(alphaBytes), {
        limitInputPixels: TEXTURE_MAX_PIXELS,
    }).metadata();
    if (!alphaMeta.hasAlpha) return null;

    const rgbImage = sharp(Buffer.from(rgbBytes), { limitInputPixels: TEXTURE_MAX_PIXELS });
    const rgbMeta = await rgbImage.metadata();
    const width = rgbMeta.width;
    const height = rgbMeta.height;
    if (!width || !height) return null;

    const alphaRaw = await sharp(Buffer.from(alphaBytes), { limitInputPixels: TEXTURE_MAX_PIXELS })
        .ensureAlpha()
        .resize(width, height, { fit: 'fill' })
        .extractChannel(3)
        .raw()
        .toBuffer();

    // Bỏ qua ghép kênh nếu toàn bộ pixel alpha đều đặc hoàn toàn (tránh nhân đôi texture vô ích).
    let hasTransparency = false;
    for (let i = 0; i < alphaRaw.length; i++) {
        if ((alphaRaw[i] ?? 255) < 255) {
            hasTransparency = true;
            break;
        }
    }
    if (!hasTransparency) return null;

    const rgbRaw = await rgbImage.removeAlpha().toColorspace('srgb').raw().toBuffer();
    const pipeline = sharp(rgbRaw, { raw: { width, height, channels: 3 } }).joinChannel(alphaRaw, {
        raw: { width, height, channels: 1 },
    });
    const mimeType = emissiveTexture.getMimeType() === 'image/webp' ? 'image/webp' : 'image/png';
    const merged =
        mimeType === 'image/webp'
            ? await pipeline.webp({ lossless: true }).toBuffer()
            : await pipeline.png({ compressionLevel: 9 }).toBuffer();
    return { bytes: new Uint8Array(merged), mimeType };
}

function clamp01(value: number): number {
    return Math.min(1, Math.max(0, value));
}

/**
 * Chuẩn hoá các vật liệu chỉ tô màu qua `emissive` với `baseColor` đen (rất phổ biến trên Sketchfab):
 * - Với `KHR_materials_unlit`: Three.js dùng `MeshBasicMaterial` (bỏ qua hoàn toàn `emissiveTexture`/`emissiveFactor`),
 *   nên cần chuyển màu từ `emissive` sang `baseColor` (và ghép kênh alpha nếu `baseColorTexture` chỉ dùng để cắt viền).
 * - Với PBR thường có `emissiveTexture` + `baseColor` đen: đảm bảo `emissiveFactor` không bị `[0,0,0]`
 *   và tắt lóa nhựa khi không có map metallic/roughness hay normal.
 */
async function normalizeEmissiveMaterials(doc: Document, signal: AbortSignal): Promise<void> {
    const mergedCache = new Map<string, Texture>();
    const replacedTextures = new Set<Texture>();
    const allTextures = doc.getRoot().listTextures();

    for (const material of doc.getRoot().listMaterials()) {
        signal.throwIfAborted();
        const [r, g, b, a] = material.getBaseColorFactor();
        const isBlackBase = r <= 0.05 && g <= 0.05 && b <= 0.05;
        if (!isBlackBase) continue;

        const [er, eg, eb] = material.getEmissiveFactor();
        const hasEmissiveColor = er > 0.01 || eg > 0.01 || eb > 0.01;
        const emissiveTexture = material.getEmissiveTexture();
        if (!emissiveTexture && !hasEmissiveColor) continue;

        const isUnlit = Boolean(material.getExtension('KHR_materials_unlit'));
        const baseTexture = material.getBaseColorTexture();

        if (isUnlit) {
            const factor: [number, number, number] = hasEmissiveColor
                ? [clamp01(er), clamp01(eg), clamp01(eb)]
                : [1, 1, 1];
            const emissiveInfo = material.getEmissiveTextureInfo();
            if (emissiveTexture && baseTexture && baseTexture !== emissiveTexture) {
                const cacheKey = `${allTextures.indexOf(emissiveTexture)}:${allTextures.indexOf(baseTexture)}`;
                let merged = mergedCache.get(cacheKey);
                if (!merged) {
                    const result = await mergeRgbAndAlphaTextures(emissiveTexture, baseTexture);
                    if (result) {
                        merged = doc
                            .createTexture(`${emissiveTexture.getName() || 'emissive'}_rgba`)
                            .setMimeType(result.mimeType)
                            .setImage(result.bytes);
                        mergedCache.set(cacheKey, merged);
                    }
                }
                replacedTextures.add(baseTexture);
                if (merged) replacedTextures.add(emissiveTexture);
                material.setBaseColorTexture(merged ?? emissiveTexture);
                copyTextureInfo(emissiveInfo, material.getBaseColorTextureInfo());
            } else if (emissiveTexture) {
                material.setBaseColorTexture(emissiveTexture);
                copyTextureInfo(emissiveInfo, material.getBaseColorTextureInfo());
            }
            material.setBaseColorFactor([factor[0], factor[1], factor[2], a]);
            material.setEmissiveTexture(null);
            material.setEmissiveFactor([0, 0, 0]);
            material.setExtension('KHR_materials_emissive_strength', null);
            continue;
        }

        if (emissiveTexture) {
            if (!hasEmissiveColor) {
                material.setEmissiveFactor([1, 1, 1]);
            }
            if (
                !baseTexture &&
                !material.getMetallicRoughnessTexture() &&
                !material.getNormalTexture()
            ) {
                material.setMetallicFactor(0);
                material.setRoughnessFactor(1);
            }
        }
    }

    for (const texture of replacedTextures) {
        if (texture.listParents().length <= 1) {
            texture.dispose();
        }
    }
}

/**
 * Chuẩn hoá các vật liệu `BLEND` bị xuất nhầm (tắt `depthWrite` gây lỗi xuyên thấu/đảo lớp khi xoay 3D):
 * - Kết cấu đặc hoàn toàn → `OPAQUE`
 * - Kết cấu cắt viền (áo choàng rách, lá cây, tóc, cánh hoa) → `MASK` + `doubleSided`
 * - Vật liệu bán trong suốt thật (kính, nước, khói, opacity < 1, transmission, vertex alpha) → giữ `BLEND`.
 */
async function normalizeBlendMaterials(doc: Document, signal: AbortSignal): Promise<void> {
    const vertexAlphaMaterials = materialsWithVertexAlpha(doc);
    const cache = new Map<Texture, TextureAlphaKind>();

    for (const material of doc.getRoot().listMaterials()) {
        signal.throwIfAborted();
        if (material.getAlphaMode() !== 'BLEND') continue;
        if (material.getAlpha() < 0.99) continue;
        if (material.getExtension('KHR_materials_transmission')) continue;
        if (vertexAlphaMaterials.has(material)) continue;

        const baseTexture = material.getBaseColorTexture();
        if (!baseTexture) {
            material.setAlphaMode('OPAQUE');
            continue;
        }
        let kind = cache.get(baseTexture);
        if (!kind) {
            kind = await classifyTextureAlpha(baseTexture);
            cache.set(baseTexture, kind);
        }
        if (kind === 'OPAQUE') {
            material.setAlphaMode('OPAQUE');
        } else if (kind === 'MASK') {
            material.setAlphaMode('MASK');
            material.setAlphaCutoff(0.5);
            material.setDoubleSided(true);
        }
    }
}

function encodeTexture(processor: Sharp, mimeType: string) {
    return mimeType === 'image/webp'
        ? processor.webp({ lossless: true }).toBuffer()
        : mimeType === 'image/png'
          ? processor.png({ compressionLevel: 9 }).toBuffer()
          : processor.jpeg({ quality: 80 }).toBuffer();
}

/**
 * Tạo một NodeIO đã được đăng ký các extension và dependencies cần thiết để đọc/ghi file glTF.
 */
export async function modelIO() {
    await Promise.all([MeshoptDecoder.ready, MeshoptSimplifier.ready]);

    return new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({
        'draco3d.decoder': await draco3d.createDecoderModule(),
        'draco3d.encoder': await draco3d.createEncoderModule(),
        'meshopt.decoder': MeshoptDecoder,
    });
}

/**
 * Đếm số lượng tam giác trong một Document glTF.
 */
export function triangleCount(doc: Document): number {
    return doc
        .getRoot()
        .listMeshes()
        .reduce(
            (total, mesh) =>
                total +
                mesh.listPrimitives().reduce((sum, p) => {
                    const n = (p.getIndices() ?? p.getAttribute('POSITION'))?.getCount() ?? 0;
                    if (p.getMode() === 4) return sum + Math.floor(n / 3);
                    if (p.getMode() === 5 || p.getMode() === 6) return sum + Math.max(0, n - 2);
                    return sum;
                }, 0),
            0,
        );
}

/**
 * Tối ưu một model glTF đầu vào.
 */
export async function optimizeModel(input: Uint8Array, signal: AbortSignal) {
    signal.throwIfAborted();
    if (input.byteLength > ASSET_MAX_BYTES.MODEL) {
        throw new JobError(
            'MODEL_TOO_LARGE',
            `Mô hình đầu vào vượt quá ${ASSET_MAX_BYTES.MODEL / MB} MiB.`,
        );
    }
    const io = await modelIO();
    let doc: Document;
    try {
        // Kiểm tra xem file có phải là GLB hay không.
        const binary =
            input.length >= 4 &&
            new DataView(input.buffer, input.byteOffset, 4).getUint32(0, true) === 0x46546c67;

        // Đọc file glTF/GLB đầu vào.
        const jsonDoc: JSONDocument = binary
            ? await io.binaryToJSON(input)
            : { json: JSON.parse(Buffer.from(input).toString('utf8')), resources: {} };
        for (const r of [...(jsonDoc.json.buffers ?? []), ...(jsonDoc.json.images ?? [])]) {
            if (r.uri && !(r.uri in jsonDoc.resources) && !r.uri.startsWith('data:')) {
                throw new JobError(
                    'EXTERNAL_RESOURCE',
                    'Hãy xuất GLB có nhúng texture và dữ liệu.',
                );
            }
        }

        // Kiểm tra xem model có dùng extension chưa được hỗ trợ hay không.
        const supported = new Set(ALL_EXTENSIONS.map((ext) => ext.EXTENSION_NAME));
        if ((jsonDoc.json.extensionsUsed ?? []).some((name) => !supported.has(name))) {
            throw new JobError(
                'UNSUPPORTED_MODEL',
                'Mô hình dùng tiện ích glTF chưa được hỗ trợ. Hãy tắt tiện ích đó trong phần xuất tệp rồi xuất lại GLB.',
            );
        }

        // Kiểm tra độ phức tạp của model.
        const declaredBytes = (jsonDoc.json.buffers ?? []).reduce((n, b) => n + b.byteLength, 0);
        const elements = (jsonDoc.json.accessors ?? []).reduce((n, a) => n + a.count, 0);
        if (declaredBytes > 128 * 1024 * 1024 || elements > 4_000_000) {
            throw new JobError(
                'MODEL_COMPLEX',
                'Mô hình có quá nhiều dữ liệu. Hãy giảm số đa giác hoặc độ phân giải texture rồi xuất lại GLB.',
            );
        }

        // Đọc Document glTF.
        doc = await io.readJSON(jsonDoc);
    } catch (err) {
        if (err instanceof JobError) throw err;
        throw new JobError(
            'INVALID_MODEL',
            'Không đọc được mô hình. Hãy xuất lại GLB có nhúng texture.',
        );
    }

    signal.throwIfAborted();
    const root = doc.getRoot();
    const before = triangleCount(doc);
    if (!before) {
        throw new JobError('EMPTY_MODEL', 'Mô hình không có lưới 3D.');
    }
    // Kiểm tra animation của Model.
    const animations = root.listAnimations().map((a) => a.getName() ?? 'unnamed');
    if (animations.some((name) => !name) || new Set(animations).size !== animations.length) {
        throw new JobError(
            'ANIMATION_NAMES',
            'Hãy đặt tên khác nhau, không để trống cho các clip animation.',
        );
    }
    // Kiểm tra topology của Model.
    const primitives = root.listMeshes().flatMap((mesh) => mesh.listPrimitives());
    if (primitives.some((p) => p.getMode() !== 4)) {
        throw new JobError('UNSUPPORTED_TOPOLOGY', 'Hãy xuất mô hình dưới dạng lưới tam giác.');
    }

    // Kiểm tra xem model có dùng morph target hay không.
    const hasMorph = primitives.some((p) => p.listTargets().length > 0);

    // Giảm số lượng tam giác bằng weld + simplify nếu cần thiết.
    // weld(): gộp các vertex trùng nhau để giảm số lượng vertex.
    // simplify(): giảm số lượng tam giác bằng thuật toán meshoptimizer.
    if (before > TARGET_TRIANGLES && !hasMorph) {
        await doc.transform(
            weld(),
            simplify({
                simplifier: MeshoptSimplifier,
                ratio: TARGET_TRIANGLES / before,
                error: 0.001,
            }),
        );
    }
    signal.throwIfAborted();

    const retainedTextures: Texture[] = [];
    for (const texture of root.listTextures()) {
        const bytes = texture.getImage();
        if (!bytes) continue;
        // Kiểm tra định dạng texture.
        if (!TEXTURE_SUPPORTED_FORMATS.includes(texture.getMimeType())) {
            throw new JobError(
                'UNSUPPORTED_TEXTURE',
                'Hãy xuất texture của mô hình ở định dạng PNG, JPEG hoặc WebP.',
            );
        }
        try {
            const processor = sharp(Buffer.from(bytes), {
                limitInputPixels: TEXTURE_MAX_PIXELS,
            });
            const metadata = await processor.metadata();
            const mimeType = texture.getMimeType();
            if (mimeType !== `image/${metadata.format}` || !metadata.width || !metadata.height) {
                throw new Error('Texture format does not match its declared MIME type.');
            }
            if (
                metadata.width <= TEXTURE_MAX_DIMENSION &&
                metadata.height <= TEXTURE_MAX_DIMENSION
            ) {
                // Metadata alone does not detect a truncated image payload.
                await processor.stats();
                retainedTextures.push(texture);
            } else {
                const output = await encodeTexture(
                    processor.resize(TEXTURE_MAX_DIMENSION, TEXTURE_MAX_DIMENSION, {
                        fit: 'inside',
                        withoutEnlargement: true,
                    }),
                    mimeType,
                );
                texture.setImage(output);
            }
        } catch (error) {
            if (error instanceof Error && error.message === 'Input image exceeds pixel limit') {
                throw new JobError(
                    'TEXTURE_TOO_LARGE',
                    'Texture vượt giới hạn số điểm ảnh. Hãy giảm kích thước từng texture xuống 4096 × 4096 hoặc nhỏ hơn rồi xuất lại GLB.',
                );
            }
            throw new JobError(
                'INVALID_TEXTURE',
                'Không đọc được texture. Hãy kiểm tra ảnh texture và xuất lại GLB có nhúng ảnh PNG, JPEG hoặc WebP.',
            );
        }
        signal.throwIfAborted();
    }

    // Chuẩn hoá vật liệu unlit/emissive đen và alphaMode BLEND bị xuất nhầm trước khi nén và ghi GLB.
    await normalizeEmissiveMaterials(doc, signal);
    await normalizeBlendMaterials(doc, signal);

    // GLB output has no PNG/JPEG fallback, so WebP support must be declared as required.
    if (root.listTextures().some((texture) => texture.getMimeType() === 'image/webp')) {
        doc.createExtension(EXTTextureWebP).setRequired(true);
    }

    const after = triangleCount(doc);
    await doc.transform(unpartition(), draco());
    let output = await io.writeBinary(doc);
    signal.throwIfAborted();
    if (output.byteLength > MAX_OUTPUT_MODEL_BYTES) {
        // Keep the existing size limit usable for uploads with large, poorly compressed textures.
        let compressed = false;
        for (const texture of retainedTextures) {
            signal.throwIfAborted();
            const bytes = texture.getImage();
            if (!bytes) continue;
            const encoded = await encodeTexture(
                sharp(Buffer.from(bytes), {
                    limitInputPixels: TEXTURE_MAX_PIXELS,
                }),
                texture.getMimeType(),
            );
            if (encoded.byteLength < bytes.byteLength) {
                texture.setImage(encoded);
                compressed = true;
            }
        }
        if (compressed) output = await io.writeBinary(doc);
        signal.throwIfAborted();
    }
    if (output.byteLength > MAX_OUTPUT_MODEL_BYTES) {
        throw new JobError(
            'MODEL_TOO_LARGE',
            `Mô hình sau tối ưu vẫn vượt quá ${MAX_OUTPUT_MODEL_BYTES / MB} MiB. Hãy giảm texture hoặc chi tiết.`,
        );
    }
    const warnings: string[] = [];
    if (after < before) warnings.push('MESH_SIMPLIFIED');
    if (after > TARGET_TRIANGLES) warnings.push('TRIANGLES_ABOVE_TARGET');
    if (hasMorph && before > TARGET_TRIANGLES) warnings.push('MORPH_SIMPLIFICATION_SKIPPED');
    return {
        bytes: output,
        meta: {
            triangles: after,
            originalTriangles: before,
            animations,
            downloadBytes: output.byteLength,
            geometryCompression: 'draco',
            warnings,
        },
    };
}
