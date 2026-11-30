import { PDFDocument, StandardFonts, rgb } from 'pdf-lib'

export type SignaturePosition =
  | 'top-left'
  | 'top-center'
  | 'top-right'
  | 'bottom-left'
  | 'bottom-center'
  | 'bottom-right'

const SIGNATURE_PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

export class InvalidSignaturePdfError extends Error {}

export class InvalidSignerNameError extends Error {}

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

export const parseSignatureInstructions = (text: string) => {
  const pageMatch = text.match(/\bpage\s*#?\s*(\d{1,4})\b/i)
  const positionMatch = text.match(
    /\b(top|bottom)[\s-]*(left|center|right)\b|\b(left|center|right)[\s-]*(top|bottom)\b/i,
  )

  if (!pageMatch || !positionMatch) return undefined

  const vertical = (positionMatch[1] ?? positionMatch[4]).toLowerCase()
  const horizontal = (positionMatch[2] ?? positionMatch[3]).toLowerCase()

  return {
    pageNumber: Number(pageMatch[1]),
    position: `${vertical}-${horizontal}` as SignaturePosition,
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

export const stampPdfWithSignature = async (
  pdfBytes: Uint8Array,
  signaturePng: Uint8Array,
  options: {
    pageNumber: number
    position: SignaturePosition
    signerName: string
    timestamp: string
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
  const { width: pageWidth, height: pageHeight } = page.getSize()
  const blockWidth = Math.min(300, pageWidth - 72)
  const blockHeight = 54
  if (blockWidth < 180 || pageHeight < blockHeight + 72) {
    throw new Error('The selected PDF page is too small for the signature stamp')
  }

  const signature = await document.embedPng(signaturePng)
  const signatureWidth = Math.min(blockWidth * 0.48, 150)
  const signatureHeight = Math.min(
    40,
    signatureWidth * (signature.height / signature.width),
  )
  const imageScale = Math.min(
    signatureWidth / signature.width,
    40 / signature.height,
  )
  const imageWidth = signature.width * imageScale
  const imageHeight = signature.height * imageScale
  const metadataX = signatureWidth + 12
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

  page.drawImage(signature, {
    x,
    y: y + (blockHeight - imageHeight) / 2,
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
