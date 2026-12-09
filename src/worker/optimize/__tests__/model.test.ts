import { Document, Format, NodeIO } from '@gltf-transform/core';
import {
    EXTTextureWebP,
    KHRMaterialsEmissiveStrength,
    KHRMaterialsUnlit,
    KHRTextureTransform,
} from '@gltf-transform/extensions';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { ASSET_MAX_BYTES, MODEL_MAX_DOWNLOAD_BYTES } from '../../../schema';
import { MAX_OUTPUT_MODEL_BYTES, modelIO, optimizeModel, triangleCount } from '../model';

function texturedModel(image: Uint8Array, mimeType = 'image/webp') {
    const doc = new Document();
    if (mimeType === 'image/webp') doc.createExtension(EXTTextureWebP).setRequired(true);
    const buffer = doc.createBuffer();
    const positions = doc
        .createAccessor()
        .setType('VEC3')
        .setArray(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]))
        .setBuffer(buffer);
    const uvs = doc
        .createAccessor()
        .setType('VEC2')
        .setArray(new Float32Array([0, 0, 1, 0, 0, 1]))
        .setBuffer(buffer);
    const texture = doc.createTexture('Color').setMimeType(mimeType).setImage(image);
    const material = doc.createMaterial().setBaseColorTexture(texture).setAlphaMode('BLEND');
    const primitive = doc
        .createPrimitive()
        .setAttribute('POSITION', positions)
        .setAttribute('TEXCOORD_0', uvs)
        .setMaterial(material);
    doc.createScene().addChild(doc.createNode().setMesh(doc.createMesh().addPrimitive(primitive)));
    return doc;
}

describe('optimizeModel', () => {
    it.each([
        { mapped: false, metallic: 1 },
        { mapped: false, metallic: 0 },
        { mapped: true, metallic: 1 },
    ])('preserves metalness $metallic with a PBR map: $mapped', async ({ mapped, metallic }) => {
        const image = await sharp({
            create: { width: 4, height: 4, channels: 3, background: 'brown' },
        })
            .png()
            .toBuffer();
        const doc = texturedModel(image, 'image/png');
        const material = doc.getRoot().listMaterials()[0];
        if (!material) throw new Error('Missing material');
        material.setMetallicFactor(metallic).setRoughnessFactor(0.9);
        if (mapped)
            material.setMetallicRoughnessTexture(
                doc.createTexture().setMimeType('image/png').setImage(image),
            );
        const io = await modelIO();
        const result = await optimizeModel(await io.writeBinary(doc), new AbortController().signal);
        const decoded = await io.readBinary(result.bytes);
        expect(decoded.getRoot().listMaterials()[0]?.getMetallicFactor()).toBe(metallic);
        expect(decoded.getRoot().listMaterials()[0]?.getRoughnessFactor()).toBe(0.9);
        expect(
            Buffer.from(decoded.getRoot().listTextures()[0]?.getImage() ?? []).equals(image),
        ).toBe(true);
        expect(result.meta.triangles).toBe(1);
    });
    it.each(['png', 'jpeg', 'webp'] as const)(
        'preserves encoded %s bytes when texture dimensions already fit',
        async (format) => {
            const pixels = Buffer.alloc(64 * 32 * 3);
            for (let i = 0; i < pixels.length; i++) pixels[i] = (i * 17 + Math.floor(i / 7)) % 256;
            const image = await sharp(pixels, { raw: { width: 64, height: 32, channels: 3 } })
                .toFormat(format, format === 'jpeg' ? { quality: 95 } : {})
                .toBuffer();
            const io = await modelIO();
            const output = await optimizeModel(
                await io.writeBinary(texturedModel(image, `image/${format}`)),
                new AbortController().signal,
            );
            const texture = (await io.readBinary(output.bytes)).getRoot().listTextures()[0];
            expect(Buffer.from(texture?.getImage() ?? []).equals(image)).toBe(true);
        },
    );
    it('accepts a valid source above 10 MiB and removes padding during optimization', async () => {
        const image = await sharp({
            create: { width: 2, height: 2, channels: 3, background: 'red' },
        })
            .png()
            .toBuffer();
        const original = Buffer.from(
            await new NodeIO().writeBinary(texturedModel(image, 'image/png')),
        );
        const oldLength = original.readUInt32LE(12);
        const padding = 11 * 1024 * 1024;
        const input = Buffer.alloc(original.length + padding, 0x20);
        original.copy(input, 0, 0, 20 + oldLength);
        original.copy(input, 20 + oldLength + padding, 20 + oldLength);
        input.writeUInt32LE(input.length, 8);
        input.writeUInt32LE(oldLength + padding, 12);
        const output = await optimizeModel(input, new AbortController().signal);
        expect(output.bytes.length).toBeLessThan(1024 * 1024);
        expect(triangleCount(await (await modelIO()).readBinary(output.bytes))).toBe(1);
    });
    it('compresses retained textures only when needed to meet the GLB download limit', async () => {
        const images: Buffer[] = [];
        for (const background of ['red', 'green', 'blue']) {
            images.push(
                await sharp({ create: { width: 1024, height: 1024, channels: 4, background } })
                    .png({ compressionLevel: 0 })
                    .toBuffer(),
            );
        }
        const first = images[0];
        if (!first) throw new Error('Missing image fixture');
        const doc = texturedModel(first, 'image/png');
        const material = doc.getRoot().listMaterials()[0];
        if (!material) throw new Error('Missing material fixture');
        material.setNormalTexture(
            doc
                .createTexture()
                .setMimeType('image/png')
                .setImage(images[1] ?? null),
        );
        material.setEmissiveTexture(
            doc
                .createTexture()
                .setMimeType('image/png')
                .setImage(images[2] ?? null),
        );
        const io = await modelIO();
        const input = await io.writeBinary(doc);
        expect(input.byteLength).toBeGreaterThan(MODEL_MAX_DOWNLOAD_BYTES);
        const output = await optimizeModel(input, new AbortController().signal);
        expect(output.bytes.byteLength).toBeLessThan(MODEL_MAX_DOWNLOAD_BYTES);
        const decoded = await io.readBinary(output.bytes);
        expect(triangleCount(decoded)).toBe(1);
        expect(decoded.getRoot().listTextures()).toHaveLength(3);
        for (const texture of decoded.getRoot().listTextures()) {
            expect(await sharp(Buffer.from(texture.getImage() ?? [])).metadata()).toMatchObject({
                width: 1024,
                height: 1024,
                format: 'png',
            });
        }
    });

    it('rejects source files above 50 MiB before parsing', async () => {
        await expect(
            optimizeModel(new Uint8Array(ASSET_MAX_BYTES.MODEL + 1), new AbortController().signal),
        ).rejects.toMatchObject({
            code: 'MODEL_TOO_LARGE',
            message: 'Mô hình đầu vào vượt quá 50 MiB.',
        });
    });

    it('allows a usable model between 5 and 10 MiB, but rejects output above 10 MiB', async () => {
        expect(MAX_OUTPUT_MODEL_BYTES).toBe(MODEL_MAX_DOWNLOAD_BYTES);
        const image = await sharp({
            create: { width: 2, height: 2, channels: 3, background: 'red' },
        })
            .png()
            .toBuffer();
        const io = new NodeIO();
        for (const size of [6, 11]) {
            const doc = texturedModel(image, 'image/png');
            doc.getRoot().setExtras({ note: 'x'.repeat(size * 1024 * 1024) });
            const input = await io.writeBinary(doc);
            if (size === 6) {
                const output = await optimizeModel(input, new AbortController().signal);
                expect(output.bytes.length).toBeGreaterThan(5 * 1024 * 1024);
                expect(output.bytes.length).toBeLessThanOrEqual(MODEL_MAX_DOWNLOAD_BYTES);
                expect(triangleCount(await (await modelIO()).readBinary(output.bytes))).toBe(1);
            } else {
                await expect(
                    optimizeModel(input, new AbortController().signal),
                ).rejects.toMatchObject({
                    code: 'MODEL_TOO_LARGE',
                    message: expect.stringContaining('10 MiB'),
                });
            }
        }
    });

    it('keeps a small model intact and writes readable Draco geometry', async () => {
        const doc = new Document();
        const buffer = doc.createBuffer();
        const positions = doc
            .createAccessor()
            .setType('VEC3')
            .setArray(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]))
            .setBuffer(buffer);
        const primitive = doc.createPrimitive().setAttribute('POSITION', positions);
        doc.createScene().addChild(
            doc.createNode().setMesh(doc.createMesh().addPrimitive(primitive)),
        );

        const input = await new NodeIO().writeBinary(doc);
        const output = await optimizeModel(input, new AbortController().signal);
        const decoded = await (await modelIO()).readBinary(output.bytes);

        expect(triangleCount(decoded)).toBe(1);
        expect(output.meta).toMatchObject({
            triangles: 1,
            originalTriangles: 1,
            geometryCompression: 'draco',
            warnings: [],
            downloadBytes: output.bytes.byteLength,
        });
    });

    it('preserves morph targets on a model above the simplification threshold', async () => {
        const side = 160; // 51,200 triangles.
        const positions = new Float32Array((side + 1) * (side + 1) * 3);
        const deltas = new Float32Array(positions.length);
        const indices = new Uint32Array(side * side * 6);
        for (let y = 0; y <= side; y++) {
            for (let x = 0; x <= side; x++) {
                const i = (y * (side + 1) + x) * 3;
                positions[i] = x / side;
                positions[i + 1] = y / side;
                deltas[i + 2] = 0.1;
            }
        }
        for (let y = 0; y < side; y++) {
            for (let x = 0; x < side; x++) {
                const vertex = y * (side + 1) + x;
                const i = (y * side + x) * 6;
                indices.set(
                    [
                        vertex,
                        vertex + 1,
                        vertex + side + 1,
                        vertex + 1,
                        vertex + side + 2,
                        vertex + side + 1,
                    ],
                    i,
                );
            }
        }

        const doc = new Document();
        const buffer = doc.createBuffer();
        const position = doc.createAccessor().setType('VEC3').setArray(positions).setBuffer(buffer);
        const morph = doc.createAccessor().setType('VEC3').setArray(deltas).setBuffer(buffer);
        const index = doc.createAccessor().setType('SCALAR').setArray(indices).setBuffer(buffer);
        const primitive = doc
            .createPrimitive()
            .setAttribute('POSITION', position)
            .setIndices(index)
            .addTarget(doc.createPrimitiveTarget().setAttribute('POSITION', morph));
        doc.createScene().addChild(
            doc.createNode().setMesh(doc.createMesh().addPrimitive(primitive)),
        );

        const input = await new NodeIO().writeBinary(doc);
        const output = await optimizeModel(input, new AbortController().signal);
        const decoded = await (await modelIO()).readBinary(output.bytes);

        expect(triangleCount(decoded)).toBe(side * side * 2);
        expect(decoded.getRoot().listMeshes()[0]?.listPrimitives()[0]?.listTargets()).toHaveLength(
            1,
        );
        expect(output.meta.warnings).toContain('MORPH_SIMPLIFICATION_SKIPPED');
    }, 30_000);

    it.each(['glb', 'gltf'])(
        'accepts embedded WebP in %s and preserves its pixels and alpha',
        async (format) => {
            const pixels = Buffer.alloc(32 * 16 * 4);
            for (let i = 0; i < pixels.length; i += 4) {
                pixels.set([35, 150, 220, i % 12 === 0 ? 90 : 255], i);
            }
            const image = await sharp(pixels, { raw: { width: 32, height: 16, channels: 4 } })
                .webp({ lossless: true })
                .toBuffer();
            const io = await modelIO();
            const doc = texturedModel(image);
            let input: Uint8Array;
            if (format === 'gltf') {
                const json = await io.writeJSON(doc, { format: Format.GLTF, basename: 'test' });
                for (const resource of [
                    ...(json.json.buffers || []),
                    ...(json.json.images || []),
                ]) {
                    if (resource.uri) {
                        const bytes = json.resources[resource.uri];
                        if (!bytes) throw new Error('Missing embedded resource');
                        const mime =
                            'mimeType' in resource ? resource.mimeType : 'application/octet-stream';
                        resource.uri = `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`;
                    }
                }
                input = Buffer.from(JSON.stringify(json.json));
            } else input = await io.writeBinary(doc);
            const output = await optimizeModel(input, new AbortController().signal);
            await expectWebP(output.bytes, image, io);
        },
    );

    it('resizes WebP within 1024 px while retaining its aspect ratio and transparency', async () => {
        const image = await sharp({
            create: {
                width: 2048,
                height: 1024,
                channels: 4,
                background: { r: 50, g: 100, b: 150, alpha: 0.5 },
            },
        })
            .webp({ lossless: true })
            .toBuffer();
        const io = await modelIO();
        const input = await io.writeBinary(texturedModel(image));
        const output = await optimizeModel(input, new AbortController().signal);
        const decoded = await io.readBinary(output.bytes);
        const texture = decoded.getRoot().listTextures()[0];
        if (!texture) throw new Error('Missing optimized texture');
        expect(texture.getMimeType()).toBe('image/webp');
        expect(
            await sharp(Buffer.from(texture.getImage() ?? new Uint8Array())).metadata(),
        ).toMatchObject({
            format: 'webp',
            width: 1024,
            height: 512,
            hasAlpha: true,
        });
    });

    it('rejects a WebP payload that cannot be decoded', async () => {
        const image = await sharp({
            create: {
                width: 32,
                height: 16,
                channels: 4,
                background: '#25809a80',
            },
        })
            .webp({ lossless: true })
            .toBuffer();
        // Keep the format/dimension headers readable, but corrupt the encoded pixels.
        image.fill(0xff, 25);
        const io = await modelIO();
        const input = await io.writeBinary(texturedModel(image));
        await expect(optimizeModel(input, new AbortController().signal)).rejects.toMatchObject({
            code: 'INVALID_TEXTURE',
        });
    });

    it('keeps the input pixel limit for WebP textures', async () => {
        const image = await sharp({
            create: {
                width: 5000,
                height: 4000,
                channels: 3,
                background: '#25809a',
            },
        })
            .webp({ lossless: true })
            .toBuffer();
        const io = await modelIO();
        const input = await io.writeBinary(texturedModel(image));
        await expect(optimizeModel(input, new AbortController().signal)).rejects.toMatchObject({
            code: 'TEXTURE_TOO_LARGE',
            message: expect.stringContaining('4096 × 4096'),
        });
    });

    it.each(['png', 'jpeg'] as const)(
        'continues accepting embedded %s textures',
        async (format) => {
            const image = await sharp({
                create: {
                    width: 16,
                    height: 16,
                    channels: 3,
                    background: '#25809a',
                },
            })
                .toFormat(format)
                .toBuffer();
            const io = await modelIO();
            const output = await optimizeModel(
                await io.writeBinary(texturedModel(image, `image/${format}`)),
                new AbortController().signal,
            );
            const texture = (await io.readBinary(output.bytes)).getRoot().listTextures()[0];
            if (!texture) throw new Error('Missing optimized texture');
            expect(texture.getMimeType()).toBe(`image/${format}`);
            expect(
                await sharp(Buffer.from(texture.getImage() ?? new Uint8Array())).metadata(),
            ).toMatchObject({
                format,
            });
        },
    );

    it('chuyển vật liệu BLEND có texture đặc hoàn toàn sang OPAQUE để tránh lỗi độ sâu', async () => {
        const opaquePng = await sharp({
            create: {
                width: 16,
                height: 16,
                channels: 4,
                background: { r: 200, g: 50, b: 50, alpha: 1 },
            },
        })
            .png()
            .toBuffer();
        const io = await modelIO();
        const output = await optimizeModel(
            await io.writeBinary(texturedModel(opaquePng, 'image/png')),
            new AbortController().signal,
        );
        const decoded = await io.readBinary(output.bytes);
        expect(decoded.getRoot().listMaterials()[0]?.getAlphaMode()).toBe('OPAQUE');
    });

    it('chuyển vật liệu BLEND dạng cắt viền (cutout) sang MASK + doubleSided', async () => {
        const pixels = Buffer.alloc(16 * 16 * 4);
        for (let i = 0; i < 16 * 16; i++) {
            const alpha = i < 128 ? 255 : 0;
            pixels.set([180, 20, 20, alpha], i * 4);
        }
        const cutoutPng = await sharp(pixels, { raw: { width: 16, height: 16, channels: 4 } })
            .png()
            .toBuffer();
        const io = await modelIO();
        const output = await optimizeModel(
            await io.writeBinary(texturedModel(cutoutPng, 'image/png')),
            new AbortController().signal,
        );
        const decoded = await io.readBinary(output.bytes);
        const mat = decoded.getRoot().listMaterials()[0];
        expect(mat?.getAlphaMode()).toBe('MASK');
        expect(mat?.getAlphaCutoff()).toBeCloseTo(0.5, 4);
        expect(mat?.getDoubleSided()).toBe(true);
    });

    it('giữ nguyên BLEND cho vật liệu bán trong suốt thật hoặc có vertex alpha', async () => {
        const glassPng = await sharp({
            create: {
                width: 16,
                height: 16,
                channels: 4,
                background: { r: 100, g: 180, b: 255, alpha: 0.4 },
            },
        })
            .png()
            .toBuffer();
        const io = await modelIO();
        const glassOut = await optimizeModel(
            await io.writeBinary(texturedModel(glassPng, 'image/png')),
            new AbortController().signal,
        );
        const decodedGlass = await io.readBinary(glassOut.bytes);
        expect(decodedGlass.getRoot().listMaterials()[0]?.getAlphaMode()).toBe('BLEND');

        const opaquePng = await sharp({
            create: { width: 8, height: 8, channels: 3, background: 'blue' },
        })
            .png()
            .toBuffer();
        const vertexAlphaDoc = texturedModel(opaquePng, 'image/png');
        const prim = vertexAlphaDoc.getRoot().listMeshes()[0]?.listPrimitives()[0];
        const buffer = vertexAlphaDoc.getRoot().listBuffers()[0];
        if (!prim || !buffer) throw new Error('Missing primitive');
        prim.setAttribute(
            'COLOR_0',
            vertexAlphaDoc
                .createAccessor()
                .setType('VEC4')
                .setArray(new Float32Array([1, 1, 1, 0.5, 1, 1, 1, 0.5, 1, 1, 1, 0.5]))
                .setBuffer(buffer),
        );
        const vertexOut = await optimizeModel(
            await io.writeBinary(vertexAlphaDoc),
            new AbortController().signal,
        );
        const decodedVertex = await io.readBinary(vertexOut.bytes);
        expect(decodedVertex.getRoot().listMaterials()[0]?.getAlphaMode()).toBe('BLEND');
    });

    it('chuyển emissiveTexture sang baseColor cho vật liệu KHR_materials_unlit có baseColor đen và giữ UV transform', async () => {
        const colorPng = await sharp({
            create: { width: 8, height: 8, channels: 3, background: { r: 220, g: 120, b: 255 } },
        })
            .png()
            .toBuffer();
        const doc = new Document();
        const unlitExt = doc.createExtension(KHRMaterialsUnlit);
        const strengthExt = doc.createExtension(KHRMaterialsEmissiveStrength);
        const transformExt = doc.createExtension(KHRTextureTransform);
        const buffer = doc.createBuffer();
        const positions = doc
            .createAccessor()
            .setType('VEC3')
            .setArray(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]))
            .setBuffer(buffer);
        const uvs = doc
            .createAccessor()
            .setType('VEC2')
            .setArray(new Float32Array([0, 0, 1, 0, 0, 1]))
            .setBuffer(buffer);
        const emissiveTex = doc
            .createTexture('Emissive')
            .setMimeType('image/png')
            .setImage(colorPng);
        const mat = doc
            .createMaterial('unlit-emissive')
            .setBaseColorFactor([0, 0, 0, 0.55])
            .setEmissiveFactor([1, 0.8, 0.9])
            .setEmissiveTexture(emissiveTex)
            .setAlphaMode('BLEND')
            .setExtension('KHR_materials_unlit', unlitExt.createUnlit())
            .setExtension(
                'KHR_materials_emissive_strength',
                strengthExt.createEmissiveStrength().setEmissiveStrength(2),
            );
        mat.getEmissiveTextureInfo()?.setExtension(
            'KHR_texture_transform',
            transformExt.createTransform().setScale([2, 2]).setOffset([0.25, 0.5]),
        );
        const prim = doc
            .createPrimitive()
            .setAttribute('POSITION', positions)
            .setAttribute('TEXCOORD_0', uvs)
            .setMaterial(mat);
        doc.createScene().addChild(doc.createNode().setMesh(doc.createMesh().addPrimitive(prim)));

        const io = await modelIO();
        const output = await optimizeModel(await io.writeBinary(doc), new AbortController().signal);
        const decoded = await io.readBinary(output.bytes);
        const outMat = decoded.getRoot().listMaterials()[0];
        expect(outMat?.getExtension('KHR_materials_unlit')).toBeTruthy();
        expect(outMat?.getExtension('KHR_materials_emissive_strength')).toBeNull();
        expect(outMat?.getBaseColorTexture()).toBeTruthy();
        expect(outMat?.getEmissiveTexture()).toBeNull();
        expect(outMat?.getEmissiveFactor()).toEqual([0, 0, 0]);
        expect(outMat?.getBaseColorFactor().map((n) => Number(n.toFixed(2)))).toEqual([
            1, 0.8, 0.9, 0.55,
        ]);
        expect(outMat?.getAlphaMode()).toBe('BLEND');
        const uvTransform = outMat
            ?.getBaseColorTextureInfo()
            ?.getExtension('KHR_texture_transform') as {
            getScale(): [number, number];
            getOffset(): [number, number];
        } | null;
        expect(uvTransform?.getScale()).toEqual([2, 2]);
        expect(uvTransform?.getOffset()).toEqual([0.25, 0.5]);
    });

    it('ghép RGB từ emissiveTexture và alpha từ baseColorTexture cho vật liệu unlit cutout', async () => {
        const rgbPng = await sharp({
            create: { width: 16, height: 16, channels: 3, background: { r: 210, g: 90, b: 180 } },
        })
            .png()
            .toBuffer();
        const alphaPixels = Buffer.alloc(16 * 16 * 4);
        for (let i = 0; i < 16 * 16; i++) {
            alphaPixels.set([0, 0, 0, i < 128 ? 255 : 0], i * 4);
        }
        const maskPng = await sharp(alphaPixels, { raw: { width: 16, height: 16, channels: 4 } })
            .png()
            .toBuffer();

        const doc = texturedModel(maskPng, 'image/png');
        const unlitExt = doc.createExtension(KHRMaterialsUnlit);
        const mat = doc.getRoot().listMaterials()[0];
        if (!mat) throw new Error('Missing material');
        const emissiveTex = doc
            .createTexture('BodyColor')
            .setMimeType('image/png')
            .setImage(rgbPng);
        mat.setBaseColorFactor([0, 0, 0, 1])
            .setEmissiveFactor([1, 1, 1])
            .setEmissiveTexture(emissiveTex)
            .setExtension('KHR_materials_unlit', unlitExt.createUnlit());

        const io = await modelIO();
        const output = await optimizeModel(await io.writeBinary(doc), new AbortController().signal);
        const decoded = await io.readBinary(output.bytes);
        const outMat = decoded.getRoot().listMaterials()[0];
        expect(outMat?.getAlphaMode()).toBe('MASK');
        expect(outMat?.getDoubleSided()).toBe(true);
        expect(outMat?.getEmissiveTexture()).toBeNull();
        // Cả 2 texture cũ không còn ai dùng nên được giải phóng, chỉ còn 1 texture RGBA đã ghép.
        expect(decoded.getRoot().listTextures()).toHaveLength(1);
        const mergedBytes = outMat?.getBaseColorTexture()?.getImage();
        expect(mergedBytes).toBeTruthy();
        const rawMerged = await sharp(Buffer.from(mergedBytes ?? []))
            .raw()
            .toBuffer();
        // Pixel đầu: RGB của emissive + alpha 255; pixel cuối: RGB của emissive + alpha 0.
        expect([rawMerged[0], rawMerged[1], rawMerged[2], rawMerged[3]]).toEqual([
            210, 90, 180, 255,
        ]);
        const last = (16 * 16 - 1) * 4;
        expect([
            rawMerged[last],
            rawMerged[last + 1],
            rawMerged[last + 2],
            rawMerged[last + 3],
        ]).toEqual([210, 90, 180, 0]);
    });

    it('tái sử dụng emissiveTexture mà không ghép khi baseColorTexture có alpha đặc 100%', async () => {
        const rgbPng = await sharp({
            create: { width: 8, height: 8, channels: 3, background: { r: 60, g: 180, b: 90 } },
        })
            .png()
            .toBuffer();
        const opaqueRgba = await sharp({
            create: {
                width: 8,
                height: 8,
                channels: 4,
                background: { r: 0, g: 0, b: 0, alpha: 1 },
            },
        })
            .png()
            .toBuffer();

        const doc = texturedModel(opaqueRgba, 'image/png');
        const unlitExt = doc.createExtension(KHRMaterialsUnlit);
        const mat = doc.getRoot().listMaterials()[0];
        if (!mat) throw new Error('Missing material');
        const emissiveTex = doc.createTexture('Color').setMimeType('image/png').setImage(rgbPng);
        mat.setBaseColorFactor([0, 0, 0, 1])
            .setEmissiveFactor([1, 1, 1])
            .setEmissiveTexture(emissiveTex)
            .setExtension('KHR_materials_unlit', unlitExt.createUnlit());

        const io = await modelIO();
        const output = await optimizeModel(await io.writeBinary(doc), new AbortController().signal);
        const decoded = await io.readBinary(output.bytes);
        expect(decoded.getRoot().listTextures()).toHaveLength(1);
        expect(
            Buffer.from(decoded.getRoot().listTextures()[0]?.getImage() ?? []).equals(rgbPng),
        ).toBe(true);
        expect(decoded.getRoot().listMaterials()[0]?.getAlphaMode()).toBe('OPAQUE');
    });

    it('sửa PBR baseColor đen có emissiveTexture nhưng emissiveFactor [0,0,0] và giữ nguyên PBR thường', async () => {
        const texPng = await sharp({
            create: { width: 8, height: 8, channels: 3, background: { r: 240, g: 200, b: 40 } },
        })
            .png()
            .toBuffer();
        const doc = new Document();
        const buffer = doc.createBuffer();
        const positions = doc
            .createAccessor()
            .setType('VEC3')
            .setArray(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]))
            .setBuffer(buffer);
        const uvs = doc
            .createAccessor()
            .setType('VEC2')
            .setArray(new Float32Array([0, 0, 1, 0, 0, 1]))
            .setBuffer(buffer);
        const tex = doc.createTexture('Glow').setMimeType('image/png').setImage(texPng);
        const brokenMat = doc
            .createMaterial('broken-pbr-emissive')
            .setBaseColorFactor([0, 0, 0, 1])
            .setEmissiveFactor([0, 0, 0])
            .setEmissiveTexture(tex)
            .setMetallicFactor(0.9)
            .setRoughnessFactor(0.2);
        const normalMat = doc
            .createMaterial('normal-pbr')
            .setBaseColorFactor([1, 1, 1, 1])
            .setBaseColorTexture(tex)
            .setEmissiveFactor([0.2, 0.2, 0.2])
            .setEmissiveTexture(tex)
            .setMetallicFactor(0.8)
            .setRoughnessFactor(0.3);

        const mesh = doc
            .createMesh()
            .addPrimitive(
                doc
                    .createPrimitive()
                    .setAttribute('POSITION', positions)
                    .setAttribute('TEXCOORD_0', uvs)
                    .setMaterial(brokenMat),
            )
            .addPrimitive(
                doc
                    .createPrimitive()
                    .setAttribute('POSITION', positions)
                    .setAttribute('TEXCOORD_0', uvs)
                    .setMaterial(normalMat),
            );
        doc.createScene().addChild(doc.createNode().setMesh(mesh));

        const io = await modelIO();
        const output = await optimizeModel(await io.writeBinary(doc), new AbortController().signal);
        const decoded = await io.readBinary(output.bytes);
        const [outBroken, outNormal] = decoded.getRoot().listMaterials();
        expect(outBroken?.getEmissiveFactor()).toEqual([1, 1, 1]);
        expect(outBroken?.getMetallicFactor()).toBe(0);
        expect(outBroken?.getRoughnessFactor()).toBe(1);
        expect(outNormal?.getEmissiveFactor().map((n) => Number(n.toFixed(1)))).toEqual([
            0.2, 0.2, 0.2,
        ]);
        expect(outNormal?.getMetallicFactor()).toBeCloseTo(0.8, 3);
        expect(outNormal?.getRoughnessFactor()).toBeCloseTo(0.3, 3);
    });
});

async function expectWebP(bytes: Uint8Array, original: Uint8Array, io: NodeIO) {
    const json = (await io.binaryToJSON(bytes)).json;
    expect(json.extensionsUsed).toContain('EXT_texture_webp');
    expect(json.extensionsRequired).toContain('EXT_texture_webp');
    expect(json.textures?.[0]?.extensions?.EXT_texture_webp).toEqual({ source: 0 });
    const decoded = await io.readBinary(bytes);
    const texture = decoded.getRoot().listTextures()[0];
    if (!texture) throw new Error('Missing optimized WebP texture');
    expect(texture.getMimeType()).toBe('image/webp');
    const image = Buffer.from(texture.getImage() ?? new Uint8Array());
    expect(await sharp(image).metadata()).toMatchObject({
        format: 'webp',
        width: 32,
        height: 16,
        hasAlpha: true,
    });
    expect(await sharp(image).ensureAlpha().raw().toBuffer()).toEqual(
        await sharp(Buffer.from(original)).ensureAlpha().raw().toBuffer(),
    );
    expect(decoded.getRoot().listMaterials()[0]?.getBaseColorTexture()).toBe(texture);
    expect(triangleCount(decoded)).toBe(1);
}
