import fontkit from '@pdf-lib/fontkit';
import { PDFDocument, type PDFFont, type PDFImage, type PDFPage, rgb } from 'pdf-lib';
import QRCode from 'qrcode';
import sharp from 'sharp';
import { JobError } from '../../modules/jobs/jobs.types';
import type { PrintFile, PrintSource } from '../../modules/print/print.source';
import { layoutMarkerStickerSheets, MARKER_STICKER_SHEET, type PrintPdfBody } from '../../schema';

import { coverQrRect, markerRect, mm, qrRect, type Rect, validatePrintLayout } from './layout';
import { MAX_IMAGE_BYTES, MAX_PDF_BYTES } from './storage';

export interface RenderInput {
    source: PrintSource;
    request: PrintPdfBody;
    versionNo: number;
    url: string;
    fontBytes: Uint8Array;
    signal: AbortSignal;
    download: (file: PrintFile, signal: AbortSignal) => Promise<Buffer>;
    progress?: (percent: number) => Promise<void>;
}
/** Coordinates in the drawing helpers are millimetres, with a PDF bottom-left origin. */
export async function renderPrintPdf(input: RenderInput): Promise<Buffer> {
    const { source, request, signal } = input;
    validatePrintLayout(source, request);
    signal.throwIfAborted();
    const doc = await PDFDocument.create();
    doc.registerFontkit(fontkit);
    const font = await doc.embedFont(input.fontBytes, { subset: true });
    const supportedCharacters = new Set(font.getCharacterSet());
    doc.setTitle(`${source.title} - ${request.kind} - v${input.versionNo}`);
    doc.setCreator('Bookaria WK-07');
    doc.setSubject('Print at Actual size / 100%. Do not fit to page.');
    const black = rgb(0.08, 0.1, 0.12),
        grey = rgb(0.35, 0.38, 0.42);
    function text(page: PDFPage, value: string, x: number, y: number, size = 10, color = black) {
        for (const character of value.normalize('NFC'))
            if (!supportedCharacters.has(character.codePointAt(0) as number))
                throw new JobError(
                    'PRINT_FONT_GLYPH',
                    'Tiêu đề có ký tự ngoài font in; dùng ký tự được Noto Sans hỗ trợ.',
                );
        page.drawText(value.normalize('NFC'), { x: mm(x), y: mm(y), size, font, color });
    }
    function rect(page: PDFPage, box: Rect, color = rgb(1, 1, 1)) {
        page.drawRectangle({
            x: mm(box.x),
            y: mm(box.y),
            width: mm(box.width),
            height: mm(box.height),
            color,
        });
    }
    function line(page: PDFPage, x1: number, y1: number, x2: number, y2: number) {
        page.drawLine({
            start: { x: mm(x1), y: mm(y1) },
            end: { x: mm(x2), y: mm(y2) },
            thickness: 0.35,
            color: grey,
        });
    }
    function qr(page: PDFPage, box: Rect) {
        const matrix = QRCode.create(input.url, { errorCorrectionLevel: 'M' }).modules;
        const unit = box.width / (matrix.size + 8);
        if (unit < 0.3)
            throw new JobError(
                'PRINT_QR_DENSITY',
                'URL quá dài để in QR rõ nét ở cỡ 30 mm; dùng domain ngắn hơn.',
            );
        rect(page, box);
        for (let y = 0; y < matrix.size; y++)
            for (let x = 0; x < matrix.size; x++)
                if (matrix.get(y, x))
                    rect(
                        page,
                        {
                            x: box.x + (x + 4) * unit,
                            y: box.y + box.height - (y + 5) * unit,
                            width: unit,
                            height: unit,
                        },
                        rgb(0, 0, 0),
                    );
    }
    const hasMarks = request.cropMarks || request.bleedMm > 0;
    function sheet(width = source.widthMm, height = source.heightMm) {
        const offset = hasMarks ? request.bleedMm + 4 : 0,
            page = doc.addPage([mm(width + 2 * offset), mm(height + 2 * offset)]);
        page.setTrimBox(mm(offset), mm(offset), mm(width), mm(height));
        if (hasMarks) {
            page.setBleedBox(
                mm(4),
                mm(4),
                mm(width + 2 * request.bleedMm),
                mm(height + 2 * request.bleedMm),
            );
            for (const x of [offset, offset + width]) {
                line(page, x, 1, x, 3);
                line(page, x, height + 2 * offset - 3, x, height + 2 * offset - 1);
            }
            for (const y of [offset, offset + height]) {
                line(page, 1, y, 3, y);
                line(page, width + 2 * offset - 3, y, width + 2 * offset - 1, y);
            }
        }
        return { page, offset };
    }
    let total = 0;
    type PrintImage = { bytes: Buffer; format: 'jpg' | 'png'; width: number; height: number };
    const cache = new Map<string, Promise<PrintImage>>();
    async function image(file: PrintFile) {
        const key = JSON.stringify(file);
        let pending = cache.get(key);
        if (!pending) {
            pending = (async (): Promise<PrintImage> => {
                signal.throwIfAborted();
                const bytes = await input.download(file, signal);
                total += bytes.length;
                if (bytes.length > MAX_IMAGE_BYTES || total > 100 * 1024 * 1024)
                    throw new JobError(
                        'PRINT_INPUT_SIZE',
                        'Giới hạn ảnh: 20 MiB/file, 100 MiB/job.',
                    );
                try {
                    const processor = sharp(bytes, {
                        limitInputPixels: 40_000_000,
                        animated: false,
                    });
                    const metadata = await processor.metadata();
                    // Canonical page JPEGs can be embedded unchanged: converting them to PNG
                    // expands the PDF and discards the benefit of the original JPEG compression.
                    if (
                        metadata.format === 'jpeg' &&
                        (metadata.orientation ?? 1) === 1 &&
                        metadata.space === 'srgb'
                    ) {
                        // Validate the scan data as well as its header before keeping the original bytes.
                        await processor.clone().stats();
                        return {
                            bytes,
                            format: 'jpg',
                            width: metadata.width,
                            height: metadata.height,
                        };
                    }
                    const normalized = processor.rotate().flatten({ background: '#fff' });
                    const format = metadata.format === 'jpeg' ? 'jpg' : 'png';
                    const { data, info } = await (format === 'jpg'
                        ? normalized
                              .toColourspace('srgb')
                              .jpeg({ quality: 94, chromaSubsampling: '4:4:4' })
                        : normalized.png()
                    ).toBuffer({ resolveWithObject: true });
                    if (data.length > MAX_IMAGE_BYTES)
                        throw new JobError('PRINT_IMAGE_SIZE', 'Ảnh sau chuẩn hóa vượt 20 MiB.');
                    return { bytes: data, format, width: info.width, height: info.height };
                } catch (error) {
                    if (error instanceof JobError) throw error;
                    throw new JobError(
                        'PRINT_IMAGE_DECODE',
                        'Ảnh không hợp lệ hoặc vượt giới hạn pixel.',
                    );
                }
            })();
            cache.set(key, pending);
        }
        return pending;
    }
    const embeddedImages = new Map<string, Promise<PDFImage>>();
    function embedImage(key: string, bytes: Buffer, format: 'jpg' | 'png') {
        let embedded = embeddedImages.get(key);
        if (!embedded) {
            embedded = format === 'jpg' ? doc.embedJpg(bytes) : doc.embedPng(bytes);
            embeddedImages.set(key, embedded);
        }
        return embedded;
    }
    const printMarkers = new Map<string, Promise<Buffer>>();
    async function drawImage(page: PDFPage, file: PrintFile, box: Rect, square = false) {
        const value = await image(file);
        if (
            Math.abs(value.height / value.width - box.height / box.width) >
            0.01 * (box.height / box.width)
        )
            throw new JobError(
                'PRINT_IMAGE_ASPECT',
                square
                    ? 'Ảnh marker phải vuông.'
                    : 'Tỷ lệ ảnh trang không khớp khổ sách; không tự crop hoặc kéo méo ảnh nhận diện.',
            );
        let bytes = value.bytes;
        let format = value.format;
        let imageKey = JSON.stringify(file);
        if (square) {
            // Keep the physical size unchanged; 300 dpi avoids embedding oversized source artwork.
            const pixels = Math.ceil((box.width / 25.4) * 300);
            const key = `${JSON.stringify(file)}:${pixels}`;
            let pending = printMarkers.get(key);
            if (!pending) {
                pending = sharp(value.bytes)
                    .resize({ width: pixels, withoutEnlargement: true })
                    .png({ compressionLevel: 9, adaptiveFiltering: true })
                    .toBuffer();
                printMarkers.set(key, pending);
            }
            bytes = await pending;
            format = 'png';
            imageKey = key;
        }
        const embedded = await embedImage(imageKey, bytes, format);
        page.drawImage(embedded, {
            x: mm(box.x),
            y: mm(box.y),
            width: mm(box.width),
            height: mm(box.height),
        });
    }
    if (request.kind === 'PRINT') {
        const PREFETCH_AHEAD = 4;
        const prefetchPage = (p: PrintSource['pages'][number]) => {
            void image(p.image).catch(() => {});
            if (p.marker.mode === 'BOOKARIA_MARKER') void image(p.marker.image).catch(() => {});
        };
        const { page: cover, offset: o } = sheet();
        if (source.cover) {
            const value = await image(source.cover);
            const factor = Math.min(source.widthMm / value.width, source.heightMm / value.height);
            const width = value.width * factor,
                height = value.height * factor;
            const embedded = await embedImage(
                JSON.stringify(source.cover),
                value.bytes,
                value.format,
            );
            cover.drawImage(embedded, {
                x: mm(o + (source.widthMm - width) / 2),
                y: mm(o + (source.heightMm - height) / 2),
                width: mm(width),
                height: mm(height),
            });
        } else {
            // Same proportions as the existing Bookaria symbol (506 x 256 viewBox).
            const factor = (source.widthMm * 0.4) / 506;
            for (const center of [-125, 125]) {
                const x = mm(o + source.widthMm / 2 + center * factor),
                    y = mm(o + source.heightMm / 2);
                for (const [radius, color] of [
                    [110, rgb(17 / 255, 17 / 255, 17 / 255)],
                    [88, rgb(1, 1, 1)],
                    [30, rgb(17 / 255, 17 / 255, 17 / 255)],
                ] as const)
                    cover.drawEllipse({
                        x,
                        y,
                        xScale: mm(radius * factor),
                        yScale: mm(radius * factor),
                        color,
                    });
            }
        }
        const coverBox = coverQrRect(source, request);
        qr(cover, { ...coverBox, x: o + coverBox.x, y: o + coverBox.y });
        if (request.blankCoverBack) {
            // Optional blank verso keeps content page 1 on the recto when printing duplex.
            sheet();
        }
        for (let i = 0; i < Math.min(PREFETCH_AHEAD, source.pages.length); i++) {
            prefetchPage(source.pages[i] as PrintSource['pages'][number]);
        }
        for (const [index, p] of source.pages.entries()) {
            signal.throwIfAborted();
            const upcoming = source.pages[index + PREFETCH_AHEAD];
            if (upcoming) prefetchPage(upcoming);
            const { page, offset } = sheet();
            await drawImage(page, p.image, {
                x: offset,
                y: offset,
                width: source.widthMm,
                height: source.heightMm,
            });
            const marker = markerRect(source, p);
            if (marker && p.marker.mode === 'BOOKARIA_MARKER')
                await drawImage(
                    page,
                    p.marker.image,
                    { ...marker, x: marker.x + offset, y: marker.y + offset },
                    true,
                );
            if (request.qrMode === 'ALL_AR_PAGES' && p.marker.mode !== 'NONE') {
                const q = qrRect(source, p, request);
                qr(page, { ...q, x: q.x + offset, y: q.y + offset });
            }
            await input.progress?.(10 + Math.round((75 * (index + 1)) / source.pages.length));
        }
    } else {
        const c = MARKER_STICKER_SHEET;
        const cardFill = rgb(0.965, 0.969, 0.976),
            cardBorder = rgb(0.867, 0.882, 0.906),
            divider = rgb(0.863, 0.878, 0.902),
            cutDash = rgb(0.49, 0.52, 0.56),
            cutCorner = rgb(0.17, 0.19, 0.22),
            pillBg = rgb(0.11, 0.125, 0.145),
            tagFill = rgb(0.953, 0.957, 0.965),
            white = rgb(1, 1, 1);
        const sheets = layoutMarkerStickerSheets(
            source.pages.flatMap((p, index) => {
                if (p.marker.mode !== 'BOOKARIA_MARKER') return [];
                return [
                    {
                        pageId: p.pageId,
                        pageNumber: index + 1,
                        markerNumber: p.marker.number,
                        sizeMm: (markerRect(source, p) as Rect).width,
                        image: p.marker.image,
                    },
                ];
            }),
        );
        const topBox = (
            page: PDFPage,
            x: number,
            top: number,
            width: number,
            height: number,
            fill: ReturnType<typeof rgb>,
            border?: ReturnType<typeof rgb>,
            borderWidth = 0.45,
        ) => {
            page.drawRectangle({
                x: mm(x),
                y: mm(c.heightMm - top - height),
                width: mm(width),
                height: mm(height),
                color: fill,
                ...(border ? { borderColor: border, borderWidth } : {}),
            });
        };
        const topRule = (
            page: PDFPage,
            x1: number,
            top1: number,
            x2: number,
            top2: number,
            color = divider,
            thickness = 0.45,
        ) => {
            page.drawLine({
                start: { x: mm(x1), y: mm(c.heightMm - top1) },
                end: { x: mm(x2), y: mm(c.heightMm - top2) },
                thickness,
                color,
            });
        };
        const cut = (page: PDFPage, x: number, top: number, width: number, height: number) => {
            page.drawRectangle({
                x: mm(x),
                y: mm(c.heightMm - top - height),
                width: mm(width),
                height: mm(height),
                color: white,
                borderColor: cutDash,
                borderWidth: 0.5,
                borderDashArray: [mm(1.4), mm(1)],
            });
            const tick = 2;
            topRule(page, x, top, x + tick, top, cutCorner, 0.65);
            topRule(page, x, top, x, top + tick, cutCorner, 0.65);
            topRule(page, x + width - tick, top, x + width, top, cutCorner, 0.65);
            topRule(page, x + width, top, x + width, top + tick, cutCorner, 0.65);
            topRule(page, x, top + height, x + tick, top + height, cutCorner, 0.65);
            topRule(page, x, top + height - tick, x, top + height, cutCorner, 0.65);
            topRule(page, x + width - tick, top + height, x + width, top + height, cutCorner, 0.65);
            topRule(page, x + width, top + height - tick, x + width, top + height, cutCorner, 0.65);
        };
        const centered = (
            page: PDFPage,
            value: string,
            top: number,
            size: number,
            center: number,
            color = black,
        ) =>
            text(
                page,
                value,
                center - font.widthOfTextAtSize(value, size) / mm(2),
                c.heightMm - top,
                size,
                color,
            );
        const stepBadge = (page: PDFPage, num: string, cx: number, cy: number, label: string) => {
            page.drawEllipse({
                x: mm(cx),
                y: mm(c.heightMm - cy),
                xScale: mm(2.1),
                yScale: mm(2.1),
                color: pillBg,
            });
            centered(page, num, cy + 0.82, 6.5, cx, white);
            text(page, label, cx + 3.6, c.heightMm - (cy + 0.95), 8, black);
        };
        for (const [sheetIndex, sheet] of sheets.entries()) {
            signal.throwIfAborted();
            const page = doc.addPage([mm(c.widthMm), mm(c.heightMm)]);
            // Brand mark + sheet category pill.
            for (const x of [17.4, 24.8]) {
                for (const [radius, color] of [
                    [3.3, black],
                    [2.55, white],
                    [0.85, black],
                ] as const)
                    page.drawEllipse({
                        x: mm(x),
                        y: mm(c.heightMm - 16.5),
                        xScale: mm(radius),
                        yScale: mm(radius),
                        color,
                    });
            }
            text(page, 'Bookaria', 30.5, c.heightMm - 18.8, 13, black);
            topRule(page, 55.5, 13.5, 55.5, 19.5, divider, 0.5);
            const tag = 'TỜ TEM MARKER AR';
            const tagWidth = font.widthOfTextAtSize(tag, 6.8) / mm(1) + 4.6;
            topBox(page, 59, 13.6, tagWidth, 5.6, tagFill, cardBorder, 0.45);
            text(page, tag, 59 + 2.3, c.heightMm - 17.3, 6.8, grey);

            // Book title (up to 2 lines, word-wrapped).
            const titleLines = wrap(source.title, font, 13, mm(132));
            for (const [i, value] of titleLines.slice(0, 2).entries()) {
                let lineText = value;
                if (i === 1 && titleLines.length > 2) {
                    while (lineText && font.widthOfTextAtSize(`${lineText}…`, 13) > mm(132))
                        lineText = lineText.slice(0, -1);
                    lineText += '…';
                }
                text(page, lineText, 14, c.heightMm - (29 + i * 5.8), 13, black);
            }

            // Compact 3-step cut & stick instructions.
            stepBadge(page, '1', 16.1, 47.2, 'Cắt theo nét đứt');
            stepBadge(page, '2', 64.1, 47.2, 'Dán QR lên bìa sách');
            stepBadge(page, '3', 16.1, 54.0, 'Dán từng tem marker vào đúng số trang tương ứng');

            // Framed cover QR sticker zone.
            const qc = c.qrCard;
            topBox(page, qc.xMm, qc.yMm, qc.widthMm, qc.heightMm, cardFill, cardBorder, 0.45);
            cut(page, c.qrFrame.xMm, c.qrFrame.yMm, c.qrFrame.widthMm, c.qrFrame.heightMm);
            qr(page, {
                x: c.qr.xMm,
                y: c.heightMm - c.qr.yMm - c.qr.sizeMm,
                width: c.qr.sizeMm,
                height: c.qr.sizeMm,
            });
            const qrCenter = qc.xMm + qc.widthMm / 2;
            centered(page, 'QR mở sách', 53.7, 7.5, qrCenter, black);
            centered(page, 'Cắt & dán lên bìa', 57.3, 6.5, qrCenter, grey);

            topRule(
                page,
                c.marginMm,
                c.headerDividerYMm,
                c.widthMm - c.marginMm,
                c.headerDividerYMm,
            );

            // Symmetrical marker sticker cards.
            for (const item of sheet.items) {
                topBox(
                    page,
                    item.xMm,
                    item.yMm,
                    item.widthMm,
                    item.heightMm,
                    cardFill,
                    cardBorder,
                    0.45,
                );
                cut(
                    page,
                    item.imageXMm - c.cutMarginMm,
                    item.imageYMm - c.cutMarginMm,
                    item.sizeMm + 2 * c.cutMarginMm,
                    item.sizeMm + 2 * c.cutMarginMm,
                );
                await drawImage(
                    page,
                    item.image,
                    {
                        x: item.imageXMm,
                        y: c.heightMm - item.imageYMm - item.sizeMm,
                        width: item.sizeMm,
                        height: item.sizeMm,
                    },
                    true,
                );
                const stripTop = item.imageYMm + item.sizeMm + c.cutMarginMm;
                const stripCenterY = stripTop + (item.yMm + item.heightMm - stripTop) / 2;
                const pageLabel = `Trang ${item.pageNumber}`;
                const badgeHeight = 5.4;
                const badgeWidth = font.widthOfTextAtSize(pageLabel, 7.5) / mm(1) + 4.4;
                const badgeX = item.xMm + 4;
                topBox(
                    page,
                    badgeX,
                    stripCenterY - badgeHeight / 2,
                    badgeWidth,
                    badgeHeight,
                    pillBg,
                );
                text(page, pageLabel, badgeX + 2.2, c.heightMm - (stripCenterY + 0.95), 7.5, white);
                const meta = `#${item.markerNumber} · ${Number(item.sizeMm.toFixed(1))} mm`;
                const metaWidth = font.widthOfTextAtSize(meta, 7.2) / mm(1);
                text(
                    page,
                    meta,
                    item.xMm + item.widthMm - 4 - metaWidth,
                    c.heightMm - (stripCenterY + 0.9),
                    7.2,
                    grey,
                );
            }

            // Footer: 50 mm scale calibration bar + print notice & sheet counter.
            topRule(
                page,
                c.marginMm,
                c.footerDividerYMm,
                c.widthMm - c.marginMm,
                c.footerDividerYMm,
            );
            const sb = c.scaleBar;
            text(page, 'Thước kiểm tra 50 mm (in 100%)', sb.xMm, c.heightMm - 284.2, 6.8, grey);
            topRule(page, sb.xMm, sb.yMm, sb.xMm + sb.widthMm, sb.yMm, pillBg, 0.55);
            for (let offset = 0; offset <= sb.widthMm; offset += 5) {
                const tickH =
                    offset === 0 || offset === sb.widthMm ? 2.6 : offset % 10 === 0 ? 2 : 1.2;
                topRule(
                    page,
                    sb.xMm + offset,
                    sb.yMm - tickH,
                    sb.xMm + offset,
                    sb.yMm,
                    pillBg,
                    0.45,
                );
            }
            text(page, '0', sb.xMm, c.heightMm - 291.6, 6, grey);
            centered(page, '25', 291.6, 6, sb.xMm + sb.widthMm / 2, grey);
            const endLabel = '50 mm';
            text(
                page,
                endLabel,
                sb.xMm + sb.widthMm - font.widthOfTextAtSize(endLabel, 6) / mm(1),
                c.heightMm - 291.6,
                6,
                grey,
            );

            const rightEdge = c.widthMm - c.marginMm;
            const printHint = 'In 100% / Actual size · Không chọn Fit to page';
            text(
                page,
                printHint,
                rightEdge - font.widthOfTextAtSize(printHint, 7.5) / mm(1),
                c.heightMm - 285,
                7.5,
                black,
            );
            const footer = `Phiên bản ${input.versionNo} · Tờ ${sheetIndex + 1}/${sheets.length} · ${sheet.items.length} tem`;
            text(
                page,
                footer,
                rightEdge - font.widthOfTextAtSize(footer, 7.5) / mm(1),
                c.heightMm - 290.2,
                7.5,
                grey,
            );
            await input.progress?.(10 + Math.round((75 * (sheetIndex + 1)) / sheets.length));
        }
    }

    signal.throwIfAborted();
    const bytes = Buffer.from(await doc.save());
    if (bytes.length > MAX_PDF_BYTES)
        throw new JobError(
            'PRINT_OUTPUT_SIZE',
            `PDF đầu ra có dung lượng ${(bytes.length / 1_000_000).toFixed(2)} MB (${bytes.length.toLocaleString('vi-VN')} byte), vượt giới hạn ${(MAX_PDF_BYTES / 1_000_000).toFixed(0)} MB (${MAX_PDF_BYTES.toLocaleString('vi-VN')} byte) cho mỗi file xuất ra.`,
        );
    return bytes;
}
function wrap(value: string, font: PDFFont, size: number, width: number): string[] {
    const normalized = value.normalize('NFC').replaceAll(/\s+/g, ' ').trim();
    if (!normalized) return [];
    const lines: string[] = [];
    let line = '';
    for (const word of normalized.split(' ')) {
        const candidate = line ? `${line} ${word}` : word;
        if (font.widthOfTextAtSize(candidate, size) <= width) {
            line = candidate;
            continue;
        }
        if (line) {
            lines.push(line);
            line = '';
        }
        if (font.widthOfTextAtSize(word, size) <= width) {
            line = word;
            continue;
        }
        for (const char of word) {
            if (font.widthOfTextAtSize(line + char, size) > width && line) {
                lines.push(line);
                line = '';
            }
            line += char;
        }
    }
    if (line) lines.push(line);
    return lines;
}
