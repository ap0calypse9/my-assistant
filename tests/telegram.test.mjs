import assert from 'node:assert/strict'
import { test } from 'node:test'
import { inngest } from '../src/inngest/client.ts'
import { runTelegramReply } from '../src/inngest/telegram-reply.ts'
import { telegramHistory } from '../src/telegram-history.ts'
import {
  downloadTelegramFile,
  MAX_TELEGRAM_FILE_BYTES,
  sendTelegramDocument,
  sendTelegramPhoto,
} from '../src/telegram-api.ts'
import {
  concatTransformationMatrix,
  lineTo,
  moveTo,
  PDFDocument,
  popGraphicsState,
  pushGraphicsState,
  stroke,
} from 'pdf-lib'
import { Jimp, JimpMime } from 'jimp'
import {
  parseSignatureInstructions,
  resolveSignatureTarget,
  stampPdfWithSignature,
} from '../src/pdf-signature.ts'
import { getDocument, OPS } from 'pdfjs-dist/legacy/build/pdf.mjs'
import { createDaytonaComputerTools } from '../src/daytona-computer-tools.ts'
import {
  runTelegramSignatureCommand,
  runTelegramSignatureConfirmation,
  runTelegramSignatureLog,
  runTelegramSignatureRequest,
} from '../src/inngest/telegram-signature.ts'
import {
  BOT_FILES_MOUNT_PATH,
  BOT_FILES_VOLUME_NAME,
  createSignatureStorage,
} from '../src/signature-storage.ts'
import {
  InvalidSignatureImageError,
  processSignatureImage,
} from '../src/signature-image-worker.ts'
import app from '../src/app.ts'

const defaultModel = 'gemini-3.5-flash-lite'

const configureEnv = (t, model) => {
  const keys = [
    'TELEGRAM_BOT_TOKEN',
    'TELEGRAM_WEBHOOK_SECRET',
    'ALLOWED_TELEGRAM_USER_IDS',
    'GOOGLE_GENERATIVE_AI_API_KEY',
    'GEMINI_MODEL',
    'TELEGRAM_HISTORY_LIMIT',
    'TELEGRAM_HISTORY_CHAR_BUDGET',
    'FIRECRAWL_API_KEY',
    'DAYTONA_API_KEY',
    'DAYTONA_TARGET',
  ]
  const originalEnv = new Map(keys.map((key) => [key, process.env[key]]))

  t.after(() => {
    for (const [key, value] of originalEnv) {
      if (value === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = value
      }
    }
  })

  Object.assign(process.env, {
    TELEGRAM_BOT_TOKEN: 'test-telegram-token',
    TELEGRAM_WEBHOOK_SECRET: 'test-webhook-secret',
    ALLOWED_TELEGRAM_USER_IDS: '456',
    GOOGLE_GENERATIVE_AI_API_KEY: 'test-google-api-key',
    FIRECRAWL_API_KEY: 'test-firecrawl-api-key',
  })
  delete process.env.TELEGRAM_HISTORY_LIMIT
  delete process.env.TELEGRAM_HISTORY_CHAR_BUDGET

  if (model === undefined) {
    delete process.env.GEMINI_MODEL
  } else {
    process.env.GEMINI_MODEL = model
  }
}

const mockInngestSend = (t) => {
  const events = []
  const send = t.mock.method(inngest, 'send', async (event) => {
    events.push(event)
    return { ids: [event.id] }
  })

  return { events, send }
}

const mockFetch = (t, model, makeGeminiResponse, history = []) => {
  const sentMessages = []
  let geminiRequests = 0

  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(String(input))

    if (url.hostname === 'generativelanguage.googleapis.com') {
      geminiRequests += 1
      assert.equal(url.pathname, `/v1beta/models/${model}:generateContent`)
      assert.equal(url.searchParams.has('key'), false)

      const headers = new Headers(init?.headers)
      assert.equal(headers.get('x-goog-api-key'), 'test-google-api-key')
      assert.equal(headers.get('Authorization'), null)

      const request = JSON.parse(String(init.body))
      assert.deepEqual(
        request.tools.flatMap(({ functionDeclarations }) =>
          functionDeclarations.map(({ name }) => name),
        ),
        ['searchWeb', 'readWebPage'],
      )
      assert.deepEqual(
        request.contents.map(({ role, parts }) => ({
          role,
          text: parts.map(({ text }) => text).join(''),
        })),
        [
          ...history.map(({ role, text }) => ({
            role: role === 'assistant' ? 'model' : 'user',
            text,
          })),
          { role: 'user', text: 'Original user message' },
        ],
      )

      return makeGeminiResponse()
    }

    assert.equal(
      url.href,
      'https://api.telegram.org/bottest-telegram-token/sendMessage',
    )
    sentMessages.push(JSON.parse(String(init.body)))
    return Response.json({ ok: true })
  })

  return {
    sentMessages,
    get geminiRequests() {
      return geminiRequests
    },
  }
}

const mockTelegramHistory = (t, messages = []) => {
  const calls = { loads: [], saves: [], clears: [] }
  t.mock.method(telegramHistory, 'loadLastMessages', async (...args) => {
    calls.loads.push(args)
    return messages
  })
  t.mock.method(telegramHistory, 'saveTurn', async (...args) => {
    calls.saves.push(args)
  })
  t.mock.method(telegramHistory, 'clearChat', async (...args) => {
    calls.clears.push(args)
  })
  return calls
}

const makeStep = () => {
  const calls = []
  const step = async (id, handler) => {
    calls.push(id)
    return handler()
  }
  return { calls, step }
}

const createMockSignatureDaytona = (
  processedImage,
  commandResult = { exitCode: 0, result: '' },
) => {
  const calls = { commands: [], disposed: 0, uploadedPaths: [], subpaths: [] }
  const files = new Map()
  const directories = new Set([BOT_FILES_MOUNT_PATH])
  const missingFile = () =>
    Object.assign(new Error('File not found'), { statusCode: 404 })
  const createSandbox = async (subpath) => {
    calls.subpaths.push(subpath)
    const mountedPath = subpath
      ? `${BOT_FILES_MOUNT_PATH}/${subpath}`
      : BOT_FILES_MOUNT_PATH
    const resolvePath = (path) =>
      path.startsWith(BOT_FILES_MOUNT_PATH)
        ? `${mountedPath}${path.slice(BOT_FILES_MOUNT_PATH.length)}`
        : path
    directories.add(mountedPath)

    return {
      sandbox: {
        fs: {
          createFolder: async (path) => directories.add(resolvePath(path)),
          uploadFile: async (bytes, path) => {
            const resolvedPath = resolvePath(path)
            files.set(resolvedPath, Buffer.from(bytes))
            if (path.endsWith('.jpg') || path.endsWith('.png')) {
              calls.uploadedPaths.push(resolvedPath)
            }
          },
          downloadFile: async (path) => {
            const bytes = files.get(resolvePath(path))
            if (!bytes) throw missingFile()
            return bytes
          },
          deleteFile: async (path) => {
            const resolvedPath = resolvePath(path)
            const matches = [...files.keys()].filter(
              (filePath) =>
                filePath === resolvedPath ||
                filePath.startsWith(`${resolvedPath}/`),
            )
            if (matches.length === 0 && !directories.has(resolvedPath)) {
              throw missingFile()
            }
            for (const filePath of matches) files.delete(filePath)
            directories.delete(resolvedPath)
            for (const directory of [...directories]) {
              if (directory.startsWith(`${resolvedPath}/`)) {
                directories.delete(directory)
              }
            }
          },
        },
        process: {
          executeCommand: async (command) => {
            calls.commands.push(command)
            const [binary, _worker, inputPath, outputPath] =
              command.split(' ')
            assert.equal(binary, 'node')
            assert.ok(_worker.endsWith('/processor.cjs'))
            assert.ok(files.has(resolvePath(inputPath)))
            files.set(resolvePath(outputPath), Buffer.from(processedImage))
            return commandResult
          },
        },
      },
      dispose: async () => {
        calls.disposed += 1
      },
    }
  }

  return {
    calls,
    files,
    storage: createSignatureStorage({
      createSandbox,
      readWorkerScript: async () => 'mock signature image worker',
    }),
  }
}

const validUpdate = {
  update_id: 123456,
  message: {
    chat: { id: 123, type: 'private' },
    from: { id: 456 },
    text: 'Original user message',
  },
}

const telegramEvent = (text = 'Original user message', extra = {}) => ({
  updateId: 123456,
  chatId: 123,
  userId: 456,
  chatType: 'private',
  text,
  ...extra,
})

const postWebhook = (update = validUpdate, secret = 'test-webhook-secret') =>
  app.request('/telegram/webhook', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Telegram-Bot-Api-Secret-Token': secret,
    },
    body: JSON.stringify(update),
  })

const generatedResponse = () =>
  Response.json({
    candidates: [
      {
        content: { parts: [{ text: 'Generated reply' }] },
        finishReason: 'STOP',
      },
    ],
  })

test('does not expose the former mock router endpoint', async () => {
  const response = await app.request('/marco')

  assert.equal(response.status, 404)
  assert.equal(await response.text(), '404 Not Found')
})

test('enqueues a Telegram update using update_id and returns immediately', async (t) => {
  configureEnv(t)
  delete process.env.TELEGRAM_BOT_TOKEN
  const { events, send } = mockInngestSend(t)
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('The webhook must not call external services')
  })

  const response = await postWebhook()

  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { ok: true })
  assert.equal(send.mock.callCount(), 1)
  assert.deepEqual(events, [
    {
      id: '123456',
      name: 'telegram/message.received',
      data: {
        updateId: 123456,
        chatId: 123,
        userId: 456,
        chatType: 'private',
        text: 'Original user message',
      },
    },
  ])
  assert.equal(fetch.mock.callCount(), 0)
})

test('retries with the same update_id reuse the same Inngest event ID', async (t) => {
  configureEnv(t)
  const { events } = mockInngestSend(t)

  const firstResponse = await postWebhook()
  const retryResponse = await postWebhook()

  assert.equal(firstResponse.status, 200)
  assert.equal(retryResponse.status, 200)
  assert.equal(events[0].id, '123456')
  assert.equal(events[1].id, events[0].id)
})

test('rejects webhook requests with an invalid secret before enqueueing', async (t) => {
  configureEnv(t)
  const { send } = mockInngestSend(t)

  const response = await postWebhook(validUpdate, 'wrong-secret')

  assert.equal(response.status, 401)
  assert.deepEqual(await response.json(), {
    ok: false,
    error: 'Invalid webhook secret',
  })
  assert.equal(send.mock.callCount(), 0)
})

test('rejects updates without a valid update_id', async (t) => {
  configureEnv(t)
  const { send } = mockInngestSend(t)

  const response = await postWebhook({
    message: { chat: { id: 123 }, text: 'Original user message' },
  })

  assert.equal(response.status, 400)
  assert.equal(send.mock.callCount(), 0)
})

test('preserves empty-message handling without enqueueing an event', async (t) => {
  configureEnv(t)
  const { send } = mockInngestSend(t)

  const response = await postWebhook({
    update_id: 456,
    message: {
      chat: { id: 123, type: 'private' },
      from: { id: 456 },
      text: '  ',
    },
  })

  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { ok: true })
  assert.equal(send.mock.callCount(), 0)
})

test('enqueues document metadata and caption for the authorized user', async (t) => {
  configureEnv(t)
  const { events } = mockInngestSend(t)
  const response = await postWebhook({
    update_id: 789,
    message: {
      chat: { id: 123, type: 'private' },
      from: { id: 456 },
      caption: 'Summarize this',
      document: {
        file_id: 'telegram-file-id',
        file_name: '../report.pdf',
        mime_type: 'application/pdf',
        file_size: 2048,
      },
    },
  })

  assert.equal(response.status, 200)
  assert.deepEqual(events[0], {
    id: '789',
    name: 'telegram/message.received',
    data: {
      updateId: 789,
      chatId: 123,
      userId: 456,
      chatType: 'private',
      text: 'Summarize this',
      attachment: {
        fileId: 'telegram-file-id',
        fileName: '.._report.pdf',
        mimeType: 'application/pdf',
        fileSize: 2048,
      },
    },
  })
})

test('does not enqueue files sent by users outside the allowlist', async (t) => {
  configureEnv(t)
  const { send } = mockInngestSend(t)
  const response = await postWebhook({
    update_id: 790,
    message: {
      chat: { id: 123, type: 'private' },
      from: { id: 999 },
      document: { file_id: 'untrusted-file', file_name: 'document.txt' },
    },
  })

  assert.equal(response.status, 200)
  assert.equal(send.mock.callCount(), 0)
})

test('routes signature requests to the explicit-confirmation workflow', async (t) => {
  configureEnv(t)
  const { events } = mockInngestSend(t)
  const response = await postWebhook({
    update_id: 791,
    message: {
      chat: { id: 123, type: 'private' },
      from: { id: 456 },
      caption: 'Sign page 2 at bottom-right',
      document: {
        file_id: 'pdf-file-id',
        file_name: 'contract.pdf',
        mime_type: 'application/pdf',
      },
    },
  })

  assert.equal(response.status, 200)
  assert.equal(events[0].name, 'telegram/signature.requested')
  assert.match(events[0].data.requestId, /^[0-9a-f-]{36}$/i)
  assert.equal(events[0].data.text, 'Sign page 2 at bottom-right')
})

test('routes signature management commands with update_id deduplication', async (t) => {
  configureEnv(t)
  const { events } = mockInngestSend(t)
  const response = await postWebhook({
    update_id: 792,
    message: {
      chat: { id: 123, type: 'private' },
      from: { id: 456 },
      caption: '/setsignature Jane Doe',
      photo: [{ file_id: 'photo-small' }, { file_id: 'photo-large' }],
    },
  })

  assert.equal(response.status, 200)
  assert.deepEqual(events[0], {
    id: '792',
    name: 'telegram/signature.command',
    data: {
      updateId: 792,
      chatId: 123,
      userId: 456,
      chatType: 'private',
      text: '/setsignature Jane Doe',
      command: 'setsignature',
      argument: 'Jane Doe',
      attachment: {
        fileId: 'photo-large',
        fileName: 'photo-792.jpg',
        mimeType: 'image/jpeg',
      },
    },
  })

  await postWebhook({
    update_id: 793,
    message: {
      chat: { id: 123, type: 'private' },
      from: { id: 456 },
      text: '/mysignature',
    },
  })
  assert.equal(events[1].id, '793')
  assert.equal(events[1].data.command, 'mysignature')

  await postWebhook({
    update_id: 794,
    message: {
      chat: { id: 123, type: 'private' },
      from: { id: 456 },
      text: '/deletesignature',
    },
  })
  assert.equal(events[2].id, '794')
  assert.equal(events[2].data.command, 'deletesignature')
})

test('parses automatic placement and an explicit corner override', () => {
  assert.deepEqual(
    parseSignatureInstructions('Sign page 2 at bottom-right'),
    { pageNumber: 2, placement: 'auto', position: 'bottom-right' },
  )
  assert.deepEqual(
    parseSignatureInstructions('Sign page 2 at bottom-right corner'),
    { pageNumber: 2, placement: 'corner', position: 'bottom-right' },
  )
  assert.equal(parseSignatureInstructions('Please sign this'), undefined)
})

test('detects labeled signature and date lines and declines unlabelled PDFs', async () => {
  const document = await PDFDocument.create()
  const page = document.addPage([612, 792])
  page.drawText('PARTY A - AUTHORIZED SIGNATURE', {
    x: 72,
    y: 560,
    size: 10,
  })
  page.drawLine({
    start: { x: 72, y: 580 },
    end: { x: 230, y: 580 },
    thickness: 1,
  })
  page.drawText('Date:', { x: 280, y: 560, size: 10 })
  page.drawLine({
    start: { x: 315, y: 580 },
    end: { x: 420, y: 580 },
    thickness: 1,
  })

  const target = await resolveSignatureTarget(
    await document.save(),
    1,
  )
  assert.ok(target)
  assert.equal(target.signature.label, 'SIGNATURE')
  assert.equal(target.signature.fieldWidth, 158)
  assert.equal(target.date?.label, 'Date')
  assert.equal(target.date?.fieldWidth, 105)

  const ambiguous = await PDFDocument.create()
  ambiguous.addPage([612, 792])
  assert.equal(
    await resolveSignatureTarget(await ambiguous.save(), 1),
    undefined,
  )
})

test('detects transformed signature rules and fills inline name and date blanks', async () => {
  const document = await PDFDocument.create()
  const page = document.addPage([612, 792])
  page.drawText('Signature', { x: 181, y: 708, size: 8 })
  page.drawText('Name: ______________________________', {
    x: 181,
    y: 682,
    size: 9.2,
  })
  page.drawText('Date: _______________________________', {
    x: 181,
    y: 668,
    size: 9.2,
  })
  page.pushOperators(
    pushGraphicsState(),
    concatTransformationMatrix(1, 0, 0, 1, 181, 716),
    moveTo(0, 0),
    lineTo(204, 0),
    stroke(),
    popGraphicsState(),
  )

  const pdfBytes = await document.save()
  const target = await resolveSignatureTarget(pdfBytes, 1)
  assert.ok(target)
  assert.equal(target.signature.label, 'Signature')
  assert.ok(Math.abs(target.signature.x - 181) < 1)
  assert.ok(Math.abs(target.signature.y - 718) < 1)
  assert.ok(target.name)
  assert.ok(target.date)
  assert.ok(target.name.x > 200 && target.name.x < 220)
  assert.ok(target.date.x > 200 && target.date.x < 220)
  assert.ok(target.name.fieldWidth > 100)
  assert.ok(target.date.fieldWidth > 100)

  const signaturePng = await new Jimp({
    width: 200,
    height: 160,
    color: 0x202020ff,
  }).getBuffer(JimpMime.png)
  const stampedPdf = await stampPdfWithSignature(pdfBytes, signaturePng, {
    pageNumber: 1,
    position: 'bottom-right',
    signerName: 'Jane Doe',
    timestamp: '2026-01-02T03:04:05.000Z',
    target,
  })
  const loadingTask = getDocument({
    data: new Uint8Array(stampedPdf),
    useSystemFonts: true,
    useWorkerFetch: false,
  })
  try {
    const stampedDocument = await loadingTask.promise
    const stampedPage = await stampedDocument.getPage(1)
    const [text, operatorList] = await Promise.all([
      stampedPage.getTextContent(),
      stampedPage.getOperatorList(),
    ])
    const stampedText = text.items
      .filter((item) => 'str' in item)
      .map((item) => item.str)
      .join(' ')
    const imageIndex = operatorList.fnArray.findIndex(
      (operation) => operation === OPS.paintImageXObject,
    )
    assert.notEqual(imageIndex, -1)
    const transforms = operatorList.fnArray
      .slice(0, imageIndex)
      .map((operation, index) =>
        operation === OPS.transform
          ? operatorList.argsArray[index]
          : undefined,
      )
      .filter((value) => Array.isArray(value))
    const sizeTransform = transforms.find(
      (transform) => transform[0] > 100 && transform[3] > 0,
    )
    const expectedImageX =
      target.signature.x + (target.signature.fieldWidth - 612 * 0.3) / 2
    const positionTransform = transforms.find(
      (transform) =>
        Math.abs(transform[4] - expectedImageX) < 1 &&
        Math.abs(transform[5] - target.signature.y) < 1,
    )
    assert.ok(sizeTransform)
    assert.ok(Math.abs(sizeTransform[0] - 612 * 0.3) < 1)
    assert.ok(Math.abs(sizeTransform[3] - 48) < 1)
    assert.ok(positionTransform)
    assert.match(stampedText, /Jane Doe/)
    assert.match(stampedText, /2026-01-02/)
  } finally {
    await loadingTask.destroy()
  }
})

test('detects AcroForm signature and date widgets and fills the date field', async () => {
  const document = await PDFDocument.create()
  const page = document.addPage([612, 792])
  const form = document.getForm()
  const signatureField = form.createTextField('party_a_signature')
  signatureField.addToPage(page, {
    x: 72,
    y: 560,
    width: 180,
    height: 36,
  })
  const nameField = form.createTextField('party_a_name')
  nameField.addToPage(page, {
    x: 72,
    y: 530,
    width: 180,
    height: 20,
  })
  const dateField = form.createTextField('party_a_date')
  dateField.setMaxLength(8)
  dateField.addToPage(page, {
    x: 280,
    y: 560,
    width: 100,
    height: 20,
  })

  const pdfBytes = await document.save()
  const target = await resolveSignatureTarget(pdfBytes, 1)
  assert.ok(target)
  assert.equal(target.signature.fieldName, 'party_a_signature')
  assert.equal(target.name?.fieldName, 'party_a_name')
  assert.equal(target.date?.fieldName, 'party_a_date')

  const signaturePng = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/ptcAAAAASUVORK5CYII=',
    'base64',
  )
  const stampedPdf = await stampPdfWithSignature(pdfBytes, signaturePng, {
    pageNumber: 1,
    position: 'bottom-right',
    signerName: 'Test Signer',
    timestamp: '2026-01-02T03:04:05.000Z',
    target,
  })
  const stampedDocument = await PDFDocument.load(stampedPdf)
  assert.equal(
    stampedDocument.getForm().getTextField('party_a_date').getText(),
    '01/02/26',
  )
  assert.equal(
    stampedDocument.getForm().getTextField('party_a_name').getText(),
    'Test Signer',
  )
  assert.deepEqual(
    stampedDocument.getForm().getFields().map((field) => field.getName()),
    ['party_a_name', 'party_a_date'],
  )
})

test('uses the requested corner fallback when automatic field detection fails', async (t) => {
  configureEnv(t)
  const document = await PDFDocument.create()
  document.addPage([612, 792])
  const pdfBytes = Buffer.from(await document.save())
  const sentMessages = []
  let waitedForConfirmation = false
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(String(input))
    if (url.pathname.endsWith('/getFile')) {
      return Response.json({
        ok: true,
        result: { file_path: 'documents/contract.pdf', file_size: pdfBytes.length },
      })
    }
    if (url.pathname.includes('/file/bot')) return new Response(pdfBytes)
    assert.ok(url.pathname.endsWith('/sendMessage'))
    sentMessages.push(JSON.parse(String(init.body)))
    return Response.json({ ok: true })
  })

  await runTelegramSignatureRequest(
    {
      updateId: 790,
      chatId: 123,
      userId: 456,
      chatType: 'private',
      text: 'Sign page 1 at bottom-right',
      requestId: '123e4567-e89b-42d3-a456-426614174000',
      attachment: {
        fileId: 'private-contract',
        fileName: 'contract.pdf',
        mimeType: 'application/pdf',
        fileSize: pdfBytes.length,
      },
    },
    {
      run: async (_id, handler) => handler(),
      waitForEvent: async () => {
        waitedForConfirmation = true
        return undefined
      },
    },
    {
      getSignerName: async () => 'Jane Doe',
      getSignature: async () => undefined,
      setSignature: async () => {},
      deleteSignature: async () => false,
      appendSigningLog: async () => {},
    },
  )

  assert.equal(waitedForConfirmation, true)
  assert.match(
    sentMessages[0].text,
    /no signature line detected; using the caption\/default fallback/,
  )
  assert.match(sentMessages[0].text, /bottom-right corner/)
})

test("stamps a PDF in memory with the user's image and visible metadata", async () => {
  const document = await PDFDocument.create()
  document.addPage([612, 792])
  const signaturePng = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/ptcAAAAASUVORK5CYII=',
    'base64',
  )

  const stampedPdf = await stampPdfWithSignature(
    await document.save(),
    signaturePng,
    {
      pageNumber: 1,
      position: 'bottom-right',
      signerName: 'Test Signer',
      timestamp: '2026-01-02T03:04:05.000Z',
    },
  )

  assert.ok(stampedPdf.byteLength > 0)
  assert.equal((await PDFDocument.load(stampedPdf)).getPageCount(), 1)
})

test('removes a light background, crops to ink, and bounds the processed signature', async () => {
  const image = new Jimp({ width: 10, height: 8, color: 0xf0f0f0ff })
  for (let y = 2; y <= 4; y += 1) {
    for (let x = 3; x <= 6; x += 1) {
      image.setPixelColor(0x202020ff, x, y)
    }
  }
  const processed = await processSignatureImage(
    await image.getBuffer(JimpMime.png),
  )
  const output = await Jimp.read(processed)

  assert.equal(output.bitmap.width, 4)
  assert.equal(output.bitmap.height, 3)
  assert.ok(processed.byteLength <= 256 * 1024)
})

test('reports malformed signature images with a safe diagnostic reason', async () => {
  await assert.rejects(
    processSignatureImage(Buffer.from('not an image')),
    (error) =>
      error instanceof InvalidSignatureImageError &&
      error.reason === 'decode-failed',
  )
})

test('rejects oversized Telegram files before making a request', async (t) => {
  configureEnv(t)
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('Oversized file must be rejected before fetch')
  })
  await assert.rejects(
    downloadTelegramFile({
      fileId: 'large-file',
      fileName: 'large.pdf',
      mimeType: 'application/pdf',
      fileSize: MAX_TELEGRAM_FILE_BYTES + 1,
    }),
    /10 MB limit/,
  )
  assert.equal(fetch.mock.callCount(), 0)
})

test('sends an exported document as a bounded Telegram multipart upload', async (t) => {
  configureEnv(t)
  let uploadedForm
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    assert.equal(
      String(input),
      'https://api.telegram.org/bottest-telegram-token/sendDocument',
    )
    uploadedForm = init.body
    return Response.json({ ok: true })
  })

  await sendTelegramDocument(123, {
    bytes: Buffer.from('edited content'),
    fileName: '../edited.txt',
    mimeType: 'text/plain',
    caption: 'Done',
  })

  assert.equal(uploadedForm.get('chat_id'), '123')
  assert.equal(uploadedForm.get('caption'), 'Done')
  assert.equal(uploadedForm.get('document').name, '.._edited.txt')
  assert.equal(
    await uploadedForm.get('document').text(),
    'edited content',
  )
})

test('sends a stored signature through Telegram sendPhoto', async (t) => {
  configureEnv(t)
  let uploadedForm
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    assert.equal(
      String(input),
      'https://api.telegram.org/bottest-telegram-token/sendPhoto',
    )
    uploadedForm = init.body
    return Response.json({ ok: true })
  })

  await sendTelegramPhoto(123, {
    bytes: Buffer.from('png bytes'),
    fileName: 'signature.png',
    caption: 'Stored signature for Jane Doe',
  })

  assert.equal(uploadedForm.get('chat_id'), '123')
  assert.equal(uploadedForm.get('caption'), 'Stored signature for Jane Doe')
  assert.equal(uploadedForm.get('photo').name, 'signature.png')
})

test('stores a user signature after the mocked Telegram getFile download', async (t) => {
  configureEnv(t)
  const uploadedImage = Buffer.from('mock image bytes')
  const requests = []
  const stored = []
  const sentMessages = []
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(String(input))
    requests.push(url.href)
    if (url.pathname.endsWith('/getFile')) {
      return Response.json({
        ok: true,
        result: { file_path: 'photos/signature.jpg', file_size: uploadedImage.length },
      })
    }
    if (url.pathname.includes('/file/bot')) {
      return new Response(uploadedImage)
    }
    sentMessages.push(JSON.parse(String(init.body)))
    return Response.json({ ok: true })
  })

  const storage = {
    setSignature: async (...args) => stored.push(args),
    getSignature: async () => undefined,
    getSignerName: async () => undefined,
    deleteSignature: async () => false,
    appendSigningLog: async () => {},
  }
  const step = { run: async (_id, handler) => handler() }

  await runTelegramSignatureCommand(
    {
      updateId: 794,
      chatId: 123,
      userId: 456,
      chatType: 'private',
      command: 'setsignature',
      argument: 'Jane Doe',
      attachment: {
        fileId: 'signature-photo',
        fileName: 'signature.jpg',
        mimeType: 'image/jpeg',
        fileSize: uploadedImage.length,
      },
    },
    step,
    storage,
  )

  assert.deepEqual(requests, [
    'https://api.telegram.org/bottest-telegram-token/getFile?file_id=signature-photo',
    'https://api.telegram.org/file/bottest-telegram-token/photos/signature.jpg',
    'https://api.telegram.org/bottest-telegram-token/sendMessage',
  ])
  assert.deepEqual(stored, [
    [456, 'Jane Doe', uploadedImage, 'image/jpeg'],
  ])
  assert.match(sentMessages[0].text, /Your signature for Jane Doe is saved/)
})

test('Daytona signature storage isolates user paths and cleans temporary uploads', async () => {
  const processedImage = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/ptcAAAAASUVORK5CYII=',
    'base64',
  )
  const runtime = createMockSignatureDaytona(processedImage)

  await runtime.storage.setSignature(
    456,
    'Jane Doe',
    Buffer.from('private original image bytes'),
    'image/jpeg',
  )
  const signature = await runtime.storage.getSignature(456)

  assert.equal(signature.signerName, 'Jane Doe')
  assert.deepEqual(signature.image, processedImage)
  assert.equal(
    runtime.files.get(
      `${BOT_FILES_MOUNT_PATH}/users/456/signature.json`,
    ).toString(),
    JSON.stringify({ signerName: 'Jane Doe' }),
  )
  assert.ok(
    runtime.files.has(
      `${BOT_FILES_MOUNT_PATH}/users/456/signature.png`,
    ),
  )
  assert.equal(
    [...runtime.files.keys()].some((path) => path.startsWith('/tmp/')),
    false,
  )
  assert.equal(await runtime.storage.getSignature(789), undefined)

  const deleted = await runtime.storage.deleteSignature(456)
  assert.equal(deleted, true)
  assert.equal(await runtime.storage.getSignature(456), undefined)

  await runtime.storage.appendSigningLog({
    userId: 456,
    fileName: 'stamped-contract.pdf',
    timestamp: '2026-01-02T03:04:05.000Z',
    sha256: 'a'.repeat(64),
  })
  const log = runtime.files
    .get(`${BOT_FILES_MOUNT_PATH}/signing.log`)
    .toString()
  assert.deepEqual(JSON.parse(log), {
    userId: 456,
    fileName: 'stamped-contract.pdf',
    timestamp: '2026-01-02T03:04:05.000Z',
    sha256: 'a'.repeat(64),
  })
  assert.equal(log.includes('private original image bytes'), false)
  assert.equal(runtime.calls.disposed, 6)
  assert.deepEqual(runtime.calls.subpaths, [
    'users/456',
    'users/456',
    'users/789',
    'users/456',
    'users/456',
    undefined,
  ])
})

test('signature processor diagnostics omit image contents', async (t) => {
  const runtime = createMockSignatureDaytona(
    Buffer.alloc(0),
    {
      exitCode: 1,
      result: [
        'SIGNATURE_IMAGE_ERROR:processor-failed',
        'SIGNATURE_IMAGE_STAGE:process-image',
        'SIGNATURE_IMAGE_ERROR_NAME:TypeError',
        'SIGNATURE_IMAGE_ERROR_CODE:ERR_INVALID_ARG_TYPE',
      ].join('\n'),
    },
  )
  const logged = []
  t.mock.method(console, 'error', (...args) => logged.push(args))
  const originalBytes = Buffer.from('private signature image bytes')

  await assert.rejects(
    runtime.storage.setSignature(456, 'Jane Doe', originalBytes, 'image/jpeg'),
    /could not be processed/,
  )

  assert.deepEqual(logged, [
    [
      'Signature image processing rejected',
      {
        reason: 'processor-failed',
        stage: 'process-image',
        errorName: 'TypeError',
        errorCode: 'ERR_INVALID_ARG_TYPE',
        mimeType: 'image/jpeg',
        byteCount: originalBytes.byteLength,
      },
    ],
  ])
  assert.equal(JSON.stringify(logged).includes(originalBytes.toString()), false)
  assert.equal(
    [...runtime.files.keys()].some((path) => path.startsWith('/tmp/')),
    false,
  )
})

test('creates ephemeral v0 sandboxes using the named volume, user subpath, and target env', async (t) => {
  const originalTarget = process.env.DAYTONA_TARGET
  t.after(() => {
    if (originalTarget === undefined) {
      delete process.env.DAYTONA_TARGET
    } else {
      process.env.DAYTONA_TARGET = originalTarget
    }
  })

  const volumeLookups = []
  const createOptions = []
  const deleteCalls = []
  const closeCalls = []
  const sandbox = {
    fs: {
      downloadFile: async () => {
        throw Object.assign(new Error('File not found'), { statusCode: 404 })
      },
    },
    process: {},
  }
  const storage = createSignatureStorage({
    createDaytonaClient: () => ({
      v0: {
        volume: {
          get: async (...args) => {
            volumeLookups.push(args)
            return { id: 'existing-volume-id', state: 'ready' }
          },
        },
        create: async (options) => {
          createOptions.push(options)
          return sandbox
        },
        delete: async (...args) => deleteCalls.push(args),
      },
      close: async () => closeCalls.push(true),
    }),
  })

  delete process.env.DAYTONA_TARGET
  assert.equal(await storage.getSignature(456), undefined)
  process.env.DAYTONA_TARGET = 'us-east'
  assert.equal(await storage.getSignature(789), undefined)

  assert.deepEqual(volumeLookups, [
    [BOT_FILES_VOLUME_NAME, false],
    [BOT_FILES_VOLUME_NAME, false],
  ])
  assert.deepEqual(
    createOptions.map(({ target, volumes }) => ({ target, volumes })),
    [
      {
        target: 'us',
        volumes: [{
          volumeId: 'existing-volume-id',
          mountPath: BOT_FILES_MOUNT_PATH,
          subpath: 'users/456',
        }],
      },
      {
        target: 'us-east',
        volumes: [{
          volumeId: 'existing-volume-id',
          mountPath: BOT_FILES_MOUNT_PATH,
          subpath: 'users/789',
        }],
      },
    ],
  )
  assert.ok(createOptions.every((options) =>
    options.ephemeral &&
    options.ttlMinutes === 15 &&
    options.networkBlockAll,
  ))
  assert.equal(deleteCalls.length, 2)
  assert.ok(deleteCalls.every(([deletedSandbox, timeout, wait]) =>
    deletedSandbox === sandbox && timeout === 60 && wait,
  ))
  assert.equal(closeCalls.length, 2)
})

test('my signature and delete commands use only the requesting Telegram user ID', async (t) => {
  configureEnv(t)
  const photoBytes = Buffer.from('processed PNG')
  const requests = []
  const userIds = []
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(String(input))
    requests.push(url.pathname)
    if (url.pathname.endsWith('/sendPhoto')) {
      return Response.json({ ok: true })
    }
    return Response.json({ ok: true })
  })
  const storage = {
    getSignature: async (userId) => {
      userIds.push(userId)
      return { image: photoBytes, signerName: 'Jane Doe' }
    },
    getSignerName: async () => 'Jane Doe',
    setSignature: async () => {},
    deleteSignature: async (userId) => {
      userIds.push(userId)
      return true
    },
    appendSigningLog: async () => {},
  }
  const step = { run: async (_id, handler) => handler() }

  await runTelegramSignatureCommand(
    {
      updateId: 796,
      chatId: 123,
      userId: 456,
      chatType: 'private',
      command: 'mysignature',
      argument: '',
    },
    step,
    storage,
  )
  await runTelegramSignatureCommand(
    {
      updateId: 797,
      chatId: 123,
      userId: 456,
      chatType: 'private',
      command: 'deletesignature',
      argument: '',
    },
    step,
    storage,
  )

  assert.deepEqual(userIds, [456, 456])
  assert.deepEqual(requests, [
    '/bottest-telegram-token/sendPhoto',
    '/bottest-telegram-token/sendMessage',
  ])
})

test('Daytona export delivers only one bounded file and enforces the action cap', async () => {
  const readyFiles = []
  const sandbox = {
    fs: {
      downloadFile: async (path) => {
        assert.equal(path, 'workspace/output/edited.pdf')
        return Buffer.from('edited PDF')
      },
    },
    computerUse: {
      screenshot: {
        takeCompressed: async () => ({ screenshot: 'base64-image' }),
      },
    },
  }
  const desktopTool = createDaytonaComputerTools(sandbox, (file) =>
    readyFiles.push(file),
  ).daytonaComputer

  const output = await desktopTool.execute(
    { action: 'export', fileName: 'edited.pdf' },
    {},
  )

  assert.deepEqual(readyFiles, [
    { bytes: Buffer.from('edited PDF'), fileName: 'edited.pdf' },
  ])
  assert.match(output.text, /Prepared edited\.pdf/)
  for (let action = 0; action < 4; action += 1) {
    await desktopTool.execute({ action: 'screenshot' }, {})
  }
  const cappedOutput = await desktopTool.execute(
    { action: 'screenshot' },
    {},
  )
  assert.match(cappedOutput.text, /action limit/)
})

test('signature confirmation stays allowlisted without a Neon pending-request table', async (t) => {
  configureEnv(t)
  process.env.ALLOWED_TELEGRAM_USER_IDS = '456,789'
  t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true }))
  const delivered = []
  const step = {
    run: async (_id, handler) => handler(),
    sendDecision: async (decision) => delivered.push(decision),
  }

  await runTelegramSignatureConfirmation(
    {
      updateId: 792,
      chatId: 123,
      userId: 456,
      requestId: '123e4567-e89b-42d3-a456-426614174000',
      action: 'confirm',
    },
    step,
  )
  assert.equal(delivered.length, 1)

  await runTelegramSignatureConfirmation(
    {
      updateId: 793,
      chatId: 123,
      userId: 999,
      requestId: '123e4567-e89b-42d3-a456-426614174000',
      action: 'confirm',
    },
    step,
  ).then(
    () => assert.fail('an unauthorized user must not confirm a signature'),
    (error) => assert.match(error.message, /not authorized/),
  )
  assert.equal(delivered.length, 1)
})

test('signing uses only the requester signature and keeps /confirm user-bound', async (t) => {
  configureEnv(t)
  const document = await PDFDocument.create()
  const page = document.addPage([612, 792])
  page.drawText('Signature', { x: 72, y: 560, size: 10 })
  page.drawLine({
    start: { x: 72, y: 580 },
    end: { x: 230, y: 580 },
    thickness: 1,
  })
  page.drawText('Date:', { x: 280, y: 560, size: 10 })
  page.drawLine({
    start: { x: 315, y: 580 },
    end: { x: 420, y: 580 },
    thickness: 1,
  })
  const pdfBytes = Buffer.from(await document.save())
  const signaturePng = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/ptcAAAAASUVORK5CYII=',
    'base64',
  )
  const sentMessages = []
  let uploadedPdf
  let waitOptions
  const fetchedFiles = []
  const { events } = mockInngestSend(t)
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(String(input))
    if (url.pathname.endsWith('/getFile')) {
      fetchedFiles.push(url.searchParams.get('file_id'))
      return Response.json({
        ok: true,
        result: { file_path: 'documents/contract.pdf', file_size: pdfBytes.length },
      })
    }
    if (url.pathname.includes('/file/bot')) {
      return new Response(pdfBytes)
    }
    if (url.pathname.endsWith('/sendMessage')) {
      sentMessages.push(JSON.parse(String(init.body)))
      return Response.json({ ok: true })
    }
    assert.ok(url.pathname.endsWith('/sendDocument'))
    uploadedPdf = init.body
    return Response.json({ ok: true })
  })

  const storageUsers = []
  const storage = {
    getSignerName: async (userId) => {
      storageUsers.push(userId)
      return 'Jane Doe'
    },
    getSignature: async (userId) => {
      storageUsers.push(userId)
      return { image: signaturePng, signerName: 'Jane Doe' }
    },
    setSignature: async () => {},
    deleteSignature: async () => true,
    appendSigningLog: async () => {},
  }
  const requestId = '123e4567-e89b-42d3-a456-426614174000'
  const step = {
    run: async (_id, handler) => handler(),
    waitForEvent: async (_id, options) => {
      waitOptions = options
      return {
        data: {
          updateId: 795,
          chatId: 123,
          userId: 456,
          requestId,
          action: 'confirm',
        },
      }
    },
  }

  await runTelegramSignatureRequest(
    {
      updateId: 791,
      chatId: 123,
      userId: 456,
      chatType: 'private',
      text: 'Sign page 1 at bottom-right',
      requestId,
      attachment: {
        fileId: 'private-contract',
        fileName: 'contract.pdf',
        mimeType: 'application/pdf',
        fileSize: pdfBytes.length,
      },
    },
    step,
    storage,
  )

  assert.deepEqual(storageUsers, [456, 456])
  assert.deepEqual(fetchedFiles, ['private-contract', 'private-contract'])
  assert.match(waitOptions.if, /async\.data\.userId == event\.data\.userId/)
  assert.match(waitOptions.if, /async\.data\.chatId == event\.data\.chatId/)
  assert.match(sentMessages[0].text, /contract\.pdf, page 1, at the detected/)
  assert.match(sentMessages[0].text, /fill its related date field/)
  assert.match(
    sentMessages[0].text,
    /signer\/time note will be kept clear of the detected fields/,
  )
  assert.match(sentMessages[0].text, /Jane Doe/)
  assert.equal(uploadedPdf.get('document').name, 'stamped-contract.pdf')
  const signedBytes = new Uint8Array(
    await uploadedPdf.get('document').arrayBuffer(),
  )
  assert.equal(
    (await PDFDocument.load(signedBytes)).getPageCount(),
    1,
  )
  const signedTask = getDocument({
    data: signedBytes,
    useSystemFonts: true,
    useWorkerFetch: false,
  })
  const signedDocument = await signedTask.promise
  const signedText = await (await signedDocument.getPage(1)).getTextContent()
  assert.ok(
    signedText.items.some(
      (item) =>
        'str' in item &&
        item.str.includes(events[0].data.timestamp.slice(0, 10)),
    ),
  )
  await signedTask.destroy()
  assert.equal(events.length, 1)
  assert.equal(events[0].name, 'telegram/signature.logged')
  assert.deepEqual(events[0].data, {
    updateId: 791,
    userId: 456,
    fileName: 'stamped-contract.pdf',
    timestamp: events[0].data.timestamp,
    sha256: events[0].data.sha256,
  })
  assert.match(events[0].data.sha256, /^[a-f0-9]{64}$/)
  assert.equal(JSON.stringify(events[0].data).includes(pdfBytes.toString()), false)
})

test('signing audit entries contain metadata and the output SHA-256 only', async (t) => {
  configureEnv(t)
  const entries = []
  const storage = {
    getSignerName: async () => undefined,
    getSignature: async () => undefined,
    setSignature: async () => {},
    deleteSignature: async () => false,
    appendSigningLog: async (entry) => entries.push(entry),
  }

  await runTelegramSignatureLog(
    {
      updateId: 798,
      userId: 456,
      fileName: 'stamped-contract.pdf',
      timestamp: '2026-01-02T03:04:05.000Z',
      sha256: 'b'.repeat(64),
    },
    { run: async (_id, handler) => handler() },
    storage,
  )

  assert.deepEqual(entries, [
    {
      userId: 456,
      fileName: 'stamped-contract.pdf',
      timestamp: '2026-01-02T03:04:05.000Z',
      sha256: 'b'.repeat(64),
    },
  ])
})

test('returns a retryable error when Inngest cannot accept the event', async (t) => {
  configureEnv(t)
  const loggedErrors = []
  t.mock.method(console, 'error', (...args) => loggedErrors.push(args))
  const send = t.mock.method(inngest, 'send', async () => {
    throw new Error('Test Inngest failure')
  })

  const response = await postWebhook()

  assert.equal(response.status, 502)
  assert.deepEqual(await response.json(), {
    ok: false,
    error: 'Failed to queue Telegram update',
  })
  assert.equal(send.mock.callCount(), 1)
  assert.ok(
    loggedErrors.some(
      ([message, error]) =>
        message === 'Failed to enqueue Telegram update' &&
        error.message === 'Test Inngest failure',
    ),
  )
})

test('generates and sends a Gemini reply in durable steps', async (t) => {
  configureEnv(t)
  const history = mockTelegramHistory(t)
  const requests = mockFetch(t, defaultModel, generatedResponse)
  const { calls, step } = makeStep()

  await runTelegramReply(
    telegramEvent(),
    step,
  )

  assert.equal(requests.geminiRequests, 1)
  assert.deepEqual(requests.sentMessages, [
    { chat_id: 123, text: 'Generated reply' },
  ])
  assert.deepEqual(calls, [
    'load-telegram-history',
    'generate-gemini-reply',
    'send-telegram-message',
    'save-telegram-conversation-turn',
  ])
  assert.deepEqual(history.loads, [[123, 10]])
  assert.deepEqual(history.saves, [
    [123, 123456, 'Original user message', 'Generated reply'],
  ])
})

test('loads chronological history and trims oldest messages to the character budget', async (t) => {
  configureEnv(t)
  process.env.TELEGRAM_HISTORY_LIMIT = '5'
  process.env.TELEGRAM_HISTORY_CHAR_BUDGET = '12'
  const historyMessages = [
    { role: 'user', text: 'oldest' },
    { role: 'assistant', text: 'middle' },
    { role: 'user', text: 'latest' },
  ]
  const history = mockTelegramHistory(t, historyMessages)
  const requests = mockFetch(
    t,
    defaultModel,
    generatedResponse,
    historyMessages.slice(1),
  )
  const { step } = makeStep()

  await runTelegramReply(
    telegramEvent(),
    step,
  )

  assert.deepEqual(history.loads, [[123, 5]])
  assert.equal(requests.geminiRequests, 1)
})

test('does not call Gemini when the Telegram bot token is missing', async (t) => {
  configureEnv(t)
  delete process.env.TELEGRAM_BOT_TOKEN
  const history = mockTelegramHistory(t)
  t.mock.method(console, 'error', () => {})
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('Unexpected request without a Telegram bot token')
  })
  const { calls, step } = makeStep()

  await assert.rejects(
    runTelegramReply(
      telegramEvent(),
      step,
    ),
    /TELEGRAM_BOT_TOKEN is not configured/,
  )

  assert.deepEqual(calls, [])
  assert.deepEqual(history.loads, [])
  assert.equal(fetch.mock.callCount(), 0)
})

test('uses GEMINI_MODEL when configured for the Inngest function', async (t) => {
  const model = 'custom-model-override'
  configureEnv(t, model)
  const requests = mockFetch(t, model, generatedResponse)
  mockTelegramHistory(t)
  const { step } = makeStep()

  await runTelegramReply(
    telegramEvent(),
    step,
  )

  assert.equal(requests.geminiRequests, 1)
})

test('sends a friendly fallback when the Google API key is missing', async (t) => {
  configureEnv(t)
  const history = mockTelegramHistory(t)
  delete process.env.GOOGLE_GENERATIVE_AI_API_KEY
  const loggedErrors = []
  const sentMessages = []
  t.mock.method(console, 'error', (...args) => loggedErrors.push(args))
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(String(input))
    assert.equal(
      url.href,
      'https://api.telegram.org/bottest-telegram-token/sendMessage',
    )
    sentMessages.push(JSON.parse(String(init.body)))
    return Response.json({ ok: true })
  })
  const { step } = makeStep()

  await runTelegramReply(
    telegramEvent(),
    step,
  )

  assert.deepEqual(sentMessages, [
    {
      chat_id: 123,
      text: "Sorry, I couldn't generate a reply right now. Please try again shortly.",
    },
  ])
  assert.ok(
    loggedErrors.some(
      ([message, details]) =>
        message === 'Gemini text generation failed' &&
        details.message === 'GOOGLE_GENERATIVE_AI_API_KEY is not configured',
    ),
  )
  assert.deepEqual(history.saves, [
    [
      123,
      123456,
      'Original user message',
      "Sorry, I couldn't generate a reply right now. Please try again shortly.",
    ],
  ])
})

for (const [statusCode, status, expectedReply] of [
  [429, 'RESOURCE_EXHAUSTED', "I'm a bit busy right now. Please try again shortly."],
  [
    500,
    'INTERNAL',
    "Sorry, I couldn't generate a reply right now. Please try again shortly.",
  ],
]) {
  test(`sends a friendly fallback when Gemini returns HTTP ${statusCode}`, async (t) => {
    configureEnv(t)
    const history = mockTelegramHistory(t)
    const loggedErrors = []
    t.mock.method(console, 'error', (...args) => loggedErrors.push(args))
    const requests = mockFetch(t, defaultModel, () =>
      Response.json(
        {
          error: {
            code: statusCode,
            message: 'Test Gemini API failure',
            status,
          },
        },
        { status: statusCode },
      ),
    )
    const { step } = makeStep()

    await runTelegramReply(
      telegramEvent(),
      step,
    )

    assert.equal(requests.geminiRequests, 1)
    assert.deepEqual(requests.sentMessages, [
      { chat_id: 123, text: expectedReply },
    ])
    assert.ok(
      loggedErrors.some(
        ([message, details]) =>
          message === 'Gemini text generation failed' &&
          details.statusCode === statusCode &&
          details.message === 'Test Gemini API failure',
      ),
    )
    assert.equal(history.saves.length, 1)
  })
}

test('clears only that chat history for /reset and confirms in Telegram', async (t) => {
  configureEnv(t)
  const history = mockTelegramHistory(t)
  const sentMessages = []
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    assert.equal(
      String(input),
      'https://api.telegram.org/bottest-telegram-token/sendMessage',
    )
    sentMessages.push(JSON.parse(String(init.body)))
    return Response.json({ ok: true })
  })
  const { calls, step } = makeStep()

  await runTelegramReply(
    telegramEvent('/reset'),
    step,
  )

  assert.deepEqual(history.clears, [[123]])
  assert.deepEqual(history.loads, [])
  assert.deepEqual(history.saves, [])
  assert.deepEqual(sentMessages, [
    { chat_id: 123, text: 'Conversation history cleared.' },
  ])
  assert.deepEqual(calls, [
    'reset-telegram-history',
    'send-telegram-reset-confirmation',
  ])
})

test('does not save a turn when Telegram fails to send the generated reply', async (t) => {
  configureEnv(t)
  const history = mockTelegramHistory(t)
  t.mock.method(console, 'error', () => {})
  t.mock.method(globalThis, 'fetch', async (input) => {
    const url = new URL(String(input))
    if (url.hostname === 'generativelanguage.googleapis.com') {
      return generatedResponse()
    }
    return Response.json(
      { ok: false, description: 'Test Telegram failure' },
      { status: 500 },
    )
  })
  const { calls, step } = makeStep()

  await assert.rejects(
    runTelegramReply(
      telegramEvent(),
      step,
    ),
    /Telegram sendMessage failed with status 500/,
  )

  assert.deepEqual(history.saves, [])
  assert.deepEqual(calls, [
    'load-telegram-history',
    'generate-gemini-reply',
    'send-telegram-message',
  ])
})
