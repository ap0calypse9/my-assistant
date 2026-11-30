import { getDocument, OPS } from 'pdfjs-dist/legacy/build/pdf.mjs'
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib'

export type SignaturePosition =
  | 'top-left'
  | 'top-center'
  | 'top-right'
  | 'bottom-left'
  | 'bottom-center'
  | 'bottom-right'

export type SignatureInstructions =
  | {
      pageNumber: number
      placement: 'auto'
      position?: SignaturePosition
    }
  | {
      pageNumber: number
      placement: 'corner'
      position: SignaturePosition
    }
  | {
      pageNumber: number
      placement: 'point'
      position?: SignaturePosition
      coordinates: { x: number; y: number }
    }

export type SignatureTarget =
  | {
      kind: 'field'
      x: number
      y: number
      fieldWidth: number
      label: string
      percentX: number
      percentY: number
    }
  | {
      kind: 'point'
      x: number
      y: number
      percentX: number
      percentY: number
    }

const SIGNATURE_PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const SIGNATURE_POSITIONS = new Set<string>([
  'top-left',
  'top-center',
  'top-right',
  'bottom-left',
  'bottom-center',
  'bottom-right',
])

export class InvalidSignaturePdfError extends Error {}

export class InvalidSignerNameError extends Error {}

const isSignaturePosition = (value: string): value is SignaturePosition =>
  SIGNATURE_POSITIONS.has(value)

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isFiniteNumberArray = (value: unknown): value is number[] =>
  Array.isArray(value) &&
  value.every((item) => typeof item === 'number' && Number.isFinite(item))

const readNumericValues = (value: unknown): number[] | undefined => {
  if (isFiniteNumberArray(value)) return value

  if (
    value instanceof Float32Array ||
    value instanceof Float64Array ||
    value instanceof Int32Array ||
    value instanceof Uint32Array ||
    value instanceof Int16Array ||
    value instanceof Uint16Array ||
    value instanceof Int8Array ||
    value instanceof Uint8Array
  ) {
    return Array.from(value)
  }

  if (!isRecord(value)) return undefined
  const entries = Object.entries(value)
  if (!entries.length) return undefined

  const indexedValues = entries
    .map(([key, item]) => ({ index: Number(key), item, key }))
    .sort((left, right) => left.index - right.index)
  if (
    indexedValues.some(
      ({ index, item, key }, expectedIndex) =>
        key !== String(index) ||
        index !== expectedIndex ||
        typeof item !== 'number' ||
        !Number.isFinite(item),
    )
  ) {
    return undefined
  }
  const values: number[] = []
  for (const { item } of indexedValues) {
    if (typeof item !== 'number') return undefined
    values.push(item)
  }
  return values
}

type PdfTextItem = {
  str: string
  transform: number[]
  width: number
  height: number
}

const isPdfTextItem = (value: unknown): value is PdfTextItem => {
  if (!isRecord(value)) return false
  return (
    typeof value.str === 'string' &&
    isFiniteNumberArray(value.transform) &&
    value.transform.length === 6 &&
    typeof value.width === 'number' &&
    Number.isFinite(value.width) &&
    typeof value.height === 'number' &&
    Number.isFinite(value.height)
  )
}

type HorizontalLine = { x1: number; x2: number; y: number }

const extractHorizontalLines = (
  operations: number[],
  argumentsList: unknown[],
): HorizontalLine[] => {
  const lines: HorizontalLine[] = []
  for (let index = 0; index < operations.length; index += 1) {
    if (operations[index] !== OPS.constructPath) continue
    const operationArguments: unknown = argumentsList[index]
    if (!Array.isArray(operationArguments)) continue
    const coordinates = readNumericValues(operationArguments[2])
    if (!coordinates || coordinates.length !== 4) continue
    const [startX, startY, endX, endY] = coordinates
    if (
      startX === undefined ||
      startY === undefined ||
      endX === undefined ||
      endY === undefined ||
      Math.abs(startY - endY) > 1 ||
      Math.abs(endX - startX) < 50
    ) {
      continue
    }
    lines.push({
      x1: Math.min(startX, endX),
      x2: Math.max(startX, endX),
      y: (startY + endY) / 2,
    })
  }
  return lines
}

const findSignatureField = (
  textItems: PdfTextItem[],
  lines: HorizontalLine[],
): { x: number; y: number; fieldWidth: number; label: string } | undefined => {
  const labels = textItems.filter((item) =>
    /^signature\s*:?\s*$/i.test(item.str.trim()),
  )
  if (labels.length !== 1) return undefined

  const label = labels[0]
  if (!label) return undefined
  const labelX = label.transform[4]
  const labelY = label.transform[5]
  if (labelX === undefined || labelY === undefined) return undefined
  const labelRight = labelX + label.width
  const candidates = lines
    .filter((line) => {
      const verticalDistance = line.y - labelY
      const startsAtLabel = Math.abs(line.x1 - labelX) <= 20
      const startsAfterLabel =
        line.x1 >= labelRight - 8 && line.x1 <= labelRight + 24
      return (
        verticalDistance >= Math.max(2, label.height * 0.25) &&
        verticalDistance <= 80 &&
        line.x2 > labelRight + 20 &&
        (startsAtLabel || startsAfterLabel)
      )
    })
    .sort((left, right) => left.y - right.y)

  const uniqueCandidates = candidates.filter(
    (line, index) =>
      !candidates
        .slice(0, index)
        .some(
          (other) =>
            Math.abs(other.y - line.y) <= 1 &&
            Math.abs(other.x1 - line.x1) <= 1 &&
            Math.abs(other.x2 - line.x2) <= 1,
        ),
  )
  if (uniqueCandidates.length !== 1) return undefined

  const line = uniqueCandidates[0]
  if (!line) return undefined
  return {
    x: (line.x1 + line.x2) / 2,
    y: line.y,
    fieldWidth: line.x2 - line.x1,
    label: label.str.trim().replace(/:$/, ''),
  }
}

export const validateSignerName = (value: string) => {
  const signerName = value.trim()
  if (
    !signerName ||
    signerName.length > 60 ||
    /[\u0000-\u001f\u007f]/.test(signerName)
  ) {
    throw new InvalidSignerNameError(
      'The signer name must be 1 to 60 printable characters',
    )
  }
  return signerName
}

export const parseSignatureInstructions = (
  text: string,
): SignatureInstructions | undefined => {
  const pageMatch = text.match(/\bpage\s*#?\s*(\d{1,4})\b/i)
  if (!pageMatch) return undefined

  const pageNumber = Number(pageMatch[1])
  if (!Number.isSafeInteger(pageNumber) || pageNumber < 1) return undefined

  const coordinateMatch = text.match(
    /\bx\s*=\s*(\d{1,3}(?:\.\d+)?)\s*%\s*[,;]\s*y\s*=\s*(\d{1,3}(?:\.\d+)?)\s*%/i,
  )
  if (coordinateMatch) {
    const percentX = Number(coordinateMatch[1])
    const percentY = Number(coordinateMatch[2])
    if (
      percentX < 15 ||
      percentX > 85 ||
      percentY < 15 ||
      percentY > 85
    ) {
      return undefined
    }
    return {
      pageNumber,
      placement: 'point',
      coordinates: { x: percentX, y: percentY },
    }
  }

  const positionMatch = text.match(
    /\b(top|bottom)[\s-]*(left|center|right)\b|\b(left|center|right)[\s-]*(top|bottom)\b/i,
  )
  let position: SignaturePosition | undefined
  if (positionMatch) {
    const vertical = (positionMatch[1] ?? positionMatch[4])?.toLowerCase()
    const horizontal = (positionMatch[2] ?? positionMatch[3])?.toLowerCase()
    if (!vertical || !horizontal) return undefined
    const candidatePosition = `${vertical}-${horizontal}`
    if (!isSignaturePosition(candidatePosition)) return undefined
    position = candidatePosition
  }

  if (position && /\bcorner\b/i.test(text)) {
    return { pageNumber, placement: 'corner', position }
  }
  return {
    pageNumber,
    placement: 'auto',
    ...(position ? { position } : {}),
  }
}

export const getPdfPageCount = async (pdfBytes: Uint8Array) => {
  try {
    const document = await PDFDocument.load(pdfBytes)
    return document.getPageCount()
  } catch {
    throw new InvalidSignaturePdfError('The uploaded file is not a readable PDF')
  }
}

export const resolveSignatureTarget = async (
  pdfBytes: Uint8Array,
  pageNumber: number,
  coordinates?: { x: number; y: number },
): Promise<SignatureTarget | undefined> => {
  const loadingTask = getDocument({
    data: new Uint8Array(pdfBytes),
    useSystemFonts: true,
    useWorkerFetch: false,
  })

  try {
    const document = await loadingTask.promise
    if (
      !Number.isSafeInteger(pageNumber) ||
      pageNumber < 1 ||
      pageNumber > document.numPages
    ) {
      throw new Error('The requested PDF page does not exist')
    }

    const page = await document.getPage(pageNumber)
    const viewport = page.getViewport({ scale: 1 })

    if (coordinates) {
      const [x, y] = viewport.convertToPdfPoint(
        (coordinates.x / 100) * viewport.width,
        (coordinates.y / 100) * viewport.height,
      )
      return {
        kind: 'point',
        x,
        y,
        percentX: coordinates.x,
        percentY: coordinates.y,
      }
    }

    const [textContent, operatorList] = await Promise.all([
      page.getTextContent(),
      page.getOperatorList(),
    ])
    const textItems: PdfTextItem[] = []
    for (const item of textContent.items) {
      if (isPdfTextItem(item)) textItems.push(item)
    }
    const field = findSignatureField(
      textItems,
      extractHorizontalLines(operatorList.fnArray, operatorList.argsArray),
    )
    if (!field) return undefined

    const [viewportX, viewportY] = viewport.convertToViewportPoint(
      field.x,
      field.y + 20,
    )
    return {
      kind: 'field',
      ...field,
      y: field.y,
      percentX: (viewportX / viewport.width) * 100,
      percentY: (viewportY / viewport.height) * 100,
    }
  } finally {
    await loadingTask.destroy()
  }
}

export const stampPdfWithSignature = async (
  pdfBytes: Uint8Array,
  signaturePng: Uint8Array,
  options: {
    pageNumber: number
    position: SignaturePosition
    signerName: string
    timestamp: string
    target?: SignatureTarget
  },
) => {
  const document = await PDFDocument.load(pdfBytes)
  const pages = document.getPages()
  if (
    !Number.isSafeInteger(options.pageNumber) ||
    options.pageNumber < 1 ||
    options.pageNumber > pages.length
  ) {
    throw new Error('The requested PDF page does not exist')
  }

  const page = pages[options.pageNumber - 1]
  if (!page) throw new Error('The requested PDF page does not exist')
  const { width: pageWidth, height: pageHeight } = page.getSize()
  const blockWidth = Math.min(300, pageWidth - 72)
  const blockHeight = 54
  if (blockWidth < 180 || pageHeight < blockHeight + 72) {
    throw new Error('The selected PDF page is too small for the signature stamp')
  }

  const signature = await document.embedPng(signaturePng)
  const signatureWidthLimit = options.target
    ? options.target.kind === 'field'
      ? Math.min(150, options.target.fieldWidth * 0.9)
      : 110
    : Math.min(blockWidth * 0.48, 150)
  const imageScale = Math.min(
    signatureWidthLimit / signature.width,
    40 / signature.height,
  )
  const imageWidth = signature.width * imageScale
  const imageHeight = signature.height * imageScale
  const metadataX = Math.min(signatureWidthLimit, blockWidth * 0.48) + 12
  const metadataWidth = blockWidth - metadataX
  const horizontal = options.position.split('-')[1]
  const vertical = options.position.split('-')[0]
  const x =
    horizontal === 'left'
      ? 36
      : horizontal === 'right'
        ? pageWidth - blockWidth - 36
        : (pageWidth - blockWidth) / 2
  const y =
    vertical === 'top' ? pageHeight - blockHeight - 36 : 36
  const font = await document.embedFont(StandardFonts.Helvetica)
  const fontSize = 7

  let imageX = x
  let imageY = y + (blockHeight - imageHeight) / 2
  if (options.target) {
    imageX = options.target.x - imageWidth / 2
    imageY =
      options.target.kind === 'field'
        ? options.target.y
        : options.target.y - imageHeight / 2
    if (
      imageX < 0 ||
      imageY < 0 ||
      imageX + imageWidth > pageWidth ||
      imageY + imageHeight > pageHeight
    ) {
      throw new Error('The selected signature point is too close to the page edge')
    }
  }

  page.drawImage(signature, {
    x: imageX,
    y: imageY,
    width: imageWidth,
    height: imageHeight,
  })
  page.drawRectangle({
    x: x + metadataX - 4,
    y: y + 6,
    width: metadataWidth + 4,
    height: blockHeight - 12,
    color: rgb(1, 1, 1),
    opacity: 0.9,
    borderColor: rgb(0.35, 0.35, 0.35),
    borderWidth: 0.5,
  })
  page.drawText(
    `Signed by: ${options.signerName}\n${options.timestamp}\nImage stamp - not cryptographic`,
    {
      x: x + metadataX,
      y: y + blockHeight - 19,
      font,
      size: fontSize,
      lineHeight: 9,
      maxWidth: metadataWidth - 8,
      color: rgb(0.1, 0.1, 0.1),
    },
  )

  return Buffer.from(await document.save())
}
