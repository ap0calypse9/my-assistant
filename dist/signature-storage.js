import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Daytona } from '@daytona/sdk';
import { DAYTONA_US_REGION } from './daytona-config.js';
import { validateSignerName } from './pdf-signature.js';
import { MAX_TELEGRAM_FILE_BYTES } from './telegram-api.js';
export const BOT_FILES_VOLUME_NAME = 'telegram-bot-files';
export const BOT_FILES_MOUNT_PATH = '/mnt/bot-files';
export const MAX_STORED_SIGNATURE_BYTES = 256 * 1024;
export class UnsupportedSignatureImageError extends Error {
}
export class SignatureUploadTooLargeError extends Error {
}
export class SignatureProcessingError extends Error {
}
const SIGNATURES_PATH = `${BOT_FILES_MOUNT_PATH}/signatures`;
const SIGNING_LOG_PATH = `${BOT_FILES_MOUNT_PATH}/signing.log`;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const MIME_EXTENSIONS = {
    'image/bmp': 'bmp',
    'image/gif': 'gif',
    'image/jpg': 'jpg',
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/tif': 'tiff',
    'image/tiff': 'tiff',
    'image/x-ms-bmp': 'bmp',
};
const isNotFoundError = (error) => typeof error === 'object' &&
    error !== null &&
    (('statusCode' in error && error.statusCode === 404) ||
        ('code' in error &&
            (error.code === 'ENOENT' || error.code === 'NOT_FOUND')));
const requireTelegramUserId = (userId) => {
    if (!Number.isSafeInteger(userId) || userId <= 0) {
        throw new Error('A valid Telegram user ID is required for signature storage');
    }
    return String(userId);
};
const getUserSignaturePath = (userId) => `${SIGNATURES_PATH}/${requireTelegramUserId(userId)}`;
const createDaytonaSignatureSandbox = async () => {
    const daytona = new Daytona();
    try {
        const volume = await daytona.v2.volumes.get(BOT_FILES_VOLUME_NAME, {
            create: true,
        });
        const image = await daytona.v2.images.pull('node:22-bookworm-slim', {
            name: 'telegram-bot-node-22',
            region: DAYTONA_US_REGION,
            timeoutSeconds: 300,
        });
        const sandbox = await daytona.v2.create(image.id, {
            region: DAYTONA_US_REGION,
            persistent: false,
            autoDelete: true,
            lifecyclePolicy: { timeoutSeconds: 900, onTimeout: 'delete' },
            networkPolicy: { blockAll: true },
            volumes: [
                { volumeId: volume.id, mountPath: BOT_FILES_MOUNT_PATH },
            ],
        });
        return {
            sandbox,
            dispose: async () => {
                try {
                    await daytona.v2.delete(sandbox);
                }
                finally {
                    await daytona.close();
                }
            },
        };
    }
    catch (error) {
        await daytona.close();
        throw error;
    }
};
const loadWorkerScript = async () => {
    const candidates = [
        new URL('./signature-image-worker.mjs', import.meta.url),
        new URL('../dist/signature-image-worker.mjs', import.meta.url),
    ];
    let lastError;
    for (const candidate of candidates) {
        try {
            return await readFile(candidate, 'utf8');
        }
        catch (error) {
            if (!isNotFoundError(error))
                throw error;
            lastError = error;
        }
    }
    throw new Error('Signature image processor is missing; run npm run build before starting the bot.', { cause: lastError });
};
const withSandbox = async (createSandbox, operation) => {
    const runtime = await createSandbox();
    let operationError;
    try {
        return await operation(runtime.sandbox);
    }
    catch (error) {
        operationError = error;
        throw error;
    }
    finally {
        try {
            await runtime.dispose();
        }
        catch (disposeError) {
            if (operationError !== undefined) {
                throw new AggregateError([operationError, disposeError], 'Signature sandbox operation and cleanup both failed');
            }
            throw disposeError;
        }
    }
};
const parseStoredSignerName = (text) => {
    const value = JSON.parse(text);
    if (typeof value !== 'object' ||
        value === null ||
        !('signerName' in value) ||
        typeof value.signerName !== 'string') {
        throw new Error('Stored signature metadata is invalid');
    }
    return validateSignerName(value.signerName);
};
const readStoredSignerName = async (sandbox, userId) => {
    try {
        return parseStoredSignerName(await sandbox.fs.readText(`${getUserSignaturePath(userId)}/signature.json`));
    }
    catch (error) {
        if (isNotFoundError(error))
            return undefined;
        throw error;
    }
};
const requirePng = (bytes) => {
    if (bytes.byteLength > MAX_STORED_SIGNATURE_BYTES ||
        !Buffer.from(bytes).subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
        throw new Error('The stored signature image is invalid');
    }
};
export const createSignatureStorage = (options = {}) => {
    const createSandbox = options.createSandbox ?? createDaytonaSignatureSandbox;
    const readProcessor = options.readWorkerScript ?? loadWorkerScript;
    return {
        async getSignerName(userId) {
            return withSandbox(createSandbox, async (sandbox) => {
                const signerName = await readStoredSignerName(sandbox, userId);
                if (!signerName)
                    return undefined;
                try {
                    await sandbox.fs.stat(`${getUserSignaturePath(userId)}/signature.png`);
                    return signerName;
                }
                catch (error) {
                    if (isNotFoundError(error))
                        return undefined;
                    throw error;
                }
            });
        },
        async getSignature(userId) {
            return withSandbox(createSandbox, async (sandbox) => {
                const signerName = await readStoredSignerName(sandbox, userId);
                if (!signerName)
                    return undefined;
                const image = Buffer.from(await sandbox.fs.readBytes(`${getUserSignaturePath(userId)}/signature.png`, { maxResponseBytes: MAX_STORED_SIGNATURE_BYTES }));
                requirePng(image);
                return { image, signerName };
            });
        },
        async setSignature(userId, signerNameInput, imageBytes, mimeType) {
            const signerName = validateSignerName(signerNameInput);
            const extension = MIME_EXTENSIONS[mimeType.toLowerCase()];
            if (!extension) {
                throw new UnsupportedSignatureImageError('Send a JPEG, PNG, BMP, GIF, or TIFF image with /setsignature.');
            }
            if (imageBytes.byteLength > MAX_TELEGRAM_FILE_BYTES) {
                throw new SignatureUploadTooLargeError('Telegram file exceeds the 10 MB limit');
            }
            await withSandbox(createSandbox, async (sandbox) => {
                const workerScript = await readProcessor();
                const temporaryDirectory = `/tmp/telegram-signature-${randomUUID()}`;
                const inputPath = `${temporaryDirectory}/original.${extension}`;
                const workerPath = `${temporaryDirectory}/processor.mjs`;
                const outputPath = `${temporaryDirectory}/signature.png`;
                await sandbox.fs.mkdir(temporaryDirectory, { mode: '0700' });
                try {
                    await sandbox.fs.writeBytes(inputPath, imageBytes);
                    await sandbox.fs.writeText(workerPath, workerScript);
                    const result = await sandbox.exec({ argv: ['node', workerPath, inputPath, outputPath] }, { executionTimeoutSeconds: 30 });
                    if (result.exitCode !== 0) {
                        throw new SignatureProcessingError('The image could not be processed. Send a supported image with visible ink.');
                    }
                    const processedImage = Buffer.from(await sandbox.fs.readBytes(outputPath, {
                        maxResponseBytes: MAX_STORED_SIGNATURE_BYTES,
                    }));
                    try {
                        requirePng(processedImage);
                    }
                    catch (error) {
                        throw new SignatureProcessingError('The image processor returned an invalid signature image.', { cause: error });
                    }
                    const userDirectory = getUserSignaturePath(userId);
                    await sandbox.fs.mkdir(SIGNATURES_PATH, { mode: '0700' });
                    await sandbox.fs.mkdir(userDirectory, { mode: '0700' });
                    await sandbox.fs.writeBytes(`${userDirectory}/signature.png`, processedImage, { atomic: true });
                    await sandbox.fs.writeText(`${userDirectory}/signature.json`, JSON.stringify({ signerName }), { atomic: true });
                }
                finally {
                    await sandbox.fs.remove(temporaryDirectory, { recursive: true });
                }
            });
        },
        async deleteSignature(userId) {
            return withSandbox(createSandbox, async (sandbox) => {
                const userDirectory = getUserSignaturePath(userId);
                try {
                    await sandbox.fs.remove(userDirectory, { recursive: true });
                    return true;
                }
                catch (error) {
                    if (isNotFoundError(error))
                        return false;
                    throw error;
                }
            });
        },
        async appendSigningLog(entry) {
            requireTelegramUserId(entry.userId);
            if (!/^[a-f0-9]{64}$/i.test(entry.sha256)) {
                throw new Error('The signing log entry has an invalid output hash');
            }
            if (!Number.isFinite(Date.parse(entry.timestamp))) {
                throw new Error('The signing log entry has an invalid timestamp');
            }
            const fileName = entry.fileName
                .replace(/[\\/\u0000-\u001f\u007f]/g, '_')
                .slice(0, 120);
            const line = JSON.stringify({
                userId: entry.userId,
                fileName,
                timestamp: entry.timestamp,
                sha256: entry.sha256.toLowerCase(),
            }) + '\n';
            await withSandbox(createSandbox, async (sandbox) => {
                let currentLog = '';
                try {
                    currentLog = await sandbox.fs.readText(SIGNING_LOG_PATH);
                }
                catch (error) {
                    if (!isNotFoundError(error))
                        throw error;
                }
                await sandbox.fs.writeText(SIGNING_LOG_PATH, currentLog + line, {
                    atomic: true,
                });
            });
        },
    };
};
export const signatureStorage = createSignatureStorage();
