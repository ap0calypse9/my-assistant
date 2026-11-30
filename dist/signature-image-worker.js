import { readFile, writeFile } from 'node:fs/promises';
import { Jimp, JimpMime } from 'jimp';
export const MAX_SIGNATURE_IMAGE_PIXELS = 20_000_000;
export const MAX_SIGNATURE_IMAGE_BYTES = 256 * 1024;
export class InvalidSignatureImageError extends Error {
    reason;
    constructor(message, reason) {
        super(message);
        this.reason = reason;
    }
}
const scaleDownToFit = (image, maxWidth, maxHeight) => {
    const scale = Math.min(1, maxWidth / image.bitmap.width, maxHeight / image.bitmap.height);
    if (scale < 1) {
        image.resize({
            w: Math.max(1, Math.floor(image.bitmap.width * scale)),
            h: Math.max(1, Math.floor(image.bitmap.height * scale)),
        });
    }
};
export const processSignatureImage = async (input) => {
    let image;
    try {
        image = await Jimp.read(input, {
            'image/bmp': {
                maxResolutionInMP: MAX_SIGNATURE_IMAGE_PIXELS / 1_000_000,
            },
            'image/gif': {
                maxResolutionInMP: MAX_SIGNATURE_IMAGE_PIXELS / 1_000_000,
            },
            'image/jpeg': {
                maxResolutionInMP: MAX_SIGNATURE_IMAGE_PIXELS / 1_000_000,
            },
            'image/png': {
                maxResolutionInMP: MAX_SIGNATURE_IMAGE_PIXELS / 1_000_000,
            },
            'image/tiff': {
                maxResolutionInMP: MAX_SIGNATURE_IMAGE_PIXELS / 1_000_000,
            },
        });
    }
    catch {
        throw new InvalidSignatureImageError('The image could not be decoded. Send a supported image with visible ink.', 'decode-failed');
    }
    const { width, height, data } = image.bitmap;
    if (width < 1 ||
        height < 1 ||
        width * height > MAX_SIGNATURE_IMAGE_PIXELS) {
        throw new InvalidSignatureImageError('The image dimensions are too large to process.', 'dimensions-too-large');
    }
    let minX = width;
    let minY = height;
    let maxX = -1;
    let maxY = -1;
    for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) {
            const offset = (y * width + x) * 4;
            const red = data[offset];
            const green = data[offset + 1];
            const blue = data[offset + 2];
            const existingAlpha = data[offset + 3];
            const brightness = red * 0.299 + green * 0.587 + blue * 0.114;
            const backgroundOpacity = brightness <= 170
                ? 255
                : brightness >= 238
                    ? 0
                    : Math.round(((238 - brightness) / 68) * 255);
            const alpha = Math.round((existingAlpha * backgroundOpacity) / 255);
            data[offset + 3] = alpha;
            if (alpha > 8) {
                minX = Math.min(minX, x);
                minY = Math.min(minY, y);
                maxX = Math.max(maxX, x);
                maxY = Math.max(maxY, y);
            }
        }
    }
    if (maxX < minX || maxY < minY) {
        throw new InvalidSignatureImageError('No visible signature marks were found in the image.', 'no-visible-ink');
    }
    image.crop({
        x: minX,
        y: minY,
        w: maxX - minX + 1,
        h: maxY - minY + 1,
    });
    scaleDownToFit(image, 1200, 400);
    let output = await image.getBuffer(JimpMime.png);
    if (output.byteLength > MAX_SIGNATURE_IMAGE_BYTES) {
        scaleDownToFit(image, 800, 267);
        output = await image.getBuffer(JimpMime.png);
    }
    if (output.byteLength > MAX_SIGNATURE_IMAGE_BYTES) {
        throw new InvalidSignatureImageError('The processed signature is too large. Send a simpler image.', 'output-too-large');
    }
    return output;
};
let workerStage = 'startup';
const SAFE_ERROR_NAMES = new Set([
    'AggregateError',
    'Error',
    'RangeError',
    'ReferenceError',
    'SyntaxError',
    'SystemError',
    'TypeError',
    'URIError',
]);
const SAFE_ERROR_CODES = new Set([
    'EACCES',
    'EISDIR',
    'ELOOP',
    'EMFILE',
    'ENOENT',
    'ENOTDIR',
    'ENOSPC',
    'EPERM',
    'ERR_BUFFER_OUT_OF_BOUNDS',
    'ERR_INVALID_ARG_TYPE',
    'ERR_OUT_OF_RANGE',
]);
const getSafeErrorName = (error) => error instanceof Error && SAFE_ERROR_NAMES.has(error.name)
    ? error.name
    : 'UnknownError';
const getSafeErrorCode = (error) => {
    if (typeof error !== 'object' ||
        error === null ||
        !('code' in error) ||
        typeof error.code !== 'string' ||
        !SAFE_ERROR_CODES.has(error.code)) {
        return 'OTHER_CODE';
    }
    return error.code;
};
const runWorker = async () => {
    const [inputPath, outputPath] = process.argv.slice(2);
    if (!inputPath || !outputPath) {
        throw new Error('The image processor requires input and output paths');
    }
    workerStage = 'read-input';
    const input = await readFile(inputPath);
    workerStage = 'process-image';
    const output = await processSignatureImage(input);
    workerStage = 'write-output';
    await writeFile(outputPath, output, { mode: 0o600 });
};
const workerScriptName = process.argv[1]?.split(/[\\/]/).at(-1);
if (workerScriptName === 'signature-image-worker.ts' ||
    workerScriptName === 'signature-image-worker.cjs' ||
    workerScriptName === 'processor.cjs') {
    runWorker().catch((error) => {
        const reason = error instanceof InvalidSignatureImageError
            ? error.reason
            : 'processor-failed';
        process.stdout.write(`SIGNATURE_IMAGE_ERROR:${reason}\n`);
        if (!(error instanceof InvalidSignatureImageError)) {
            process.stdout.write(`SIGNATURE_IMAGE_STAGE:${workerStage}\n` +
                `SIGNATURE_IMAGE_ERROR_NAME:${getSafeErrorName(error)}\n` +
                `SIGNATURE_IMAGE_ERROR_CODE:${getSafeErrorCode(error)}\n`);
        }
        console.error(error instanceof InvalidSignatureImageError
            ? error.message
            : 'Signature image processing failed.');
        process.exitCode = 1;
    });
}
