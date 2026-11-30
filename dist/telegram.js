import { Hono } from 'hono';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { inngest } from './inngest/client.js';
import { isAllowedTelegramUser } from './telegram-auth.js';
import { sanitizeTelegramFileName } from './telegram-api.js';
const telegram = new Hono();
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const webhookSecretMatches = (received, expected) => {
    if (!received)
        return false;
    const receivedBytes = Buffer.from(received);
    const expectedBytes = Buffer.from(expected);
    return (receivedBytes.length === expectedBytes.length &&
        timingSafeEqual(receivedBytes, expectedBytes));
};
const inferMimeType = (fileName, mimeType) => {
    if (typeof mimeType === 'string' &&
        /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(mimeType)) {
        return mimeType.toLowerCase();
    }
    const extension = fileName.toLowerCase().split('.').at(-1);
    const byExtension = {
        csv: 'text/csv',
        jpeg: 'image/jpeg',
        jpg: 'image/jpeg',
        json: 'application/json',
        md: 'text/markdown',
        pdf: 'application/pdf',
        png: 'image/png',
        txt: 'text/plain',
        webp: 'image/webp',
    };
    return extension ? byExtension[extension] ?? 'application/octet-stream' : 'application/octet-stream';
};
const parseAttachment = (message, updateId) => {
    const document = isRecord(message.document) ? message.document : undefined;
    if (document && typeof document.file_id === 'string') {
        const fileName = typeof document.file_name === 'string'
            ? sanitizeTelegramFileName(document.file_name)
            : `document-${updateId}`;
        return {
            fileId: document.file_id,
            fileName,
            mimeType: inferMimeType(fileName, document.mime_type),
            ...(typeof document.file_size === 'number' &&
                Number.isSafeInteger(document.file_size) &&
                document.file_size >= 0
                ? { fileSize: document.file_size }
                : {}),
        };
    }
    if (Array.isArray(message.photo)) {
        const photo = [...message.photo]
            .reverse()
            .find((item) => isRecord(item) && typeof item.file_id === 'string');
        if (isRecord(photo) && typeof photo.file_id === 'string') {
            return {
                fileId: photo.file_id,
                fileName: `photo-${updateId}.jpg`,
                mimeType: 'image/jpeg',
                ...(typeof photo.file_size === 'number' &&
                    Number.isSafeInteger(photo.file_size) &&
                    photo.file_size >= 0
                    ? { fileSize: photo.file_size }
                    : {}),
            };
        }
    }
    return undefined;
};
const signatureRequestIntent = /\b(?:sign(?:ing|ature)?|stamp\s+(?:my|the)\s+signature)\b/i;
const signatureConfirmation = (text) => {
    const match = text.match(/^\/(confirm|cancel)(?:@[a-z0-9_]+)?\s+([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\s*$/i);
    return match
        ? {
            action: match[1].toLowerCase(),
            requestId: match[2],
        }
        : undefined;
};
const parseSignatureCommand = (text) => {
    const match = text.match(/^\/(setsignature|mysignature|deletesignature)(?:@[a-z0-9_]+)?(?:\s+([\s\S]*))?$/i);
    return match
        ? {
            command: match[1].toLowerCase(),
            argument: match[2]?.trim() ?? '',
        }
        : undefined;
};
telegram.post('/webhook', async (c) => {
    const webhookSecret = process.env.TELEGRAM_WEBHOOK_SECRET;
    if (!webhookSecret) {
        console.error('TELEGRAM_WEBHOOK_SECRET is not configured');
        return c.json({ ok: false, error: 'Webhook secret is not configured' }, 500);
    }
    if (!webhookSecretMatches(c.req.header('X-Telegram-Bot-Api-Secret-Token'), webhookSecret)) {
        return c.json({ ok: false, error: 'Invalid webhook secret' }, 401);
    }
    let update;
    try {
        update = await c.req.json();
    }
    catch {
        return c.json({ ok: false, error: 'Invalid JSON' }, 400);
    }
    if (!isRecord(update)) {
        return c.json({ ok: false, error: 'Invalid Telegram update' }, 400);
    }
    const updateId = update.update_id;
    if (typeof updateId !== 'number' ||
        !Number.isSafeInteger(updateId) ||
        updateId < 0) {
        return c.json({ ok: false, error: 'Invalid Telegram update' }, 400);
    }
    const message = isRecord(update.message) ? update.message : undefined;
    const chat = message && isRecord(message.chat) ? message.chat : undefined;
    const chatId = chat?.id;
    if (!message || (typeof chatId !== 'number' && typeof chatId !== 'string')) {
        return c.json({ ok: true });
    }
    const from = isRecord(message.from) ? message.from : undefined;
    const userId = from?.id;
    if (typeof userId !== 'number' ||
        !Number.isSafeInteger(userId) ||
        userId <= 0) {
        return c.json({ ok: true });
    }
    let allowed;
    try {
        allowed = isAllowedTelegramUser(userId);
    }
    catch (error) {
        console.error('Telegram user allowlist is not configured correctly', error instanceof Error ? error.message : 'Unknown configuration error');
        return c.json({ ok: false, error: 'Telegram user allowlist is not configured' }, 500);
    }
    if (!allowed) {
        return c.json({ ok: true });
    }
    const text = typeof message.text === 'string'
        ? message.text.trim()
        : typeof message.caption === 'string'
            ? message.caption.trim()
            : '';
    const attachment = parseAttachment(message, updateId);
    if (!text && !attachment) {
        return c.json({ ok: true });
    }
    const eventBase = {
        updateId,
        chatId,
        userId,
        chatType: chat && typeof chat.type === 'string' ? chat.type : 'unknown',
        text,
        ...(attachment ? { attachment } : {}),
    };
    const confirmation = signatureConfirmation(text);
    const signatureCommand = parseSignatureCommand(text);
    const event = confirmation
        ? {
            id: String(updateId),
            name: 'telegram/signature.confirmation',
            data: { updateId, chatId, userId, ...confirmation },
        }
        : signatureCommand
            ? {
                id: String(updateId),
                name: 'telegram/signature.command',
                data: { ...eventBase, ...signatureCommand },
            }
            : attachment && signatureRequestIntent.test(text)
                ? {
                    id: String(updateId),
                    name: 'telegram/signature.requested',
                    data: { ...eventBase, requestId: randomUUID() },
                }
                : {
                    id: String(updateId),
                    name: 'telegram/message.received',
                    data: eventBase,
                };
    try {
        await inngest.send(event);
    }
    catch (error) {
        console.error('Failed to enqueue Telegram update', error);
        return c.json({ ok: false, error: 'Failed to queue Telegram update' }, 502);
    }
    return c.json({ ok: true });
});
export default telegram;
