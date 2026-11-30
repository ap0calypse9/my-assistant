import { Daytona } from '@daytona/sdk'
import { jsonSchema, tool } from 'ai'
import type { Sandbox } from '@daytona/sdk/v0'
import { DAYTONA_US_REGION } from './daytona-config.js'
import { MAX_TELEGRAM_FILE_BYTES, sanitizeTelegramFileName } from './telegram-api.js'

export const MAX_DAYTONA_COMPUTER_CALLS = 5

type ComputerUseInput = {
  action: 'screenshot' | 'inspect' | 'click' | 'type' | 'press' | 'scroll' | 'export'
  x?: number
  y?: number
  text?: string
  key?: string
  modifiers?: string[]
  direction?: 'up' | 'down' | 'left' | 'right'
  amount?: number
  fileName?: string
}

type ComputerUseOutput =
  | { kind: 'text'; text: string }
  | { kind: 'image'; base64: string }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const validateComputerInput = (value: unknown) => {
  if (!isRecord(value) || typeof value.action !== 'string') {
    return { success: false as const, error: new Error('Expected an action') }
  }

  const action = value.action
  if (
    ![
      'screenshot',
      'inspect',
      'click',
      'type',
      'press',
      'scroll',
      'export',
    ].includes(action)
  ) {
    return { success: false as const, error: new Error('Unsupported action') }
  }

  if (
    ['click', 'scroll'].includes(action) &&
    (!Number.isSafeInteger(value.x) ||
      !Number.isSafeInteger(value.y) ||
      (value.x as number) < 0 ||
      (value.y as number) < 0 ||
      (value.x as number) > 4096 ||
      (value.y as number) > 4096)
  ) {
    return {
      success: false as const,
      error: new Error('Coordinates must be integers between 0 and 4096'),
    }
  }

  if (action === 'type' && (typeof value.text !== 'string' || value.text.length > 500)) {
    return {
      success: false as const,
      error: new Error('Text must be a string of at most 500 characters'),
    }
  }

  if (
    action === 'press' &&
    (typeof value.key !== 'string' ||
      value.key.length > 20 ||
      (value.modifiers !== undefined &&
        (!Array.isArray(value.modifiers) ||
          value.modifiers.length > 3 ||
          value.modifiers.some(
            (modifier) =>
              !['ctrl', 'alt', 'shift', 'cmd'].includes(String(modifier)),
          ))))
  ) {
    return {
      success: false as const,
      error: new Error('A valid key and optional modifiers are required'),
    }
  }

  if (
    action === 'scroll' &&
    (!['up', 'down', 'left', 'right'].includes(String(value.direction)) ||
      !Number.isSafeInteger(value.amount) ||
      (value.amount as number) < 1 ||
      (value.amount as number) > 10)
  ) {
    return {
      success: false as const,
      error: new Error('Scroll direction and amount (1-10) are required'),
    }
  }

  if (
    action === 'export' &&
    (typeof value.fileName !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9._ -]{0,119}$/.test(value.fileName) ||
      value.fileName.includes('..'))
  ) {
    return {
      success: false as const,
      error: new Error('Export requires a safe file name'),
    }
  }

  return { success: true as const, value: value as ComputerUseInput }
}

const computerInputSchema = jsonSchema<ComputerUseInput>(
  {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['screenshot', 'inspect', 'click', 'type', 'press', 'scroll', 'export'],
      },
      x: { type: 'integer', minimum: 0, maximum: 4096 },
      y: { type: 'integer', minimum: 0, maximum: 4096 },
      text: { type: 'string', maxLength: 500 },
      key: { type: 'string', maxLength: 20 },
      modifiers: {
        type: 'array',
        items: { type: 'string', enum: ['ctrl', 'alt', 'shift', 'cmd'] },
        maxItems: 3,
      },
      direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
      amount: { type: 'integer', minimum: 1, maximum: 10 },
      fileName: { type: 'string', maxLength: 120 },
    },
    required: ['action'],
    additionalProperties: false,
  },
  { validate: validateComputerInput },
)

export const createDaytonaSandboxForFile = async (
  file: { bytes: Buffer; fileName: string },
) => {
  const apiKey = process.env.DAYTONA_API_KEY?.trim()
  if (!apiKey) {
    throw new Error('DAYTONA_API_KEY is not configured')
  }

  const daytona = new Daytona({ apiKey })
  let sandbox: Sandbox | undefined

  try {
    sandbox = await daytona.v0.create({
      language: 'typescript',
      target: DAYTONA_US_REGION,
      ephemeral: true,
      networkBlockAll: true,
    })
    await sandbox.fs.createFolder('workspace/input', '700')
    await sandbox.fs.createFolder('workspace/output', '700')
    await sandbox.fs.uploadFile(
      file.bytes,
      `workspace/input/${sanitizeTelegramFileName(file.fileName)}`,
    )
    await sandbox.computerUse.start()
    return { daytona, sandbox }
  } catch (error) {
    if (sandbox) {
      await daytona.v0.delete(sandbox, 60, true)
    }
    throw error
  }
}

export const createDaytonaComputerTools = (
  sandbox: Sandbox,
  onFileReady: (file: { bytes: Buffer; fileName: string }) => void,
) => {
  let calls = 0
  let exported = false

  return {
    daytonaComputer: tool({
      description:
        'Use the isolated, offline Daytona desktop only to work with the user-uploaded file. The input file is in workspace/input and any finished file must be saved in workspace/output before using export. Do not visit websites, log in, submit forms, make purchases, or take actions outside the sandbox.',
      inputSchema: computerInputSchema,
      execute: async (input): Promise<ComputerUseOutput> => {
        if (calls >= MAX_DAYTONA_COMPUTER_CALLS) {
          return {
            kind: 'text',
            text: 'The desktop action limit for this reply has been reached.',
          }
        }
        calls += 1

        switch (input.action) {
          case 'screenshot': {
            const result = await sandbox.computerUse.screenshot.takeCompressed({
              format: 'jpeg',
              quality: 55,
              scale: 0.5,
            })
            if (!result.screenshot) {
              throw new Error('Daytona returned an empty screenshot')
            }
            return { kind: 'image', base64: result.screenshot }
          }
          case 'inspect': {
            const tree = await sandbox.computerUse.accessibility.getTree({
              scope: 'all',
              maxDepth: 6,
            })
            return {
              kind: 'text',
              text: JSON.stringify(tree).slice(0, 6000),
            }
          }
          case 'click': {
            const display = await sandbox.computerUse.display.getInfo()
            const primary = display.displays?.[0]
            if (
              !primary ||
              typeof primary.width !== 'number' ||
              typeof primary.height !== 'number'
            ) {
              throw new Error('Daytona did not return desktop dimensions')
            }
            if (input.x! >= primary.width || input.y! >= primary.height) {
              throw new Error('Click coordinates are outside the desktop')
            }
            await sandbox.computerUse.mouse.click(input.x!, input.y!)
            return { kind: 'text', text: 'Clicked the requested desktop position.' }
          }
          case 'type':
            await sandbox.computerUse.keyboard.type(input.text!)
            return { kind: 'text', text: 'Typed the requested text.' }
          case 'press':
            await sandbox.computerUse.keyboard.press(
              input.key!,
              input.modifiers,
            )
            return { kind: 'text', text: 'Pressed the requested key.' }
          case 'scroll': {
            const display = await sandbox.computerUse.display.getInfo()
            const primary = display.displays?.[0]
            if (
              !primary ||
              typeof primary.width !== 'number' ||
              typeof primary.height !== 'number'
            ) {
              throw new Error('Daytona did not return desktop dimensions')
            }
            if (input.x! >= primary.width || input.y! >= primary.height) {
              throw new Error('Scroll coordinates are outside the desktop')
            }
            await sandbox.computerUse.mouse.scroll(
              input.x!,
              input.y!,
              input.direction!,
              input.amount,
            )
            return { kind: 'text', text: 'Scrolled the requested desktop region.' }
          }
          case 'export': {
            if (exported) {
              return {
                kind: 'text',
                text: 'Only one file may be exported in a reply.',
              }
            }
            const fileName = sanitizeTelegramFileName(input.fileName!)
            const bytes = await sandbox.fs.downloadFile(
              `workspace/output/${fileName}`,
            )
            if (bytes.byteLength > MAX_TELEGRAM_FILE_BYTES) {
              throw new Error('The exported file exceeds the 10 MB limit')
            }
            exported = true
            onFileReady({ bytes, fileName })
            return {
              kind: 'text',
              text: `Prepared ${fileName} for delivery to the user.`,
            }
          }
        }
      },
      toModelOutput: ({ output }) =>
        output.kind === 'image'
          ? {
              type: 'content',
              value: [
                {
                  type: 'file',
                  filename: 'desktop-screenshot.jpg',
                  mediaType: 'image/jpeg',
                  data: { type: 'data', data: output.base64 },
                },
              ],
            }
          : {
              type: 'content',
              value: [{ type: 'text', text: output.text }],
            },
    }),
  }
}
