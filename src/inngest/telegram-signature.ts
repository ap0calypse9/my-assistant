import { createHash, randomUUID } from 'node:crypto'
import { inngest } from './client.js'
import { isAllowedTelegramUser } from '../telegram-auth.js'
import {
  downloadTelegramFile,
  MAX_TELEGRAM_FILE_BYTES,
  sanitizeTelegramFileName,
  sendTelegramDocument,
  sendTelegramMessage,
  sendTelegramPhoto,
  TelegramFileTooLargeError,
} from '../telegram-api.js'
import {
  getPdfPageCount,
  InvalidSignaturePdfError,
  InvalidSignerNameError,
  parseSignatureInstructions,
  resolveSignatureTarget,
  stampPdfWithSignature,
  validateSignerName,
  type SignatureTarget,
} from '../pdf-signature.js'
import {
  signatureStorage,
  MAX_STORED_SIGNATURE_BYTES,
  SignatureProcessingError,
  SignatureUploadTooLargeError,
  UnsupportedSignatureImageError,
  type SignatureLogEntry,
} from '../signature-storage.js'
import type {
  TelegramAttachment,
  TelegramMessageEvent,
  TelegramSignatureCommand,
  TelegramSignatureConfirmation,
  TelegramSignatureLogEntry,
} from '../telegram-types.js'

const SIGNATURE_CONFIRMATION_TIMEOUT = '10m'
const SIGNATURE_REQUEST_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const SUPPORTED_SIGNATURE_MIME_TYPES = new Set([
  'image/bmp',
  'image/gif',
  'image/jpeg',
  'image/png',
  'image/tiff',
])

type StepRunner = {
  run: (id: string, handler: () => Promise<unknown>) => Promise<unknown>
}

type SignatureRequestSteps = StepRunner & {
  waitForEvent: (
    id: string,
    options: {
      event: 'telegram/signature.decision'
      if: string
      timeout: typeof SIGNATURE_CONFIRMATION_TIMEOUT
    },
  ) => Promise<unknown>
}

type ConfirmationSteps = StepRunner & {
  sendDecision: (decision: TelegramSignatureConfirmation) => Promise<void>
}

type SignatureRequestData = Omit<TelegramMessageEvent, 'attachment'> & {
  attachment: TelegramAttachment
  requestId: string
}

type SignatureStore = typeof signatureStorage

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isSignatureTarget = (value: unknown): value is SignatureTarget => {
  if (!isRecord(value)) return false
  if (
    typeof value.x !== 'number' ||
    !Number.isFinite(value.x) ||
    typeof value.y !== 'number' ||
    !Number.isFinite(value.y) ||
    typeof value.percentX !== 'number' ||
    !Number.isFinite(value.percentX) ||
    typeof value.percentY !== 'number' ||
    !Number.isFinite(value.percentY)
  ) {
    return false
  }
  if (value.kind === 'point') return true
  return (
    value.kind === 'field' &&
    typeof value.fieldWidth === 'number' &&
    Number.isFinite(value.fieldWidth) &&
    typeof value.label === 'string'
  )
}

const isSignatureRequest = (value: unknown): value is SignatureRequestData =>
  isRecord(value) &&
  typeof value.updateId === 'number' &&
  Number.isSafeInteger(value.updateId) &&
  (typeof value.chatId === 'number' || typeof value.chatId === 'string') &&
  typeof value.userId === 'number' &&
  Number.isSafeInteger(value.userId) &&
  value.userId > 0 &&
  value.chatType === 'private' &&
  typeof value.text === 'string' &&
  typeof value.requestId === 'string' &&
  SIGNATURE_REQUEST_ID_PATTERN.test(value.requestId) &&
  isRecord(value.attachment) &&
  typeof value.attachment.fileId === 'string' &&
  typeof value.attachment.fileName === 'string' &&
  typeof value.attachment.mimeType === 'string' &&
  (value.attachment.fileSize === undefined ||
    (typeof value.attachment.fileSize === 'number' &&
      Number.isSafeInteger(value.attachment.fileSize) &&
      value.attachment.fileSize >= 0))

const isSignatureCommand = (value: unknown): value is TelegramSignatureCommand =>
  isRecord(value) &&
  typeof value.updateId === 'number' &&
  Number.isSafeInteger(value.updateId) &&
  (typeof value.chatId === 'number' || typeof value.chatId === 'string') &&
  typeof value.userId === 'number' &&
  Number.isSafeInteger(value.userId) &&
  value.userId > 0 &&
  typeof value.chatType === 'string' &&
  (value.command === 'setsignature' ||
    value.command === 'mysignature' ||
    value.command === 'deletesignature') &&
  typeof value.argument === 'string' &&
  (value.attachment === undefined ||
    (isRecord(value.attachment) &&
      typeof value.attachment.fileId === 'string' &&
      typeof value.attachment.fileName === 'string' &&
      typeof value.attachment.mimeType === 'string' &&
      (value.attachment.fileSize === undefined ||
        (typeof value.attachment.fileSize === 'number' &&
          Number.isSafeInteger(value.attachment.fileSize) &&
          value.attachment.fileSize >= 0))))

const isSignatureConfirmation = (
  value: unknown,
): value is TelegramSignatureConfirmation =>
  isRecord(value) &&
  typeof value.updateId === 'number' &&
  Number.isSafeInteger(value.updateId) &&
  (typeof value.chatId === 'number' || typeof value.chatId === 'string') &&
  typeof value.userId === 'number' &&
  Number.isSafeInteger(value.userId) &&
  value.userId > 0 &&
  typeof value.requestId === 'string' &&
  SIGNATURE_REQUEST_ID_PATTERN.test(value.requestId) &&
  (value.action === 'confirm' || value.action === 'cancel')

const isSignatureLogEntry = (value: unknown): value is TelegramSignatureLogEntry =>
  isRecord(value) &&
  typeof value.updateId === 'number' &&
  Number.isSafeInteger(value.updateId) &&
  typeof value.userId === 'number' &&
  Number.isSafeInteger(value.userId) &&
  value.userId > 0 &&
  typeof value.fileName === 'string' &&
  typeof value.timestamp === 'string' &&
  Number.isFinite(Date.parse(value.timestamp)) &&
  typeof value.sha256 === 'string' &&
  /^[a-f0-9]{64}$/i.test(value.sha256)

const replyWithSignatureInstructions = (chatId: number | string) =>
  sendTelegramMessage(
    chatId,
    'Please resend the PDF with a caption like “Sign page 2” to detect a labeled signature line. If no single line can be detected, use “Sign page 2 at x=50%, y=25%” (percentages from the page’s top-left; the point is the image center, from 15% to 85%). To place the image at a page corner instead, say “Sign page 2 at bottom-right corner”.',
  )

const replyWithSignatureUsage = (chatId: number | string) =>
  sendTelegramMessage(
    chatId,
    'Send a JPEG, PNG, BMP, GIF, or TIFF image with the caption /setsignature Jane Doe.',
  )

const normalizeSignatureMimeType = (attachment: TelegramAttachment) => {
  const mimeType = attachment.mimeType.toLowerCase()
  if (SUPPORTED_SIGNATURE_MIME_TYPES.has(mimeType)) return mimeType
  if (mimeType !== 'application/octet-stream') return undefined

  const extension = attachment.fileName.toLowerCase().split('.').at(-1)
  const byExtension: Record<string, string> = {
    bmp: 'image/bmp',
    gif: 'image/gif',
    jpeg: 'image/jpeg',
    jpg: 'image/jpeg',
    tif: 'image/tiff',
    tiff: 'image/tiff',
    png: 'image/png',
  }
  return extension ? byExtension[extension] : undefined
}

export const runTelegramSignatureCommand = async (
  data: unknown,
  step: StepRunner,
  storage: SignatureStore = signatureStorage,
): Promise<void> => {
  if (!isSignatureCommand(data)) {
    throw new Error('Telegram signature command has an invalid payload')
  }
  if (!isAllowedTelegramUser(data.userId)) {
    throw new Error('Telegram signature command is not authorized')
  }
  if (data.chatType !== 'private') {
    await step.run('require-private-signature-chat', () =>
      sendTelegramMessage(
        data.chatId,
        'Please use signature commands in a private chat with me.',
      ),
    )
    return
  }

  if (data.command === 'setsignature') {
    if (!data.attachment || !data.argument) {
      await step.run('send-signature-setup-usage', () =>
        replyWithSignatureUsage(data.chatId),
      )
      return
    }

    let signerName: string
    try {
      signerName = validateSignerName(data.argument)
    } catch (error) {
      if (!(error instanceof InvalidSignerNameError)) throw error
      await step.run('reject-invalid-signature-name', () =>
        sendTelegramMessage(
          data.chatId,
          'Use a signer name between 1 and 60 printable characters, for example /setsignature Jane Doe.',
        ),
      )
      return
    }

    const mimeType = normalizeSignatureMimeType(data.attachment)
    if (!mimeType) {
      await step.run('reject-unsupported-signature-image', () =>
        replyWithSignatureUsage(data.chatId),
      )
      return
    }
    if (
      data.attachment.fileSize !== undefined &&
      data.attachment.fileSize > MAX_TELEGRAM_FILE_BYTES
    ) {
      await step.run('reject-large-signature-image', () =>
        sendTelegramMessage(data.chatId, 'Signature images must be 10 MB or smaller.'),
      )
      return
    }

    const result = await step.run('store-user-signature', async () => {
      try {
        const image = await downloadTelegramFile(data.attachment!)
        await storage.setSignature(
          data.userId,
          signerName,
          image,
          mimeType,
        )
        return { ok: true as const }
      } catch (error) {
        if (
          error instanceof TelegramFileTooLargeError ||
          error instanceof SignatureUploadTooLargeError
        ) {
          return { ok: false as const, reason: 'too-large' as const }
        }
        if (
          error instanceof SignatureProcessingError ||
          error instanceof UnsupportedSignatureImageError
        ) {
          return { ok: false as const, reason: 'invalid-image' as const }
        }
        throw error
      }
    })

    if (isRecord(result) && result.reason === 'too-large') {
      await step.run('report-large-signature-image', () =>
        sendTelegramMessage(data.chatId, 'Signature images must be 10 MB or smaller.'),
      )
      return
    }
    if (isRecord(result) && result.reason === 'invalid-image') {
      await step.run('report-invalid-signature-image', () =>
        sendTelegramMessage(
          data.chatId,
          'I could not process that image. Send a clear JPEG, PNG, BMP, GIF, or TIFF with visible ink on a light background.',
        ),
      )
      return
    }

    await step.run('confirm-signature-saved', () =>
      sendTelegramMessage(
        data.chatId,
        `Your signature for ${signerName} is saved. Use /mysignature to review it or /deletesignature to remove it.`,
      ),
    )
    return
  }

  if (data.command === 'mysignature') {
    const result = await step.run('send-stored-signature', async () => {
      const signature = await storage.getSignature(data.userId)
      if (!signature) return { found: false as const }
      await sendTelegramPhoto(data.chatId, {
        bytes: signature.image,
        fileName: 'signature.png',
        caption: `Stored signature for ${signature.signerName}`,
      })
      return { found: true as const }
    })
    if (isRecord(result) && result.found === false) {
      await step.run('report-missing-signature', () =>
        sendTelegramMessage(
          data.chatId,
          'You do not have a saved signature yet. Send an image with /setsignature Jane Doe.',
        ),
      )
    }
    return
  }

  const result = await step.run('delete-stored-signature', () =>
    storage.deleteSignature(data.userId),
  )
  await step.run('confirm-signature-deletion', () =>
    sendTelegramMessage(
      data.chatId,
      result
        ? 'Your saved signature has been deleted.'
        : 'You do not have a saved signature to delete.',
    ),
  )
}

export const runTelegramSignatureRequest = async (
  data: unknown,
  step: SignatureRequestSteps,
  storage: SignatureStore = signatureStorage,
): Promise<void> => {
  if (!isSignatureRequest(data)) {
    throw new Error('Telegram signature request has an invalid payload')
  }
  if (!isAllowedTelegramUser(data.userId)) {
    throw new Error('Telegram signature request is not authorized')
  }

  const fileName = sanitizeTelegramFileName(data.attachment.fileName)
  if (
    !fileName.toLowerCase().endsWith('.pdf') ||
    data.attachment.mimeType !== 'application/pdf'
  ) {
    await step.run('reject-non-pdf-signature-request', () =>
      sendTelegramMessage(data.chatId, 'I can only stamp PDF files.'),
    )
    return
  }

  const instructions = parseSignatureInstructions(data.text)
  if (!instructions) {
    await step.run('request-signature-placement', () =>
      replyWithSignatureInstructions(data.chatId),
    )
    return
  }

  if (
    data.attachment.fileSize !== undefined &&
    data.attachment.fileSize > MAX_TELEGRAM_FILE_BYTES
  ) {
    await step.run('reject-large-signature-pdf', () =>
      sendTelegramMessage(data.chatId, 'PDF files must be 10 MB or smaller.'),
    )
    return
  }

  const signerName = await step.run('load-user-signature-name', () =>
    storage.getSignerName(data.userId),
  )
  if (typeof signerName !== 'string') {
    await step.run('report-missing-user-signature', () =>
      sendTelegramMessage(
        data.chatId,
        'You do not have a saved signature. Send an image with /setsignature Jane Doe first.',
      ),
    )
    return
  }

  let pageCount: number
  let target: SignatureTarget | undefined
  try {
    const result = await step.run('inspect-signature-pdf', async () => {
      const pdfBytes = await downloadTelegramFile(data.attachment)
      const pageCount = await getPdfPageCount(pdfBytes)
      const target =
        instructions.placement === 'corner' ||
        instructions.pageNumber > pageCount
          ? undefined
          : await resolveSignatureTarget(
              pdfBytes,
              instructions.pageNumber,
              instructions.placement === 'point'
                ? instructions.coordinates
                : undefined,
            )
      return { pageCount, target: target ?? null }
    })
    if (
      !isRecord(result) ||
      typeof result.pageCount !== 'number' ||
      !Number.isSafeInteger(result.pageCount) ||
      result.pageCount < 1 ||
      (result.target !== null && !isSignatureTarget(result.target))
    ) {
      throw new Error('Signature PDF inspection returned an invalid page count')
    }
    pageCount = result.pageCount
    target = result.target === null ? undefined : result.target
  } catch (error) {
    if (!(error instanceof InvalidSignaturePdfError)) throw error
    await step.run('reject-invalid-signature-pdf', () =>
      sendTelegramMessage(data.chatId, 'I could not read that PDF.'),
    )
    return
  }

  if (instructions.pageNumber > pageCount) {
    await step.run('reject-invalid-signature-page', () =>
      sendTelegramMessage(
        data.chatId,
        `That PDF has ${pageCount} page${pageCount === 1 ? '' : 's'}. Please resend it with a valid page number.`,
      ),
    )
    return
  }

  if (instructions.placement === 'auto' && !target) {
    await step.run('request-manual-signature-point', () =>
      sendTelegramMessage(
        data.chatId,
        `I could not identify one clear labeled signature line on page ${instructions.pageNumber}. Please resend the PDF with a caption like “Sign page ${instructions.pageNumber} at x=50%, y=25%”. The coordinates are percentages from the page’s top-left and mark the center of the signature image (15% to 85%).`,
      ),
    )
    return
  }

  if (instructions.placement === 'point' && target?.kind !== 'point') {
    throw new Error('The requested signature point could not be resolved')
  }

  const metadataPosition = instructions.position ?? 'bottom-right'
  const placementDescription =
    target?.kind === 'field'
      ? `the detected “${target.label}” signature line (approximately x=${Math.round(target.percentX)}%, y=${Math.round(target.percentY)}% from the page’s top-left)`
      : target?.kind === 'point'
        ? `the requested point (x=${target.percentX}%, y=${target.percentY}% from the page’s top-left; image center)`
        : `${metadataPosition} corner`

  await step.run('send-signature-confirmation-request', () =>
    sendTelegramMessage(
      data.chatId,
      `Ready to apply your saved signature for ${signerName} to ${fileName}, page ${instructions.pageNumber}, at ${placementDescription}. The signer/date stamp will remain at the ${metadataPosition} corner. This is a visible image stamp, not a cryptographic signature. Reply /confirm ${data.requestId} to proceed or /cancel ${data.requestId} to cancel. The request expires in 10 minutes.`,
    ),
  )

  const decision = await step.waitForEvent('wait-for-signature-decision', {
    event: 'telegram/signature.decision',
    if: 'async.data.requestId == event.data.requestId && async.data.userId == event.data.userId && async.data.chatId == event.data.chatId',
    timeout: SIGNATURE_CONFIRMATION_TIMEOUT,
  })

  if (!decision) {
    await step.run('notify-signature-request-expired', () =>
      sendTelegramMessage(
        data.chatId,
        'The signature request expired without confirmation. Please upload the PDF again if you still want to proceed.',
      ),
    )
    return
  }

  const decisionData = isRecord(decision) ? decision.data : undefined
  if (
    !isSignatureConfirmation(decisionData) ||
    decisionData.requestId !== data.requestId ||
    decisionData.userId !== data.userId ||
    String(decisionData.chatId) !== String(data.chatId)
  ) {
    throw new Error('Telegram signature decision did not match its request')
  }

  if (decisionData.action === 'cancel') {
    await step.run('confirm-signature-cancellation', () =>
      sendTelegramMessage(data.chatId, 'Signature request canceled.'),
    )
    return
  }

  await step.run('stamp-and-send-signature-pdf', async () => {
    const signature = await storage.getSignature(data.userId)
    if (!signature) {
      await sendTelegramMessage(
        data.chatId,
        'Your saved signature is no longer available. Run /setsignature again before signing.',
      )
      return
    }
    if (signature.image.byteLength > MAX_STORED_SIGNATURE_BYTES) {
      throw new Error('Stored signature image exceeds the size limit')
    }

    const pdfBytes = await downloadTelegramFile(data.attachment)
    const timestamp = new Date().toISOString()
    const signedPdf = await stampPdfWithSignature(
      pdfBytes,
      signature.image,
      {
        pageNumber: instructions.pageNumber,
        position: metadataPosition,
        signerName: signature.signerName,
        timestamp,
        ...(target ? { target } : {}),
      },
    )
    const outputFileName = `stamped-${fileName}`
    const sha256 = createHash('sha256').update(signedPdf).digest('hex')
    await sendTelegramDocument(data.chatId, {
      bytes: signedPdf,
      fileName: outputFileName,
      mimeType: 'application/pdf',
      caption: 'Visible signature-image stamp; not a cryptographic signature.',
    })
    await inngest.send({
      id: `signature-log-${data.updateId}`,
      name: 'telegram/signature.logged',
      data: {
        updateId: data.updateId,
        userId: data.userId,
        fileName: outputFileName,
        timestamp,
        sha256,
      } satisfies TelegramSignatureLogEntry,
    })
  })
}

export const runTelegramSignatureConfirmation = async (
  data: unknown,
  step: ConfirmationSteps,
): Promise<void> => {
  if (!isSignatureConfirmation(data)) {
    throw new Error('Telegram signature confirmation has an invalid payload')
  }
  if (!isAllowedTelegramUser(data.userId)) {
    throw new Error('Telegram signature confirmation is not authorized')
  }

  await step.sendDecision(data)
  await step.run('acknowledge-signature-decision', () =>
    sendTelegramMessage(
      data.chatId,
      data.action === 'confirm'
        ? 'Confirmation received. I will continue if the request is still active and belongs to you.'
        : 'Cancellation received. I will cancel the request if it is still active and belongs to you.',
    ),
  )
}

export const runTelegramSignatureLog = async (
  data: unknown,
  step: StepRunner,
  storage: SignatureStore = signatureStorage,
): Promise<void> => {
  if (!isSignatureLogEntry(data)) {
    throw new Error('Telegram signature log event has an invalid payload')
  }
  if (!isAllowedTelegramUser(data.userId)) {
    throw new Error('Telegram signature log event is not authorized')
  }

  const entry: SignatureLogEntry = {
    userId: data.userId,
    fileName: sanitizeTelegramFileName(data.fileName),
    timestamp: data.timestamp,
    sha256: data.sha256,
  }
  await step.run('append-signature-log-entry', () =>
    storage.appendSigningLog(entry),
  )
}

export const telegramSignatureFunction = inngest.createFunction(
  {
    id: 'telegram-signature',
    concurrency: [{ key: 'event.data.chatId', limit: 1 }],
    triggers: [
      { event: 'telegram/signature.requested' },
      { event: 'telegram/signature.command' },
    ],
  },
  async ({ event, step }) => {
    if (event.name === 'telegram/signature.command') {
      return runTelegramSignatureCommand(
        event.data,
        { run: (id, handler) => step.run(id, handler) },
      )
    }
    return runTelegramSignatureRequest(event.data, {
      run: (id, handler) => step.run(id, handler),
      waitForEvent: (id, options) => step.waitForEvent(id, options),
    })
  },
)

export const telegramSignatureConfirmationFunction = inngest.createFunction(
  {
    id: 'telegram-signature-confirmation',
    triggers: { event: 'telegram/signature.confirmation' },
  },
  async ({ event, step }) =>
    runTelegramSignatureConfirmation(event.data, {
      run: (id, handler) => step.run(id, handler),
      sendDecision: async (decision) => {
        await step.run('deliver-signature-decision', () =>
          inngest.send({
            id: `${decision.updateId}-${decision.action}`,
            name: 'telegram/signature.decision',
            data: decision,
          }),
        )
      },
    }),
)

export const telegramSignatureLogFunction = inngest.createFunction(
  {
    id: 'telegram-signature-log',
    concurrency: [{ limit: 1 }],
    triggers: { event: 'telegram/signature.logged' },
  },
  async ({ event, step }) =>
    runTelegramSignatureLog(
      event.data,
      { run: (id, handler) => step.run(id, handler) },
    ),
)

export const createSignatureRequestId = () => randomUUID()
