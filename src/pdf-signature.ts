import { getDocument, OPS } from 'pdfjs-dist/legacy/build/pdf.mjs'
import { PDFDocument, StandardFonts, rgb, type PDFFont } from 'pdf-lib'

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

export type PdfFieldTarget = {
  x: number
  y: number
  fieldWidth: number
  fieldHeight: number
  label: string
  fieldName?: string
  formFieldType?: string
}

export type SignatureTarget = {
  signature: PdfFieldTarget
  name?: PdfFieldTarget
  date?: PdfFieldTarget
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

type PdfWidgetAnnotation = {
  annotationType: number
  fieldName: string
  fieldType: string
  rect: number[]
  alternativeText?: string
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

const isPdfWidgetAnnotation = (
  value: unknown,
): value is PdfWidgetAnnotation => {
  if (!isRecord(value)) return false
  return (
    value.annotationType === 20 &&
    typeof value.fieldName === 'string' &&
    typeof value.fieldType === 'string' &&
    isFiniteNumberArray(value.rect) &&
    value.rect.length === 4
  )
}

type HorizontalLine = { x1: number; x2: number; y: number }
type TextLabel = {
  item: PdfTextItem
  label: string
}

const extractHorizontalLines = (
  operations: number[],
  argumentsList: unknown[],
): HorizontalLine[] => {
  const lines: HorizontalLine[] = []
  type Matrix = [number, number, number, number, number, number]
  const identity: Matrix = [1, 0, 0, 1, 0, 0]
  let matrix: Matrix = [...identity]
  const matrixStack: Matrix[] = []
  for (let index = 0; index < operations.length; index += 1) {
    const operation = operations[index]
    if (operation === OPS.save) {
      matrixStack.push([...matrix])
      continue
    }
    if (operation === OPS.restore) {
      matrix = matrixStack.pop() ?? [...identity]
      continue
    }
    if (operation === OPS.transform) {
      const transform = readNumericValues(argumentsList[index])
      if (!transform || transform.length !== 6) continue
      const [a, b, c, d, e, f] = transform
      const [currentA, currentB, currentC, currentD, currentE, currentF] =
        matrix
      if (
        a === undefined ||
        b === undefined ||
        c === undefined ||
        d === undefined ||
        e === undefined ||
        f === undefined
      ) {
        continue
      }
      matrix = [
        currentA * a + currentC * b,
        currentB * a + currentD * b,
        currentA * c + currentC * d,
        currentB * c + currentD * d,
        currentA * e + currentC * f + currentE,
        currentB * e + currentD * f + currentF,
      ]
      continue
    }
    if (operation !== OPS.constructPath) continue
    const operationArguments: unknown = argumentsList[index]
    if (!Array.isArray(operationArguments)) continue
    const coordinates = readNumericValues(operationArguments[2])
    if (
      !coordinates ||
      coordinates.length < 4 ||
      coordinates.length % 2 !== 0
    ) {
      continue
    }
    for (
      let pointIndex = 0;
      pointIndex + 3 < coordinates.length;
      pointIndex += 2
    ) {
      const startX = coordinates[pointIndex]
      const startY = coordinates[pointIndex + 1]
      const endX = coordinates[pointIndex + 2]
      const endY = coordinates[pointIndex + 3]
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
      const transformedStartX =
        matrix[0] * startX + matrix[2] * startY + matrix[4]
      const transformedStartY =
        matrix[1] * startX + matrix[3] * startY + matrix[5]
      const transformedEndX = matrix[0] * endX + matrix[2] * endY + matrix[4]
      const transformedEndY = matrix[1] * endX + matrix[3] * endY + matrix[5]
      lines.push({
        x1: Math.min(transformedStartX, transformedEndX),
        x2: Math.max(transformedStartX, transformedEndX),
        y: (transformedStartY + transformedEndY) / 2,
      })
    }
  }
  return lines
}

const findLabeledFields = (
  textItems: PdfTextItem[],
  lines: HorizontalLine[],
  pattern: RegExp,
): PdfFieldTarget[] => {
  const labels: TextLabel[] = []
  for (const item of textItems) {
    if (/_{3,}/.test(item.str)) continue
    const match = item.str.match(pattern)
    if (match) labels.push({ item, label: match[0].trim().replace(/:$/, '') })
  }
  const matches: Array<{
    label: TextLabel
    line: HorizontalLine
    score: number
  }> = []
  for (const label of labels) {
    const labelX = label.item.transform[4]
    const labelY = label.item.transform[5]
    if (labelX === undefined || labelY === undefined) continue
    const labelRight = labelX + label.item.width
    const nearbyLines = lines
      .filter((line) => {
        const distance = Math.abs(line.y - labelY)
        const horizontalGap = Math.max(
          0,
          line.x1 - labelRight,
          labelX - line.x2,
        )
        return (
          distance >= 2 &&
          distance <= Math.max(80, label.item.height * 5) &&
          horizontalGap <= 45 &&
          line.x2 - line.x1 >= 35
        )
      })
      .map((line) => ({
        line,
        score:
          Math.abs(line.y - labelY) +
          Math.max(0, line.x1 - labelRight, labelX - line.x2) * 2,
      }))
      .sort((left, right) => left.score - right.score)

    const nearest = nearbyLines[0]
    if (!nearest) continue
    const nextLine = nearbyLines[1]
    if (
      nextLine &&
      Math.abs(nextLine.score - nearest.score) < 3
    ) {
      continue
    }
    matches.push({ label, line: nearest.line, score: nearest.score })
  }

  const uniqueMatches = matches.filter((match, index) =>
    matches.slice(0, index).every(
      (other) =>
        Math.abs(other.line.y - match.line.y) > 1 ||
        Math.abs(other.line.x1 - match.line.x1) > 1 ||
        Math.abs(other.line.x2 - match.line.x2) > 1,
    ),
  )
  return uniqueMatches.map(({ label, line }) => {
    const labelX = label.item.transform[4] ?? line.x1
    const labelRight = labelX + label.item.width
    const x = line.x1 >= labelRight - 4 ? line.x1 : labelX
    return {
      x: line.x1,
      y: line.y + 2,
      fieldWidth: line.x2 - line.x1,
      fieldHeight: 28,
      label: label.label,
    }
  })
}

const makeWidgetTarget = (
  annotation: PdfWidgetAnnotation,
  label: string,
): PdfFieldTarget => {
  const [x1, y1, x2, y2] = annotation.rect
  if (
    x1 === undefined ||
    y1 === undefined ||
    x2 === undefined ||
    y2 === undefined
  ) {
    throw new Error('PDF form field has an invalid rectangle')
  }
  return {
    x: Math.min(x1, x2),
    y: Math.min(y1, y2),
    fieldWidth: Math.abs(x2 - x1),
    fieldHeight: Math.abs(y2 - y1),
    label,
    fieldName: annotation.fieldName,
    formFieldType: annotation.fieldType,
  }
}

const normalizedFieldName = (value: string) =>
  value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()

const signatureWidget = (annotation: PdfWidgetAnnotation) =>
  annotation.fieldType === 'Sig' ||
  /\b(signature|sign here|signatory|signed by)\b/i.test(
    normalizedFieldName(
      `${annotation.fieldName} ${annotation.alternativeText ?? ''}`,
    ),
  )

const dateWidget = (annotation: PdfWidgetAnnotation) =>
  /\b(date|dated|signed date|date signed)\b/i.test(
    normalizedFieldName(
      `${annotation.fieldName} ${annotation.alternativeText ?? ''}`,
    ),
  )

const nameWidget = (annotation: PdfWidgetAnnotation) =>
  /\b(name|signer|printed name)\b/i.test(
    normalizedFieldName(
      `${annotation.fieldName} ${annotation.alternativeText ?? ''}`,
    ),
  )

const chooseRelatedDateField = (
  signature: PdfFieldTarget,
  dateFields: PdfFieldTarget[],
): PdfFieldTarget | undefined => {
  if (dateFields.length === 0) return undefined
  if (dateFields.length === 1) return dateFields[0]

  if (signature.fieldName) {
    const signaturePrefix = normalizedFieldName(signature.fieldName)
      .replace(/\b(signature|sign here|signatory|signed by)\b/g, '')
      .trim()
    const matching = dateFields.filter((field) => {
      if (!field.fieldName) return false
      const dateName = normalizedFieldName(field.fieldName)
        .replace(/\b(date|dated|signed)\b/g, '')
        .trim()
      return signaturePrefix && dateName.startsWith(signaturePrefix)
    })
    if (matching.length === 1) return matching[0]
  }

  return dateFields
    .map((field) => ({
      field,
      distance:
        Math.abs(field.x - signature.x) +
        Math.abs(field.y - signature.y) * 2,
    }))
    .sort((left, right) => left.distance - right.distance)[0]?.field
}

const chooseRelatedNameField = (
  signature: PdfFieldTarget,
  nameFields: PdfFieldTarget[],
): PdfFieldTarget | undefined => {
  if (nameFields.length === 0) return undefined
  if (nameFields.length === 1) return nameFields[0]

  if (signature.fieldName) {
    const signaturePrefix = normalizedFieldName(signature.fieldName)
      .replace(/\b(signature|sign here|signatory|signed by)\b/g, '')
      .trim()
    const matching = nameFields.filter((field) => {
      if (!field.fieldName) return false
      const name = normalizedFieldName(field.fieldName)
        .replace(/\b(name|signer|printed)\b/g, '')
        .trim()
      return signaturePrefix && name.startsWith(signaturePrefix)
    })
    if (matching.length === 1) return matching[0]
  }

  return nameFields
    .map((field) => ({
      field,
      distance:
        Math.abs(field.x - signature.x) +
        Math.abs(field.y - signature.y) * 2,
    }))
    .sort((left, right) => left.distance - right.distance)[0]?.field
}

const findInlineTextFields = (
  textItems: PdfTextItem[],
  pattern: RegExp,
  font: PDFFont,
): PdfFieldTarget[] => {
  const fields: PdfFieldTarget[] = []
  for (const item of textItems) {
    const match = item.str.match(pattern)
    const x = item.transform[4]
    const y = item.transform[5]
    const fontSize = Math.hypot(item.transform[0] ?? 0, item.transform[1] ?? 0)
    const label = match?.[1]
    const underscores = match?.[2]
    if (
      !match ||
      x === undefined ||
      y === undefined ||
      !fontSize ||
      !label ||
      !underscores
    ) {
      continue
    }

    const prefix = item.str.slice(
      0,
      (match.index ?? 0) + match[0].indexOf(underscores),
    )
    const prefixWidth = font.widthOfTextAtSize(prefix, fontSize)
    const blankWidth = font.widthOfTextAtSize(underscores, fontSize)
    const measuredWidth = prefixWidth + blankWidth
    if (measuredWidth <= 0) continue
    const scale = item.width / measuredWidth
    fields.push({
      x: x + prefixWidth * scale,
      y,
      fieldWidth: blankWidth * scale,
      fieldHeight: item.height,
      label: label.toLowerCase(),
    })
  }
  return fields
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
    const [annotations, textContent, operatorList] = await Promise.all([
      page.getAnnotations({ intent: 'display' }),
      page.getTextContent(),
      page.getOperatorList(),
    ])
    const textItems: PdfTextItem[] = []
    for (const item of textContent.items) {
      if (isPdfTextItem(item)) textItems.push(item)
    }
    const lines = extractHorizontalLines(
      operatorList.fnArray,
      operatorList.argsArray,
    )
    const widgets = annotations.filter(isPdfWidgetAnnotation)
    const signatureAnnotation = widgets.find(signatureWidget)
    const dateAnnotations = widgets
      .filter(dateWidget)
      .filter((annotation) => annotation !== signatureAnnotation)
    const nameAnnotations = widgets
      .filter(nameWidget)
      .filter(
        (annotation) =>
          annotation !== signatureAnnotation &&
          !dateAnnotations.includes(annotation),
      )
    const signatureField =
      signatureAnnotation !== undefined
        ? makeWidgetTarget(signatureAnnotation, 'Signature form field')
        : findLabeledFields(
            textItems,
            lines,
            /\b(signature|sign here|signatory|signed by)\b/i,
          )[0]
    if (!signatureField) return undefined

    const hasInlineFields = textItems.some((item) =>
      /\b(?:name|date)\s*:?\s*_{3,}/i.test(item.str),
    )
    const measurementDocument = hasInlineFields
      ? await PDFDocument.create()
      : undefined
    const measurementFont = measurementDocument
      ? await measurementDocument.embedFont(StandardFonts.Helvetica)
      : undefined
    const dateFields = [
      ...dateAnnotations.map((annotation) =>
        makeWidgetTarget(annotation, 'Date form field'),
      ),
      ...(measurementFont
        ? findInlineTextFields(
            textItems,
            /\b(date)\s*:?\s*(_{3,})/i,
            measurementFont,
          )
        : []),
      ...findLabeledFields(textItems, lines, /\bdate\b/i),
    ]
    const nameFields = [
      ...nameAnnotations.map((annotation) =>
        makeWidgetTarget(annotation, 'Name form field'),
      ),
      ...(measurementFont
        ? findInlineTextFields(
            textItems,
            /\b(name)\s*:?\s*(_{3,})/i,
            measurementFont,
          )
        : []),
    ]
    const relatedNameField = chooseRelatedNameField(
      signatureField,
      nameFields,
    )
    const relatedDateField = chooseRelatedDateField(
      signatureField,
      dateFields,
    )

    return {
      signature: signatureField,
      ...(relatedNameField ? { name: relatedNameField } : {}),
      ...(relatedDateField ? { date: relatedDateField } : {}),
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
  const signatureTarget = options.target?.signature
  const signatureWidthLimit = signatureTarget
    ? Math.min(pageWidth * 0.3, Math.max(1, signatureTarget.fieldWidth - 8))
    : Math.min(blockWidth * 0.48, 150)
  const signatureHeightLimit = signatureTarget
    ? Math.min(
        48,
        Math.max(1, signatureTarget.fieldHeight > 28
          ? signatureTarget.fieldHeight - 4
          : 48),
      )
    : 40
  const imageScale = Math.min(
    signatureWidthLimit / signature.width,
    signatureHeightLimit / signature.height,
  )
  // Fill the signature line when a tall source image reaches the height cap.
  const imageWidth = signatureTarget
    ? signatureWidthLimit
    : signature.width * imageScale
  const imageHeight = signature.height * imageScale
  const metadataX = Math.min(signatureWidthLimit, blockWidth * 0.48) + 12
  const metadataWidth = blockWidth - metadataX
  const horizontal = options.position.split('-')[1]
  const vertical = options.position.split('-')[0]
  const requestedPosition = `${vertical}-${horizontal}` as SignaturePosition
  const positionOrder: SignaturePosition[] = [
    requestedPosition,
    'bottom-left',
    'bottom-center',
    'bottom-right',
    'top-left',
    'top-center',
    'top-right',
  ]
  const uniquePositions = [...new Set(positionOrder)]
  const getPosition = (position: SignaturePosition) => {
    const [positionVertical, positionHorizontal] = position.split('-')
    return {
      x:
        positionHorizontal === 'left'
          ? 36
          : positionHorizontal === 'right'
            ? pageWidth - blockWidth - 36
            : (pageWidth - blockWidth) / 2,
      y: positionVertical === 'top' ? pageHeight - blockHeight - 36 : 36,
    }
  }
  const targets = options.target
    ? [
        options.target.signature,
        options.target.name,
        options.target.date,
      ].filter(
        (target): target is PdfFieldTarget => target !== undefined,
      )
    : []
  const doesOverlap = (position: SignaturePosition) => {
    const box = getPosition(position)
    return targets.some(
      (target) =>
        box.x < target.x + target.fieldWidth &&
        box.x + blockWidth > target.x &&
        box.y < target.y + target.fieldHeight &&
        box.y + blockHeight > target.y,
    )
  }
  const selectedPosition =
    uniquePositions.find((position) => !doesOverlap(position)) ??
    requestedPosition
  const { x, y } = getPosition(selectedPosition)
  const font = await document.embedFont(StandardFonts.Helvetica)
  const fontSize = 7

  let imageX = x
  let imageY = y + (blockHeight - imageHeight) / 2
  if (signatureTarget) {
    imageX = signatureTarget.x + (signatureTarget.fieldWidth - imageWidth) / 2
    imageY =
      signatureTarget.y +
      (signatureTarget.fieldHeight > 28
        ? (signatureTarget.fieldHeight - imageHeight) / 2
        : 0)
    if (
      imageX < 0 ||
      imageY < 0 ||
      imageX + imageWidth > pageWidth ||
      imageY + imageHeight > pageHeight
    ) {
      throw new Error('The selected signature point is too close to the page edge')
    }
  }

  const drawInlineFieldValue = (
    field: PdfFieldTarget,
    value: string,
    requestedFontSize: number,
  ) => {
    const fontSize = Math.min(
      requestedFontSize,
      field.fieldWidth / font.widthOfTextAtSize(value, 1),
    )
    if (fontSize < 6) {
      throw new Error(`The detected ${field.label.toLowerCase()} field is too small to fill`)
    }
    page.drawRectangle({
      x: field.x - 1,
      y: field.y - 2,
      width: field.fieldWidth + 2,
      height: field.fieldHeight + 4,
      color: rgb(1, 1, 1),
    })
    page.drawText(value, {
      x: field.x,
      y: field.y,
      font,
      size: fontSize,
      color: rgb(0.1, 0.1, 0.1),
    })
  }

  if (options.target?.name) {
    const nameField = options.target.name
    if (nameField.fieldName && nameField.formFieldType === 'Tx') {
      const form = document.getForm()
      const textField = form.getTextField(nameField.fieldName)
      const maxLength = textField.getMaxLength()
      if (maxLength !== undefined && options.signerName.length > maxLength) {
        throw new Error('The detected name field is too short to fill')
      }
      textField.setText(options.signerName)
      form.updateFieldAppearances(font)
    } else {
      drawInlineFieldValue(
        nameField,
        options.signerName,
        Math.min(11, Math.max(6, nameField.fieldHeight * 0.9)),
      )
    }
  }

  if (options.target?.date) {
    const dateField = options.target.date
    const [year, month, day] = options.timestamp.slice(0, 10).split('-')
    if (!year || !month || !day) {
      throw new Error('The signing timestamp is not a valid date')
    }
    let dateValue = `${year}-${month}-${day}`
    if (dateField.fieldName && dateField.formFieldType === 'Tx') {
      const form = document.getForm()
      const textField = form.getTextField(dateField.fieldName)
      const maxLength = textField.getMaxLength()
      const boundedDateValue =
        maxLength === undefined || maxLength >= 10
          ? `${year}-${month}-${day}`
          : maxLength >= 8
            ? `${month}/${day}/${year.slice(-2)}`
            : maxLength >= 5
              ? `${month}/${year.slice(-2)}`
              : undefined
      if (!boundedDateValue) {
        throw new Error('The detected date field is too short to fill')
      }
      dateValue = boundedDateValue
      textField.setText(dateValue)
      form.updateFieldAppearances(font)
    } else {
      drawInlineFieldValue(
        dateField,
        dateValue,
        Math.min(11, Math.max(6, dateField.fieldHeight * 0.9)),
      )
    }
  }

  if (signatureTarget?.fieldName) {
    const form = document.getForm()
    const field = form
      .getFields()
      .find((candidate) => candidate.getName() === signatureTarget.fieldName)
    if (field) form.removeField(field)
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

  return Buffer.from(await document.save({ useObjectStreams: false }))
}
