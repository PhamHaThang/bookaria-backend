import { randomUUID } from 'node:crypto';
import { env } from '../../config';
import { pool, withTransaction } from '../../db';
import { getMediaStorage, hashPassword } from '../../lib';
import type { Auth } from '../../middlewares';
import {
    type AdminBookDetail,
    AdminBookDetailSchema,
    type AdminBookItem,
    AdminBookItemSchema,
    type AdminBooksQuery,
    type AdminCreateUserBody,
    type AdminDashboard,
    AdminDashboardSchema,
    type AdminJob,
    AdminJobSchema,
    type AdminJobsQuery,
    type AdminUpdateUserBody,
    type AdminUpdateUserResult,
    AdminUpdateUserResultSchema,
    type AdminUser,
    type AdminUserDetails,
    AdminUserDetailsSchema,
    AdminUserSchema,
    type AdminUsersQuery,
    type Asset,
    AssetCategorySchema,
    AssetSchema,
    type AuditLog,
    AuditLogSchema,
    type AuditLogsQuery,
    type BookariaMarker,
    BookariaMarkerSchema,
    type BookSummary,
    BookSummarySchema,
    type CreateBookariaMarkerBody,
    type CreateCategoryBody,
    type CreateLibraryAssetBody,
    type DismissReportsResult,
    DismissReportsResultSchema,
    type LibraryAssetsQuery,
    type MarkerAnalysisMetrics,
    MarkerReportSchema,
    type MarkerWarning,
    type ModerationItem,
    ModerationItemSchema,
    type ModerationNoteBody,
    markerQualityWarnings,
    type PaginationMeta,
    type PaginationQuery,
    type TakedownBody,
    type TakedownResult,
    TakedownResultSchema,
    type UpdateBookariaMarkerBody,
    type UpdateCategoryBody,
    type UpdateLibraryAssetBody,
} from '../../schema';
import { AppError, buildPaginationMeta, lockedByAdminError, toOffset } from '../../utils';
import { parseAssetMeta } from '../assets/assets.meta';
import { assetsRepository } from '../assets/assets.repository';
import {
    cleanupPreviousModelThumbnail,
    destroyModelThumbnailKey,
    replaceModelThumbnail,
} from '../assets/assets.thumbnail';
import { publishRepository } from '../publish/publish.repository';
import { loadPublishedManifest } from '../publish/published-manifest';
import { adminRepository } from './admin.repository';
import { retryFailedJob } from './admin.retry';
import type {
    AdminBookRow,
    AdminJobRow,
    AdminUserRow,
    AssetCategoryRow,
    AuditLogRow,
    BookariaMarkerRow,
    LibraryAssetRow,
    ModerationBookRow,
} from './admin.types';

export const adminService = {
    async assertAdmin(auth: Auth): Promise<void> {
        const user = await adminRepository.findCurrentAdmin(pool, auth.userId, auth.sessionId);
        if (!user) throw new AppError('UNAUTHENTICATED');
        if (user.status !== 'ACTIVE') throw lockedByAdminError();
        if (user.role !== 'ADMIN') throw new AppError('FORBIDDEN');
        if (!user.session_active) throw new AppError('UNAUTHENTICATED');
    },

    async getDashboard(): Promise<AdminDashboard> {
        const { metrics, publishedPerDay, auditActionsToday } =
            await adminRepository.getDashboard(pool);
        return AdminDashboardSchema.parse({
            users: metrics.users,
            publishedBooks: metrics.published_books,
            storageUsedBytes: Number(metrics.storage_used_bytes),
            libraryStorageUsedBytes: Number(metrics.library_storage_used_bytes),
            failedJobs24h: metrics.failed_jobs_24h,
            openReports: metrics.open_reports,
            publishedPerDay,
            auditActionsToday,
        });
    },

    async getModerationQueue(
        query: PaginationQuery,
    ): Promise<{ rows: ModerationItem[]; meta: PaginationMeta }> {
        const { rows, total } = await adminRepository.getModerationQueue(
            pool,
            query.limit,
            toOffset(query),
        );
        return {
            rows: rows.map((row) =>
                ModerationItemSchema.parse({
                    book: {
                        id: row.book_id,
                        title: row.book_title,
                        author: { id: row.author_id, displayName: row.author_display_name },
                    },
                    reportCount: row.report_count,
                    reasons: row.reasons,
                    lastReportedAt: row.last_reported_at.toISOString(),
                }),
            ),
            meta: buildPaginationMeta(query, total),
        };
    },

    async getModerationBooks(
        query: AdminBooksQuery,
    ): Promise<{ rows: AdminBookItem[]; meta: PaginationMeta }> {
        const { rows, total } = await adminRepository.getModerationBooks(
            pool,
            query,
            toOffset(query),
        );
        return {
            rows: rows.map((row) =>
                AdminBookItemSchema.parse({
                    ...toModerationBookSummary(row),
                    author: { id: row.author_id, displayName: row.author_display_name },
                    reportCount: row.report_count,
                }),
            ),
            meta: buildPaginationMeta(query, total),
        };
    },

    async getModerationBook(bookId: string, preview?: string): Promise<AdminBookDetail> {
        const book = await adminRepository.findModerationBook(pool, bookId);
        if (!book) throw new AppError('NOT_FOUND', 'Không tìm thấy sách.');
        const reports = await adminRepository.getBookReports(pool, bookId);
        const firstOpenReport = reports.find((report) => report.status === 'OPEN');
        const versionId =
            preview === 'reported'
                ? (firstOpenReport?.book_version_id ?? book.current_version_id)
                : preview === 'current'
                  ? book.current_version_id
                  : preview;
        const content = versionId
            ? await moderationPublishedPages(bookId, versionId)
            : await moderationDraftPages(bookId);
        return AdminBookDetailSchema.parse({
            book: {
                ...toModerationBookSummary(book),
                author: { id: book.author_id, displayName: book.author_display_name },
                description: book.description,
                takenDownReason: book.taken_down_reason,
                pageCount: content.pages.length,
                pages: content.pages,
            },
            preview: content.version
                ? {
                      source: 'published',
                      versionId: content.version.id,
                      versionNo: content.version.version_no,
                      isCurrent: content.version.id === book.current_version_id,
                  }
                : { source: 'draft' },
            reports: reports.map((report) => ({
                id: report.id,
                pageId: report.page_id,
                version:
                    report.book_version_id && report.version_no
                        ? { id: report.book_version_id, number: report.version_no }
                        : null,
                reason: report.reason,
                note: report.note,
                status: report.status,
                createdAt: report.created_at.toISOString(),
                handledAt: report.handled_at?.toISOString() ?? null,
            })),
        });
    },

    async takeDownBook(actor: Auth, bookId: string, body: TakedownBody): Promise<TakedownResult> {
        return withTransaction(async (db) => {
            const book = await adminRepository.lockModerationBook(db, bookId);
            if (!book) throw new AppError('NOT_FOUND', 'Không tìm thấy sách.');
            if (book.taken_down_at !== null) {
                return TakedownResultSchema.parse({
                    book: { id: book.id, visibility: 'PRIVATE', takenDown: true },
                    resolvedReports: 0,
                });
            }

            await adminRepository.takeDownBook(db, bookId, body.reason);
            const resolvedReports = await adminRepository.handleOpenReports(
                db,
                bookId,
                actor.userId,
                'ACTIONED',
                body.reason,
            );
            await adminRepository.insertBookNotification(db, book.owner_id, bookId, {
                type: 'BOOK_TAKEN_DOWN',
                title: 'Sách đã bị gỡ',
                body: `“${book.title}” đã bị gỡ: ${body.reason}`,
            });
            await adminRepository.insertAuditLog(
                db,
                actor.userId,
                'TAKE_DOWN_BOOK',
                bookId,
                {
                    fromVisibility: book.visibility,
                    toVisibility: 'PRIVATE',
                    reason: body.reason,
                    resolvedReports,
                },
                'BOOK',
            );
            return TakedownResultSchema.parse({
                book: { id: book.id, visibility: 'PRIVATE', takenDown: true },
                resolvedReports,
            });
        });
    },

    async reinstateBook(actor: Auth, bookId: string, body: ModerationNoteBody) {
        await withTransaction(async (db) => {
            const book = await adminRepository.lockModerationBook(db, bookId);
            if (!book) throw new AppError('NOT_FOUND', 'Không tìm thấy sách.');
            if (book.taken_down_at === null) return;

            const restoredVisibility =
                book.owner_status === 'ACTIVE'
                    ? (book.visibility_before_lock ?? 'PRIVATE')
                    : 'PRIVATE';
            await adminRepository.reinstateBook(
                db,
                bookId,
                restoredVisibility,
                book.owner_status === 'ACTIVE',
            );
            await adminRepository.insertBookNotification(db, book.owner_id, bookId, {
                type: 'BOOK_REINSTATED',
                title: 'Sách đã được khôi phục',
                body: body.note || `“${book.title}” đã được quản trị viên khôi phục.`,
            });
            await adminRepository.insertAuditLog(
                db,
                actor.userId,
                'REINSTATE_BOOK',
                bookId,
                {
                    fromVisibility: book.visibility,
                    toVisibility: restoredVisibility,
                    note: body.note ?? null,
                },
                'BOOK',
            );
        });

        const book = await adminRepository.findModerationBook(pool, bookId);
        if (!book) throw new AppError('NOT_FOUND', 'Không tìm thấy sách.');
        return BookSummarySchema.parse(toModerationBookSummary(book));
    },

    async dismissReports(
        actor: Auth,
        bookId: string,
        body: ModerationNoteBody,
    ): Promise<DismissReportsResult> {
        return withTransaction(async (db) => {
            const book = await adminRepository.lockModerationBook(db, bookId);
            if (!book) throw new AppError('NOT_FOUND', 'Không tìm thấy sách.');
            const dismissedReports = await adminRepository.handleOpenReports(
                db,
                bookId,
                actor.userId,
                'DISMISSED',
                body.note ?? null,
            );
            if (dismissedReports > 0) {
                await adminRepository.insertAuditLog(
                    db,
                    actor.userId,
                    'DISMISS_REPORT',
                    bookId,
                    { dismissedReports, note: body.note ?? null },
                    'BOOK',
                );
            }
            return DismissReportsResultSchema.parse({ dismissedReports });
        });
    },

    async getLibraryAssets(
        query: LibraryAssetsQuery,
    ): Promise<{ rows: Asset[]; meta: PaginationMeta }> {
        const { rows, total } = await adminRepository.getLibraryAssets(
            pool,
            query,
            toOffset(query),
        );
        return {
            rows: rows.map(toLibraryAsset),
            meta: buildPaginationMeta(query, total),
        };
    },

    async createLibraryAsset(actor: Auth, body: CreateLibraryAssetBody): Promise<Asset> {
        const asset = await withTransaction(async (db) => {
            const current = await adminRepository.lockOwnedAsset(db, body.assetId);
            if (!current) throw new AppError('NOT_FOUND', 'Không tìm thấy tài nguyên đã upload.');
            if (current.status !== 'READY') {
                throw new AppError(
                    'VALIDATION_ERROR',
                    'Chỉ có thể đưa tài nguyên READY vào thư viện chung.',
                );
            }
            if (body.categoryId && !(await adminRepository.findCategory(db, body.categoryId))) {
                throw new AppError('NOT_FOUND', 'Không tìm thấy danh mục.');
            }

            const promoted = await adminRepository.promoteLibraryAsset(db, body.assetId, {
                name: body.name,
                categoryId: body.categoryId ?? null,
                license: body.license,
                authorName: body.authorName,
                sourceUrl: body.sourceUrl ?? null,
                tags: cleanTags(body.tags),
            });
            await adminRepository.insertAuditLog(
                db,
                actor.userId,
                'CREATE_LIBRARY_ASSET',
                body.assetId,
                {
                    fromOwnerId: current.owner_id,
                    name: promoted.name,
                    categoryId: promoted.category_id,
                    license: promoted.license,
                    authorName: promoted.author_name,
                },
                'ASSET',
            );
            return promoted;
        });
        return toLibraryAsset(asset);
    },

    async updateLibraryAsset(
        actor: Auth,
        assetId: string,
        body: UpdateLibraryAssetBody,
    ): Promise<Asset> {
        const storage = body.thumbnail !== undefined ? getMediaStorage() : undefined;
        if (body.thumbnail !== undefined && !storage) {
            throw new AppError('INTERNAL_ERROR');
        }
        const { asset, previousUrl, newKey } = await withTransaction(async (db) => {
            const current = await adminRepository.lockLibraryAsset(db, assetId);
            if (!current) throw new AppError('NOT_FOUND', 'Không tìm thấy tài nguyên thư viện.');
            if (!current.license || !current.author_name) throw new AppError('INTERNAL_ERROR');
            if (
                body.categoryId &&
                body.categoryId !== current.category_id &&
                !(await adminRepository.findCategory(db, body.categoryId))
            ) {
                throw new AppError('NOT_FOUND', 'Không tìm thấy danh mục.');
            }

            const replaced =
                body.thumbnail !== undefined && storage
                    ? await replaceModelThumbnail(storage, current, body.thumbnail)
                    : null;

            const next = {
                name: body.name ?? current.name,
                categoryId: body.categoryId === undefined ? current.category_id : body.categoryId,
                license: body.license ?? current.license,
                authorName: body.authorName ?? current.author_name,
                sourceUrl: body.sourceUrl === undefined ? current.source_url : body.sourceUrl,
                tags: body.tags === undefined ? current.tags : cleanTags(body.tags),
                thumbnailUrl: replaced ? replaced.url : current.thumbnail_url,
            };
            if (sameLibraryAsset(current, next)) {
                return { asset: current, previousUrl: null, newKey: null };
            }

            try {
                const updated = await adminRepository.updateLibraryAsset(db, assetId, next);
                await adminRepository.insertAuditLog(
                    db,
                    actor.userId,
                    'UPDATE_LIBRARY_ASSET',
                    assetId,
                    {
                        before: editableLibraryAsset(current),
                        after: editableLibraryAsset(updated),
                    },
                    'ASSET',
                );
                return {
                    asset: updated,
                    previousUrl: replaced?.previousUrl ?? null,
                    newKey: replaced?.key ?? null,
                };
            } catch (txErr) {
                if (replaced && storage) await destroyModelThumbnailKey(storage, replaced.key);
                throw txErr;
            }
        });
        if (newKey && storage) {
            await cleanupPreviousModelThumbnail(pool, storage, assetId, previousUrl, newKey);
        }
        return toLibraryAsset(asset);
    },

    async deleteLibraryAsset(actor: Auth, assetId: string): Promise<void> {
        await withTransaction(async (db) => {
            const asset = await adminRepository.lockLibraryAsset(db, assetId);
            if (!asset) throw new AppError('NOT_FOUND', 'Không tìm thấy tài nguyên thư viện.');
            const usage = await adminRepository.getAssetUsageCounts(db, assetId);
            if (await assetsRepository.isAssetInPublishedVersion(db, assetId)) {
                throw new AppError(
                    'ASSET_IN_USE',
                    'Tài nguyên còn được một phiên bản sách sử dụng.',
                );
            }
            if (usage.cover_count + usage.page_image_count + usage.page_asset_count > 0) {
                throw new AppError('ASSET_IN_USE', undefined, {
                    covers: usage.cover_count,
                    pageImages: usage.page_image_count,
                    pageAssets: usage.page_asset_count,
                });
            }
            await adminRepository.softDeleteLibraryAsset(db, assetId);
            await adminRepository.insertAuditLog(
                db,
                actor.userId,
                'DELETE_ASSET',
                assetId,
                { name: asset.name, categoryId: asset.category_id, softDeleted: true },
                'ASSET',
            );
        });
    },

    async createCategory(actor: Auth, body: CreateCategoryBody) {
        const category = await withTransaction(async (db) => {
            await adminRepository.lockCategoryTree(db);
            if (body.parentId && !(await adminRepository.findCategory(db, body.parentId))) {
                throw new AppError('NOT_FOUND', 'Không tìm thấy danh mục cha.');
            }
            const created = await adminRepository.insertCategory(db, {
                name: body.name,
                slug: `${slugify(body.name)}-${randomUUID().slice(0, 8)}`,
                parentId: body.parentId ?? null,
            });
            await adminRepository.insertAuditLog(
                db,
                actor.userId,
                'MANAGE_CATEGORY',
                created.id,
                { operation: 'CREATE', name: created.name, parentId: created.parent_id },
                'CATEGORY',
            );
            return created;
        });
        return toCategory(category);
    },

    async updateCategory(actor: Auth, categoryId: string, body: UpdateCategoryBody) {
        const category = await withTransaction(async (db) => {
            await adminRepository.lockCategoryTree(db);
            const current = await adminRepository.findCategory(db, categoryId);
            if (!current) throw new AppError('NOT_FOUND', 'Không tìm thấy danh mục.');

            if (body.parentId) {
                if (!(await adminRepository.findCategory(db, body.parentId))) {
                    throw new AppError('NOT_FOUND', 'Không tìm thấy danh mục cha.');
                }
                if (await adminRepository.categoryWouldCycle(db, categoryId, body.parentId)) {
                    throw new AppError('CATEGORY_CYCLE');
                }
            }

            const next = {
                name: body.name ?? current.name,
                parentId: body.parentId === undefined ? current.parent_id : body.parentId,
                sortOrder: body.sortOrder ?? current.sort_order,
            };
            if (
                next.name === current.name &&
                next.parentId === current.parent_id &&
                next.sortOrder === current.sort_order
            ) {
                return current;
            }

            const updated = await adminRepository.updateCategory(db, categoryId, next);
            await adminRepository.insertAuditLog(
                db,
                actor.userId,
                'MANAGE_CATEGORY',
                categoryId,
                {
                    operation: 'UPDATE',
                    before: toCategory(current),
                    after: toCategory(updated),
                },
                'CATEGORY',
            );
            return updated;
        });
        return toCategory(category);
    },

    async deleteCategory(actor: Auth, categoryId: string): Promise<void> {
        await withTransaction(async (db) => {
            await adminRepository.lockCategoryTree(db);
            const category = await adminRepository.findCategory(db, categoryId);
            if (!category) throw new AppError('NOT_FOUND', 'Không tìm thấy danh mục.');
            if (await adminRepository.categoryHasContent(db, categoryId)) {
                throw new AppError('CATEGORY_NOT_EMPTY');
            }
            await adminRepository.deleteCategory(db, categoryId);
            await adminRepository.insertAuditLog(
                db,
                actor.userId,
                'MANAGE_CATEGORY',
                categoryId,
                {
                    operation: 'DELETE',
                    name: category.name,
                    parentId: category.parent_id,
                },
                'CATEGORY',
            );
        });
    },

    async getBookariaMarkers(
        query: PaginationQuery,
    ): Promise<{ rows: BookariaMarker[]; meta: PaginationMeta }> {
        const { rows, total } = await adminRepository.getBookariaMarkers(
            pool,
            query,
            toOffset(query),
        );
        return {
            rows: rows.map(toBookariaMarker),
            meta: buildPaginationMeta(query, total),
        };
    },

    async createBookariaMarker(
        actor: Auth,
        body: CreateBookariaMarkerBody,
    ): Promise<BookariaMarker> {
        try {
            const marker = await withTransaction(async (db) => {
                const created = await adminRepository.insertBookariaMarker(db, body);
                await adminRepository.insertAuditLog(
                    db,
                    actor.userId,
                    'MANAGE_MARKER',
                    created.id,
                    {
                        operation: 'CREATE',
                        number: created.number,
                        seed: created.seed,
                        isActive: created.is_active,
                    },
                    'MARKER',
                );
                return created;
            });
            return toBookariaMarker(marker);
        } catch (error) {
            if (isUniqueViolation(error)) throw new AppError('MARKER_DUPLICATE');
            throw error;
        }
    },

    async saveBookariaMarkerAssessment(
        actor: Auth,
        markerId: string,
        metrics: MarkerAnalysisMetrics,
    ): Promise<BookariaMarker> {
        return withTransaction(async (db) => {
            const assessment = { ...metrics, assessedAt: new Date().toISOString() };
            const updated = await adminRepository.setBookariaMarkerAssessment(
                db,
                markerId,
                assessment,
            );
            if (!updated) throw new AppError('NOT_FOUND', 'Không tìm thấy marker.');
            await adminRepository.insertAuditLog(
                db,
                actor.userId,
                'MANAGE_MARKER',
                markerId,
                { operation: 'ASSESS', number: updated.number, assessment },
                'MARKER',
            );
            return toBookariaMarker(updated);
        });
    },

    async updateBookariaMarker(
        actor: Auth,
        markerId: string,
        body: UpdateBookariaMarkerBody,
    ): Promise<BookariaMarker> {
        const marker = await withTransaction(async (db) => {
            const current = await adminRepository.lockBookariaMarker(db, markerId);
            if (!current) throw new AppError('NOT_FOUND', 'Không tìm thấy marker.');
            if (current.is_active === body.isActive) return current;

            const updated = await adminRepository.setBookariaMarkerActive(
                db,
                markerId,
                body.isActive,
            );
            await adminRepository.insertAuditLog(
                db,
                actor.userId,
                'MANAGE_MARKER',
                markerId,
                {
                    operation: 'SET_ACTIVE',
                    number: updated.number,
                    from: current.is_active,
                    to: updated.is_active,
                },
                'MARKER',
            );
            return updated;
        });
        return toBookariaMarker(marker);
    },

    async getJobs(query: AdminJobsQuery): Promise<{ rows: AdminJob[]; meta: PaginationMeta }> {
        const { rows, total } = await adminRepository.getJobs(pool, query, toOffset(query));
        return {
            rows: rows.map(toAdminJob),
            meta: buildPaginationMeta(query, total),
        };
    },

    async retryJob(actor: Auth, jobId: string): Promise<string> {
        return retryFailedJob(actor, jobId);
    },

    async getAuditLogs(query: AuditLogsQuery): Promise<{ rows: AuditLog[]; meta: PaginationMeta }> {
        const { rows, total } = await adminRepository.getAuditLogs(pool, query, toOffset(query));
        return {
            rows: rows.map(toAuditLog),
            meta: buildPaginationMeta(query, total),
        };
    },

    async getAuditLog(logId: number): Promise<AuditLog> {
        const log = await adminRepository.findAuditLog(pool, logId);
        if (!log) throw new AppError('NOT_FOUND', 'Không tìm thấy nhật ký quản trị.');
        return toAuditLog(log);
    },

    async getUsers(query: AdminUsersQuery): Promise<{ rows: AdminUser[]; meta: PaginationMeta }> {
        const { rows, total } = await adminRepository.getUsers(pool, query, toOffset(query));
        return {
            rows: rows.map(toAdminUser),
            meta: buildPaginationMeta(query, total),
        };
    },

    async createUser(actor: Auth, body: AdminCreateUserBody): Promise<AdminUser> {
        const passwordHash = await hashPassword(body.password);
        let userId: string;
        try {
            userId = await withTransaction(async (db) => {
                const userId = await adminRepository.insertUser(db, {
                    email: body.email,
                    passwordHash,
                    displayName: body.displayName,
                    role: body.role,
                    storageQuotaBytes: body.storageQuotaBytes,
                });
                await adminRepository.insertAuditLog(db, actor.userId, 'CREATE_USER', userId, {
                    email: body.email,
                    displayName: body.displayName,
                    role: body.role,
                    status: 'ACTIVE',
                    storageQuotaBytes: body.storageQuotaBytes,
                });
                return userId;
            });
        } catch (error) {
            if (isUniqueViolation(error)) throw new AppError('EMAIL_TAKEN');
            throw error;
        }

        const user = await adminRepository.findUser(pool, userId);
        if (!user) throw new AppError('INTERNAL_ERROR');
        return toAdminUser(user);
    },

    async getUser(userId: string): Promise<AdminUserDetails> {
        const user = await adminRepository.findUser(pool, userId);
        if (!user) throw new AppError('NOT_FOUND', 'Không tìm thấy người dùng.');
        const books = await adminRepository.getUserBooks(pool, userId);
        return AdminUserDetailsSchema.parse({
            ...toAdminUser(user),
            books: books.map(toBookSummary),
        });
    },

    async updateUser(
        actor: Auth,
        userId: string,
        body: AdminUpdateUserBody,
    ): Promise<AdminUpdateUserResult> {
        try {
            return await withTransaction(async (db) => {
                const current = await adminRepository.lockUser(db, userId);
                if (!current) throw new AppError('NOT_FOUND', 'Không tìm thấy người dùng.');

                const statusChanged = body.status !== undefined && body.status !== current.status;
                const roleChanged = body.role !== undefined && body.role !== current.role;
                const quotaChanged =
                    body.storageQuotaBytes !== undefined &&
                    body.storageQuotaBytes !== Number(current.storage_quota_bytes);

                if (
                    actor.userId.toLowerCase() === current.id.toLowerCase() &&
                    ((statusChanged && body.status === 'LOCKED') ||
                        (roleChanged && body.role === 'AUTHOR'))
                ) {
                    throw new AppError('SELF_ACTION');
                }

                const updated =
                    statusChanged || roleChanged || quotaChanged
                        ? await adminRepository.updateUser(db, userId, body)
                        : current;
                const reason = body.reason ?? null;

                if (statusChanged && body.status === 'LOCKED') {
                    await adminRepository.revokeUserSessions(db, userId);
                    await adminRepository.hideUserBooks(db, userId);
                    await adminRepository.insertNotification(db, userId, {
                        type: 'ACCOUNT_LOCKED',
                        title: 'Tài khoản đã bị khoá',
                        body: reason ?? 'Tài khoản của bạn đã bị quản trị viên khoá.',
                    });
                    await adminRepository.insertAuditLog(db, actor.userId, 'LOCK_USER', userId, {
                        from: current.status,
                        to: updated.status,
                        reason,
                    });
                }

                if (statusChanged && body.status === 'ACTIVE') {
                    await adminRepository.restoreUserBooks(db, userId);
                    await adminRepository.insertNotification(db, userId, {
                        type: 'ACCOUNT_UNLOCKED',
                        title: 'Tài khoản đã được mở khoá',
                        body: reason ?? 'Tài khoản của bạn đã được quản trị viên mở khoá.',
                    });
                    await adminRepository.insertAuditLog(db, actor.userId, 'UNLOCK_USER', userId, {
                        from: current.status,
                        to: updated.status,
                        reason,
                    });
                }

                if (roleChanged) {
                    if (body.role === 'AUTHOR') {
                        await adminRepository.revokeUserSessions(db, userId);
                    }
                    await adminRepository.insertAuditLog(db, actor.userId, 'CHANGE_ROLE', userId, {
                        from: current.role,
                        to: updated.role,
                        reason,
                    });
                }

                if (quotaChanged) {
                    await adminRepository.insertAuditLog(db, actor.userId, 'SET_QUOTA', userId, {
                        from: Number(current.storage_quota_bytes),
                        to: Number(updated.storage_quota_bytes),
                        reason,
                    });
                }

                return AdminUpdateUserResultSchema.parse({
                    user: {
                        id: updated.id,
                        status: updated.status,
                        role: updated.role,
                        storageQuotaBytes: Number(updated.storage_quota_bytes),
                    },
                });
            });
        } catch (error) {
            if (isLastAdminError(error)) throw new AppError('LAST_ADMIN');
            throw error;
        }
    },
};

const toAdminUser = (user: AdminUserRow): AdminUser =>
    AdminUserSchema.parse({
        id: user.id,
        email: user.email,
        displayName: user.display_name,
        avatarUrl: user.avatar_url,
        organization: user.organization,
        bio: user.bio,
        role: user.role,
        status: user.status,
        emailVerified: user.email_verified_at !== null,
        storage: {
            usedBytes: Number(user.storage_used_bytes),
            quotaBytes: Number(user.storage_quota_bytes),
        },
        bookCount: user.book_count,
        lastLoginAt: user.last_login_at?.toISOString() ?? null,
        createdAt: user.created_at.toISOString(),
        updatedAt: user.updated_at.toISOString(),
    });

const toBookSummary = (book: AdminBookRow): BookSummary =>
    BookSummarySchema.parse({
        id: book.id,
        title: book.title,
        coverUrl: book.cover_url,
        status: book.status,
        visibility: book.visibility,
        takenDown: book.taken_down,
        pageCount: book.page_count,
        updatedAt: book.updated_at.toISOString(),
    });

async function moderationPublishedPages(bookId: string, versionId: string) {
    const version = await publishRepository.findManifestVersion(pool, bookId, versionId);
    if (!version) throw new AppError('NOT_FOUND', 'Không tìm thấy phiên bản sách.');
    const manifest = await loadPublishedManifest(bookId, version);
    return {
        version,
        pages: manifest.pages.map((page, orderIndex) => ({
            id: page.pageId,
            orderIndex,
            title: page.title,
            aspect: page.aspect,
            thumbnailUrl: page.thumbnailUrl,
            markerMode: page.marker.mode,
            markerNumber: page.marker.number ?? null,
            markerScore: null,
            markerWarnings: [],
            objectCount: page.scene.objects.length,
        })),
    };
}

async function moderationDraftPages(bookId: string) {
    const rows = await adminRepository.getModerationPages(pool, bookId);
    return {
        version: null,
        pages: rows.map((page) => ({
            id: page.id,
            orderIndex: page.order_index,
            title: page.title,
            aspect: page.page_aspect,
            thumbnailUrl: page.thumbnail_url,
            markerMode: page.marker_mode,
            markerNumber: page.marker_number,
            markerScore: page.marker_score,
            markerWarnings: moderationMarkerWarnings(page.marker_mode, page.marker_report),
            objectCount: page.object_count,
        })),
    };
}

const toModerationBookSummary = (book: ModerationBookRow) => ({
    id: book.id,
    title: book.title,
    coverUrl: book.cover_url,
    status: book.status,
    visibility: book.visibility,
    takenDown: book.taken_down,
    pageCount: book.page_count,
    updatedAt: book.updated_at.toISOString(),
});

const isLastAdminError = (error: unknown) => {
    const databaseError = error as { code?: string; message?: string };
    return databaseError.code === '23001' && databaseError.message?.includes('LAST_ADMIN');
};

const isUniqueViolation = (error: unknown) => (error as { code?: string }).code === '23505';

const cleanTags = (tags: string[]) => [...new Set(tags.map((tag) => tag.toLowerCase()))];

const editableLibraryAsset = (asset: LibraryAssetRow) => ({
    name: asset.name,
    categoryId: asset.category_id,
    license: asset.license,
    authorName: asset.author_name,
    sourceUrl: asset.source_url,
    tags: asset.tags,
    thumbnailUrl: asset.thumbnail_url,
});

const sameLibraryAsset = (
    current: LibraryAssetRow,
    next: {
        name: string;
        categoryId: string | null;
        license: string;
        authorName: string;
        sourceUrl: string | null;
        tags: string[];
        thumbnailUrl: string | null;
    },
) =>
    current.name === next.name &&
    current.category_id === next.categoryId &&
    current.license === next.license &&
    current.author_name === next.authorName &&
    current.source_url === next.sourceUrl &&
    current.thumbnail_url === next.thumbnailUrl &&
    JSON.stringify(current.tags) === JSON.stringify(next.tags);

const toLibraryAsset = (asset: LibraryAssetRow): Asset =>
    AssetSchema.parse({
        id: asset.id,
        type: asset.type,
        url: libraryAssetUrl(asset),
        thumbnailUrl: asset.thumbnail_url,
        meta: parseAssetMeta(asset.type, asset.meta),
        name: asset.name,
        status: asset.status,
        sizeBytes: Number(asset.size_bytes),
        format: asset.format,
        tags: asset.tags,
        license: asset.license,
        authorName: asset.author_name,
        sourceUrl: asset.source_url,
        scope: 'library',
        categoryId: asset.category_id,
        error: asset.error,
        createdAt: asset.created_at.toISOString(),
    });

function libraryAssetUrl(asset: LibraryAssetRow): string {
    const publicId = asset.optimized_public_id ?? asset.original_public_id;
    if (/^https?:\/\//i.test(publicId)) return publicId;
    if (!env.R2_PUBLIC_URL) {
        throw new AppError('INTERNAL_ERROR', 'Chưa cấu hình R2_PUBLIC_URL để dựng URL tài nguyên.');
    }
    const path = publicId.split('/').map(encodeURIComponent).join('/');
    return `${env.R2_PUBLIC_URL.replace(/\/$/, '')}/${path}`;
}

const toCategory = (category: AssetCategoryRow) =>
    AssetCategorySchema.parse({
        id: category.id,
        name: category.name,
        parentId: category.parent_id,
        sortOrder: category.sort_order,
    });

const toBookariaMarker = (marker: BookariaMarkerRow): BookariaMarker =>
    BookariaMarkerSchema.parse({
        id: marker.id,
        number: marker.number,
        imageUrl: markerImageUrl(marker.image_public_id),
        assessment: marker.assessment,
        isActive: marker.is_active,
        validatedAt: marker.validated_at?.toISOString() ?? null,
    });

const toAdminJob = (job: AdminJobRow): AdminJob =>
    AdminJobSchema.parse({
        id: job.id,
        type: job.type,
        status: job.status,
        progress: job.progress,
        ref: { type: job.ref_type, id: job.ref_id },
        result: job.result,
        error: job.error,
        createdAt: job.created_at.toISOString(),
        finishedAt: job.finished_at?.toISOString() ?? null,
        attempts: job.attempts,
        createdBy:
            job.created_by_id && job.created_by_display_name
                ? { id: job.created_by_id, displayName: job.created_by_display_name }
                : null,
    });

const toAuditLog = (log: AuditLogRow): AuditLog =>
    AuditLogSchema.parse({
        id: Number(log.id),
        actor: { id: log.actor_id, displayName: log.actor_display_name },
        action: log.action,
        target: { type: log.target_type, id: log.target_id },
        detail: log.detail,
        createdAt: log.created_at.toISOString(),
    });

function markerImageUrl(publicId: string): string {
    if (/^https?:\/\//i.test(publicId)) return publicId;
    if (!env.R2_PUBLIC_URL) {
        throw new AppError('INTERNAL_ERROR', 'Chưa cấu hình R2_PUBLIC_URL để dựng URL marker.');
    }
    const path = publicId.split('/').map(encodeURIComponent).join('/');
    return `${env.R2_PUBLIC_URL.replace(/\/$/, '')}/${path}`;
}

function moderationMarkerWarnings(mode: string, input: unknown): MarkerWarning[] {
    if (mode !== 'CUSTOM_MARKER') return [];
    if (input == null) return ['NOT_SCORED'];
    const report = MarkerReportSchema.safeParse(input);
    if (!report.success || !report.data.analysis || !report.data.source)
        return ['REANALYZE_REQUIRED'];
    if (report.data.features === 0) return ['NO_FEATURES'];
    return markerQualityWarnings(report.data).map((warning) => warning.code);
}

function slugify(name: string): string {
    return (
        name
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .replaceAll('đ', 'd')
            .replaceAll('Đ', 'd')
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-|-$/g, '')
            .slice(0, 91) || 'category'
    );
}
