import type { JobType, NotificationType } from '../../schema';

export type NotificationEvent =
    | { type: 'MODEL_UPLOAD_PROCESSING_FAILED'; assetId: string; name: string; reason: string }
    | { type: 'MODEL_GENERATION_SUCCEEDED'; assetId: string; name: string }
    | { type: 'MODEL_GENERATION_FAILED'; jobId: string; assetId?: string; name: string }
    | { type: 'JOB_SUCCEEDED'; job: JobType; bookId: string; bookTitle: string }
    | { type: 'JOB_FAILED'; job: JobType; bookId: string; bookTitle: string }
    | { type: 'BOOK_TAKEN_DOWN'; bookId: string; bookTitle: string; reason: string }
    | { type: 'BOOK_REINSTATED'; bookId: string; bookTitle: string }
    | { type: 'ACCOUNT_LOCKED'; reason?: string | undefined }
    | { type: 'ACCOUNT_UNLOCKED' };

export interface NotificationContent {
    type: NotificationType;
    title: string;
    body: string | null;
    link: string | null;
}
