import type { TelegramAttachment } from './telegram-types.js'

export const MAX_TELEGRAM_FILE_BYTES = 10 * 1024 * 1024

export class TelegramFileTooLargeError extends Error {}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const requireTelegramBotToken = () => {
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim()
  if (!token) {
    throw new Error('TELEGRAM_BOT_TOKEN is not configured')
  }
  return token
}

const telegramApiUrl = (token: string, method: string) =>
  `https://api.telegram.org/bot${token}/${method}`

export const sanitizeTelegramFileName = (fileName: string) => {
  const sanitized = fileName
    .replace(/[\\/\u0000-\u001f\u007f]/g, '_')
    .trim()
    .slice(0, 120)
  return sanitized && sanitized !== '.' && sanitized !== '..'
    ? sanitized
    : 'uploaded-file'
}

const readBoundedResponse = async (response: Response) => {
  const contentLength = Number(response.headers.get('content-length'))
  if (Number.isSafeInteger(contentLength) && contentLength > MAX_TELEGRAM_FILE_BYTES) {
    throw new TelegramFileTooLargeError('Telegram file exceeds the 10 MB limit')
  }
  if (!response.body) {
    throw new Error('Telegram returned an empty file response')
  }

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0

  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > MAX_TELEGRAM_FILE_BYTES) {
      await reader.cancel()
      throw new TelegramFileTooLargeError('Telegram file exceeds the 10 MB limit')
    }
    chunks.push(value)
  }

  return Buffer.concat(chunks, total)
}

export const downloadTelegramFile = async (
  attachment: TelegramAttachment,
): Promise<Buffer> => {
  if (
    attachment.fileSize !== undefined &&
    attachment.fileSize > MAX_TELEGRAM_FILE_BYTES
  ) {
    throw new TelegramFileTooLargeError('Telegram file exceeds the 10 MB limit')
  }

  const token = requireTelegramBotToken()
  const infoResponse = await fetch(
    `${telegramApiUrl(token, 'getFile')}?file_id=${encodeURIComponent(attachment.fileId)}`,
  )
  if (!infoResponse.ok) {
    throw new Error(`Telegram getFile failed with status ${infoResponse.status}`)
  }

  const info: unknown = await infoResponse.json()
  const file = isRecord(info) && info.ok === true ? info.result : undefined
  if (!isRecord(file) || typeof file.file_path !== 'string') {
    throw new Error('Telegram did not return a valid file path')
  }
  if (
    typeof file.file_size === 'number' &&
    file.file_size > MAX_TELEGRAM_FILE_BYTES
  ) {
    throw new TelegramFileTooLargeError('Telegram file exceeds the 10 MB limit')
  }

  const path = file.file_path
  if (
    path.length > 2048 ||
    path.startsWith('/') ||
    path.split('/').some((part) => part === '..')
  ) {
    throw new Error('Telegram returned an invalid file path')
  }
  const encodedPath = path.split('/').map(encodeURIComponent).join('/')
  const fileResponse = await fetch(
    `https://api.telegram.org/file/bot${token}/${encodedPath}`,
  )
  if (!fileResponse.ok) {
    throw new Error(`Telegram file download failed with status ${fileResponse.status}`)
  }

  return readBoundedResponse(fileResponse)
}

const assertTelegramResponse = async (response: Response, method: string) => {
  if (!response.ok) {
    throw new Error(`Telegram ${method} failed with status ${response.status}`)
  }

  const body: unknown = await response.json()
  if (!isRecord(body) || body.ok !== true) {
    throw new Error(`Telegram ${method} returned an unsuccessful response`)
  }
}

export const sendTelegramMessage = async (
  chatId: number | string,
  text: string,
) => {
  const token = requireTelegramBotToken()
  const response = await fetch(telegramApiUrl(token, 'sendMessage'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text }),
  })

  await assertTelegramResponse(response, 'sendMessage')
}

export const sendTelegramDocument = async (
  chatId: number | string,
  file: { bytes: Uint8Array; fileName: string; mimeType: string; caption?: string },
) => {
  if (file.bytes.byteLength > MAX_TELEGRAM_FILE_BYTES) {
    throw new Error('Outgoing file exceeds the 10 MB limit')
  }

  const token = requireTelegramBotToken()
  const body = new FormData()
  body.set('chat_id', String(chatId))
  body.set(
    'document',
    new Blob([new Uint8Array(file.bytes)], { type: file.mimeType }),
    sanitizeTelegramFileName(file.fileName),
  )
  if (file.caption) {
    body.set('caption', file.caption.slice(0, 1024))
  }

  const response = await fetch(telegramApiUrl(token, 'sendDocument'), {
    method: 'POST',
    body,
  })
  await assertTelegramResponse(response, 'sendDocument')
}

export const sendTelegramPhoto = async (
  chatId: number | string,
  photo: { bytes: Uint8Array; fileName: string; caption?: string },
) => {
  if (photo.bytes.byteLength > MAX_TELEGRAM_FILE_BYTES) {
    throw new Error('Outgoing photo exceeds the 10 MB limit')
  }

  const token = requireTelegramBotToken()
  const body = new FormData()
  body.set('chat_id', String(chatId))
  body.set(
    'photo',
    new Blob([new Uint8Array(photo.bytes)], { type: 'image/png' }),
    sanitizeTelegramFileName(photo.fileName),
  )
  if (photo.caption) {
    body.set('caption', photo.caption.slice(0, 1024))
  }

  const response = await fetch(telegramApiUrl(token, 'sendPhoto'), {
    method: 'POST',
    body,
  })
  await assertTelegramResponse(response, 'sendPhoto')
}
