export type TelegramAttachment = {
  fileId: string
  fileName: string
  mimeType: string
  fileSize?: number
}

export type TelegramMessageEvent = {
  updateId: number
  chatId: number | string
  userId: number
  chatType: string
  text: string
  attachment?: TelegramAttachment
}

export type TelegramSignatureConfirmation = {
  updateId: number
  chatId: number | string
  userId: number
  requestId: string
  action: 'confirm' | 'cancel'
}

export type TelegramSignatureCommand = {
  updateId: number
  chatId: number | string
  userId: number
  chatType: string
  command: 'setsignature' | 'mysignature' | 'deletesignature'
  argument: string
  attachment?: TelegramAttachment
}

export type TelegramSignatureLogEntry = {
  updateId: number
  userId: number
  fileName: string
  timestamp: string
  sha256: string
}
