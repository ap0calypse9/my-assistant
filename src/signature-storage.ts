import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { Daytona } from '@daytona/sdk'
import type { Sandbox } from '@daytona/sdk/v0'
import { getDaytonaTarget } from './daytona-config.js'
import { validateSignerName } from './pdf-signature.js'
import { MAX_TELEGRAM_FILE_BYTES } from './telegram-api.js'

export const BOT_FILES_VOLUME_NAME = 'telegram-bot-files'
export const BOT_FILES_MOUNT_PATH = '/mnt/bot-files'
export const MAX_STORED_SIGNATURE_BYTES = 256 * 1024

export class UnsupportedSignatureImageError extends Error {}
export class SignatureUploadTooLargeError extends Error {}
type SignatureProcessingFailureReason =
  | 'decode-failed'
  | 'dimensions-too-large'
  | 'no-visible-ink'
  | 'output-too-large'
  | 'processor-failed'
  | 'invalid-output'

export class SignatureProcessingError extends Error {
  constructor(
    message: string,
    readonly reason: SignatureProcessingFailureReason = 'processor-failed',
    options?: ErrorOptions,
  ) {
    super(message, options)
  }
}

type SignatureProcessingDiagnostics = {
  reason: SignatureProcessingFailureReason
  stage?: 'startup' | 'read-input' | 'process-image' | 'write-output'
  errorName?: string
  errorCode?: string
}

const getWorkerDiagnostics = (
  output: string,
): SignatureProcessingDiagnostics => {
  const reason = output.match(
    /^SIGNATURE_IMAGE_ERROR:([a-z-]+)$/m,
  )?.[1]
  const stageValue = output.match(
    /^SIGNATURE_IMAGE_STAGE:(startup|read-input|process-image|write-output)$/m,
  )?.[1]
  const errorName = output.match(
    /^SIGNATURE_IMAGE_ERROR_NAME:([A-Za-z][A-Za-z0-9]{0,39})$/m,
  )?.[1]
  const errorCode = output.match(
    /^SIGNATURE_IMAGE_ERROR_CODE:([A-Z0-9_]{1,40})$/m,
  )?.[1]

  let safeReason: SignatureProcessingFailureReason
  let stage: SignatureProcessingDiagnostics['stage']
  switch (reason) {
    case 'decode-failed':
    case 'dimensions-too-large':
    case 'no-visible-ink':
    case 'output-too-large':
      safeReason = reason
      break
    default:
      safeReason = 'processor-failed'
  }

  switch (stageValue) {
    case 'startup':
    case 'read-input':
    case 'process-image':
    case 'write-output':
      stage = stageValue
      break
  }

  return {
    reason: safeReason,
    ...(stage ? { stage } : {}),
    ...(errorName ? { errorName } : {}),
    ...(errorCode ? { errorCode } : {}),
  }
}

const SIGNING_LOG_PATH = `${BOT_FILES_MOUNT_PATH}/signing.log`
const SIGNATURE_IMAGE_PATH = `${BOT_FILES_MOUNT_PATH}/signature.png`
const SIGNATURE_METADATA_PATH = `${BOT_FILES_MOUNT_PATH}/signature.json`
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const MIME_EXTENSIONS: Record<string, string> = {
  'image/bmp': 'bmp',
  'image/gif': 'gif',
  'image/jpg': 'jpg',
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/tif': 'tiff',
  'image/tiff': 'tiff',
  'image/x-ms-bmp': 'bmp',
}

type SignatureSandbox = Pick<Sandbox, 'process' | 'fs'>

export type SignatureSandboxRuntime = {
  sandbox: SignatureSandbox
  dispose: () => Promise<void>
}

export type SignatureSandboxFactory = (
  subpath?: string,
) => Promise<SignatureSandboxRuntime>

export type StoredSignature = {
  image: Buffer
  signerName: string
}

export type SignatureLogEntry = {
  userId: number
  fileName: string
  timestamp: string
  sha256: string
}

type DaytonaSignatureClient = Pick<Daytona, 'close'> & {
  v0: Pick<Daytona['v0'], 'volume' | 'create' | 'delete'>
}

const isNotFoundError = (error: unknown) =>
  typeof error === 'object' &&
  error !== null &&
  (('statusCode' in error && error.statusCode === 404) ||
    ('code' in error &&
      (error.code === 'ENOENT' || error.code === 'NOT_FOUND')))

const requireTelegramUserId = (userId: number) => {
  if (!Number.isSafeInteger(userId) || userId <= 0) {
    throw new Error('A valid Telegram user ID is required for signature storage')
  }
  return String(userId)
}

const getUserSignaturePath = (userId: number) =>
  `users/${requireTelegramUserId(userId)}`

const createDaytonaSignatureSandbox = (
  createClient: () => DaytonaSignatureClient = () => new Daytona(),
): SignatureSandboxFactory => async (subpath) => {
  const daytona = createClient()

  try {
    const volume = await daytona.v0.volume.get(BOT_FILES_VOLUME_NAME, false)
    if (volume.state !== 'ready') {
      throw new Error(
        `Daytona volume ${BOT_FILES_VOLUME_NAME} is not ready for mounting`,
      )
    }
    const sandbox = await daytona.v0.create({
      language: 'typescript',
      target: getDaytonaTarget(),
      ephemeral: true,
      ttlMinutes: 15,
      networkBlockAll: true,
      volumes: [
        {
          volumeId: volume.id,
          mountPath: BOT_FILES_MOUNT_PATH,
          ...(subpath ? { subpath } : {}),
        },
      ],
    })

    return {
      sandbox,
      dispose: async () => {
        try {
          await daytona.v0.delete(sandbox, 60, true)
        } finally {
          await daytona.close()
        }
      },
    }
  } catch (error) {
    await daytona.close()
    throw error
  }
}

const loadWorkerScript = async () => {
  const candidates = [
    new URL('./signature-image-worker.cjs', import.meta.url),
    new URL('../dist/signature-image-worker.cjs', import.meta.url),
  ]
  let lastError: unknown

  for (const candidate of candidates) {
    try {
      return await readFile(candidate, 'utf8')
    } catch (error) {
      if (!isNotFoundError(error)) throw error
      lastError = error
    }
  }

  throw new Error(
    'Signature image processor is missing; run npm run build before starting the bot.',
    { cause: lastError },
  )
}

const withSandbox = async <T>(
  createSandbox: SignatureSandboxFactory,
  operation: (sandbox: SignatureSandbox) => Promise<T>,
  subpath?: string,
): Promise<T> => {
  const runtime = await createSandbox(subpath)
  let operationError: unknown

  try {
    return await operation(runtime.sandbox)
  } catch (error) {
    operationError = error
    throw error
  } finally {
    try {
      await runtime.dispose()
    } catch (disposeError) {
      if (operationError !== undefined) {
        throw new AggregateError(
          [operationError, disposeError],
          'Signature sandbox operation and cleanup both failed',
        )
      }
      throw disposeError
    }
  }
}

const parseStoredSignerName = (text: string) => {
  const value: unknown = JSON.parse(text)
  if (
    typeof value !== 'object' ||
    value === null ||
    !('signerName' in value) ||
    typeof value.signerName !== 'string'
  ) {
    throw new Error('Stored signature metadata is invalid')
  }
  return validateSignerName(value.signerName)
}

const readStoredSignerName = async (sandbox: SignatureSandbox) => {
  try {
    const bytes = await sandbox.fs.downloadFile(SIGNATURE_METADATA_PATH)
    return parseStoredSignerName(bytes.toString('utf8'))
  } catch (error) {
    if (isNotFoundError(error)) return undefined
    throw error
  }
}

const requirePng = (bytes: Uint8Array) => {
  if (
    bytes.byteLength > MAX_STORED_SIGNATURE_BYTES ||
    !Buffer.from(bytes).subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)
  ) {
    throw new Error('The stored signature image is invalid')
  }
}

const uploadFile = (
  sandbox: SignatureSandbox,
  path: string,
  bytes: Uint8Array | string,
) =>
  sandbox.fs.uploadFile(Buffer.from(bytes), path)

const removeIfPresent = async (sandbox: SignatureSandbox, path: string) => {
  try {
    await sandbox.fs.deleteFile(path)
    return true
  } catch (error) {
    if (isNotFoundError(error)) return false
    throw error
  }
}

export const createSignatureStorage = (options: {
  createSandbox?: SignatureSandboxFactory
  createDaytonaClient?: () => DaytonaSignatureClient
  readWorkerScript?: () => Promise<string>
} = {}) => {
  const createSandbox =
    options.createSandbox ??
    createDaytonaSignatureSandbox(options.createDaytonaClient)
  const readProcessor = options.readWorkerScript ?? loadWorkerScript

  return {
    async getSignerName(userId: number): Promise<string | undefined> {
      return withSandbox(
        createSandbox,
        async (sandbox) => {
          const signerName = await readStoredSignerName(sandbox)
          if (!signerName) return undefined
          try {
            const image = await sandbox.fs.downloadFile(SIGNATURE_IMAGE_PATH)
            requirePng(image)
            return signerName
          } catch (error) {
            if (isNotFoundError(error)) return undefined
            throw error
          }
        },
        getUserSignaturePath(userId),
      )
    },

    async getSignature(userId: number): Promise<StoredSignature | undefined> {
      return withSandbox(
        createSandbox,
        async (sandbox) => {
          const signerName = await readStoredSignerName(sandbox)
          if (!signerName) return undefined
          const image = Buffer.from(
            await sandbox.fs.downloadFile(SIGNATURE_IMAGE_PATH),
          )
          requirePng(image)
          return { image, signerName }
        },
        getUserSignaturePath(userId),
      )
    },

    async setSignature(
      userId: number,
      signerNameInput: string,
      imageBytes: Uint8Array,
      mimeType: string,
    ): Promise<void> {
      const signerName = validateSignerName(signerNameInput)
      const extension = MIME_EXTENSIONS[mimeType.toLowerCase()]
      if (!extension) {
        throw new UnsupportedSignatureImageError(
          'Send a JPEG, PNG, BMP, GIF, or TIFF image with /setsignature.',
        )
      }
      if (imageBytes.byteLength > MAX_TELEGRAM_FILE_BYTES) {
        throw new SignatureUploadTooLargeError(
          'Telegram file exceeds the 10 MB limit',
        )
      }

      await withSandbox(
        createSandbox,
        async (sandbox) => {
          const workerScript = await readProcessor()
          const temporaryDirectory = `/tmp/telegram-signature-${randomUUID()}`
          const inputPath = `${temporaryDirectory}/original.${extension}`
          const workerPath = `${temporaryDirectory}/processor.cjs`
          const outputPath = `${temporaryDirectory}/signature.png`

          await sandbox.fs.createFolder(temporaryDirectory, '700')
          try {
            await uploadFile(sandbox, inputPath, imageBytes)
            await uploadFile(sandbox, workerPath, workerScript)
            const result = await sandbox.process.executeCommand(
              `node ${workerPath} ${inputPath} ${outputPath}`,
              undefined,
              undefined,
              30,
            )
            if (result.exitCode !== 0) {
              const diagnostics = getWorkerDiagnostics(
                typeof result.result === 'string' ? result.result : '',
              )
              console.error('Signature image processing rejected', {
                ...diagnostics,
                mimeType: mimeType.toLowerCase(),
                byteCount: imageBytes.byteLength,
              })
              throw new SignatureProcessingError(
                'The image could not be processed. Send a supported image with visible ink.',
                diagnostics.reason,
              )
            }

            const processedImage = Buffer.from(
              await sandbox.fs.downloadFile(outputPath),
            )
            try {
              requirePng(processedImage)
            } catch (error) {
              console.error('Signature image processing rejected', {
                reason: 'invalid-output',
                mimeType: mimeType.toLowerCase(),
                byteCount: imageBytes.byteLength,
              })
              throw new SignatureProcessingError(
                'The image processor returned an invalid signature image.',
                'invalid-output',
                { cause: error },
              )
            }

            await uploadFile(sandbox, SIGNATURE_IMAGE_PATH, processedImage)
            await uploadFile(
              sandbox,
              SIGNATURE_METADATA_PATH,
              JSON.stringify({ signerName }),
            )
          } finally {
            await sandbox.fs.deleteFile(temporaryDirectory, true)
          }
        },
        getUserSignaturePath(userId),
      )
    },

    async deleteSignature(userId: number): Promise<boolean> {
      return withSandbox(
        createSandbox,
        async (sandbox) => {
          const imageRemoved = await removeIfPresent(
            sandbox,
            SIGNATURE_IMAGE_PATH,
          )
          const metadataRemoved = await removeIfPresent(
            sandbox,
            SIGNATURE_METADATA_PATH,
          )
          return imageRemoved || metadataRemoved
        },
        getUserSignaturePath(userId),
      )
    },

    async appendSigningLog(entry: SignatureLogEntry): Promise<void> {
      requireTelegramUserId(entry.userId)
      if (!/^[a-f0-9]{64}$/i.test(entry.sha256)) {
        throw new Error('The signing log entry has an invalid output hash')
      }
      if (!Number.isFinite(Date.parse(entry.timestamp))) {
        throw new Error('The signing log entry has an invalid timestamp')
      }
      const fileName = entry.fileName
        .replace(/[\\/\u0000-\u001f\u007f]/g, '_')
        .slice(0, 120)
      const line =
        JSON.stringify({
          userId: entry.userId,
          fileName,
          timestamp: entry.timestamp,
          sha256: entry.sha256.toLowerCase(),
        }) + '\n'

      await withSandbox(createSandbox, async (sandbox) => {
        let currentLog = ''
        try {
          currentLog = (await sandbox.fs.downloadFile(SIGNING_LOG_PATH)).toString(
            'utf8',
          )
        } catch (error) {
          if (!isNotFoundError(error)) throw error
        }
        await uploadFile(sandbox, SIGNING_LOG_PATH, currentLog + line)
      })
    },
  }
}

export const signatureStorage = createSignatureStorage()
