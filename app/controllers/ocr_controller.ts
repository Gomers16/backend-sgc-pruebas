// app/controllers/ocr_controller.ts
import type { HttpContext } from '@adonisjs/core/http'
import { cuid } from '@adonisjs/core/helpers'
import app from '@adonisjs/core/services/app'
import fs from 'node:fs/promises'
import path from 'node:path'
import Tesseract from 'tesseract.js'
import {
  cleanNit,
  cleanPin,
  cleanSimple,
  esPlantillaActivAutos,
  extractActivAutos,
  extraerPrefijoConsecutivo,
  normalizePlate,
  pickDate,
  pickTime,
  toLocalDatetimeISO,
  validarTotales,
} from '#services/ocr_ticket_parser'

const TMP_DIR = app.makePath('uploads/ocr_tmp')

type OCRWord = {
  text: string
  bbox: { x0: number; y0: number; x1: number; y1: number }
  confidence: number
}

export default class OcrController {
  /** POST /api/ocr/parse-ticket (archivo image/*) */
  public async parseTicket({ request, response }: HttpContext) {
    const file = request.file('archivo', { size: '8mb', extnames: ['jpg', 'jpeg', 'png'] })
    if (!file) return response.badRequest({ ok: false, message: 'archivo (image/*) requerido' })
    if (!file.isValid) return response.badRequest({ ok: false, message: file.errors })

    await fs.mkdir(TMP_DIR, { recursive: true })
    const name = `${cuid()}.${file.extname}`
    const srcPath = path.join(TMP_DIR, `src_${name}`)
    const prePath = path.join(TMP_DIR, `pre_${name}`)
    await fs.copyFile(file.tmpPath!, srcPath)

    try {
      // 1) Preproceso (si hay sharp)
      const usedSharp = await this.tryPreprocessWithSharp(srcPath, prePath)
      const imagePath = usedSharp ? prePath : srcPath

      // 2) OCR global
      const { data } = await Tesseract.recognize(imagePath, 'spa+eng', {
        tessedit_pageseg_mode: '6',
        preserve_interword_spaces: '1',
        user_defined_dpi: '300',
      } as any)

      const text = (data?.text || '').trim()
      // Accede a las palabras con type assertion
      const words = ((data as any)?.words || []) as OCRWord[]
      const one = text.replace(/\s{2,}/g, ' ')

      // 3) Detector de plantilla Activautos → extractor dedicado
      let campos: any | null = null
      if (esPlantillaActivAutos(text)) {
        const base = extractActivAutos(text)
        const rois = await this.extractByROI(imagePath, words)
        let pinFinal = rois.pin || base.pin
        if (rois.pin) {
          const tieneSufijo = /\s[A-Z]\d{1,3}$/.test(rois.pin)
          if (!tieneSufijo) {
            // Buscar sufijo directamente en la línea del PIN del texto original
            const pinLinea = (text.match(/^.*\bPIN\b[:\s]*(.+)$/im) || [])[1] || ''
            const sufijoTexto = pinLinea.toUpperCase().match(/\b([A-Z]\d{1,3})\s*$/)?.[1] || null
            pinFinal = sufijoTexto ? `${rois.pin} ${sufijoTexto}` : rois.pin
          }
        }
        campos = { ...base, pin: pinFinal }
      }

      if (!campos) {
        // 4) Fallback: por texto + ROI y combinación
        const base = this.extractByText(one)
        const rois = await this.extractByROI(imagePath, words)
        campos = {
          placa: normalizePlate(rois.placa || base.placa),
          nit: rois.nit || base.nit,
          pin: rois.pin || base.pin,
          marca: rois.marca || base.marca,
          vendedor: rois.vendedor || base.vendedor,
          prefijo: rois.prefijo || base.prefijo,
          consecutivo: rois.consecutivo || base.consecutivo,
          // fecha/hora por texto suele ser más robusto
          fechaHora: base.fechaHora,
          subtotal: rois.subtotal ?? base.subtotal ?? 0,
          iva: rois.iva ?? base.iva ?? 0,
          totalFactura: rois.totalFactura ?? base.totalFactura ?? base.total ?? 0,
          total: rois.totalFactura ?? base.total ?? 0,
        }
      }

      const pinTieneAmbiguos = /[08]/.test(campos.pin || '')
      // subtotal + IVA − retenciones = total: si no cuadra, el front marca los
      // campos y muestra la corrección propuesta (no se aplica sola).
      const totales = validarTotales(campos)
      const advertencias: string[] = []
      if (pinTieneAmbiguos) {
        advertencias.push('El PIN puede contener dígitos 0/8 confundidos, verifique manualmente')
      }
      if (totales.mensaje) advertencias.push(totales.mensaje)
      return {
        ok: true,
        text,
        campos,
        validacion: { totales },
        advertencias,
      }
    } catch (err) {
      console.error('OCR backend error:', err)
      return response.internalServerError({ ok: false, message: 'Error ejecutando OCR' })
    } finally {
      fs.rm(srcPath).catch(() => {})
      fs.rm(prePath).catch(() => {})
    }
  }

  // ================= PREPROCESO (sharp opcional) =================
  private async tryPreprocessWithSharp(src: string, out: string): Promise<boolean> {
    try {
      const mod = await import('sharp').catch(() => null)
      const sharp = mod?.default
      if (!sharp) return false
      // Siempre a 2200 px de ancho, también agrandando: con fotos pequeñas
      // (p. ej. 371 px de ancho) Tesseract lee los 0 como 8 en todo el ticket
      // ("81/12/2626", "88:54:59", "18525", "294.388").
      await sharp(src)
        .rotate()
        .resize({ width: 2200, kernel: 'lanczos3' })
        .grayscale()
        .normalize()
        .sharpen(1.2, 1, 0.7)
        .threshold(165)
        .toFormat('png', { compressionLevel: 9 })
        .toFile(out)
      return true
    } catch {
      return false
    }
  }

  // ================= EXTRACCIÓN POR ROI =================
  private async extractByROI(imagePath: string, words: OCRWord[]) {
    const lines = this.groupByLine(words)

    const roi = (label: RegExp) => this.findRightROI(lines, label)
    const read = async (r: any, whitelist?: string) => {
      if (!r) return null
      const buf = await this.crop(imagePath, r)
      const { data } = await Tesseract.recognize(buf, 'spa+eng', {
        tessedit_pageseg_mode: '7',
        user_defined_dpi: '300',
        ...(whitelist ? { tessedit_char_whitelist: whitelist } : {}),
      } as any)
      return (data?.text || '').trim()
    }

    // ROIs
    const roiPlaca = roi(/^\s*PLACA\b/i)
    const roiNit = roi(/\bNIT\b/i)
    const roiPin = roi(/\bPIN\b/i)
    const roiMarca = roi(/\bMARCA\b/i)
    const roiVen = roi(/\bVEN(?:DEDOR)?\b/i)
    const roiFV = roi(/\b(FV|FE)\b/i)
    const roiSub = roi(/\bSUB\s*TOTAL\b|\bSUBTOTAL\b/i)
    const roiIva = roi(/\bIVA\b/i)
    const roiTot = roi(/\bTOTAL\s*FACTURA\b/i) || roi(/\bTOTAL\b/i)

    // Lecturas con whitelist
    const placaRaw = await read(roiPlaca, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789- ')
    const nitRaw = await read(roiNit, '0123456789.- ')
    // PIN: multipass para mayor precisión en dígitos 0↔8
    const pinMulti = roiPin ? await this.readPinMultipass(imagePath, roiPin) : null
    const pinFullRaw = await read(roiPin, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 ')
    const pinRaw = this.combinePin(pinMulti, pinFullRaw)
    const marcaRaw = await read(roiMarca)
    const venRaw = await read(roiVen)
    const fvRaw = await read(roiFV, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789- ')
    const subRaw = await read(roiSub, '$0123456789., ')
    const ivaRaw = await read(roiIva, '$0123456789., ')
    const totRaw = await read(roiTot, '$0123456789., ')

    const cleanMoney = (s?: string | null) => (s ? Number(s.replace(/[^\d]/g, '') || '0') : 0)
    // El ROI es lo que va a la derecha de "FV": se le antepone para el parser.
    const prefCons = extraerPrefijoConsecutivo(fvRaw ? `FV ${fvRaw}` : null)

    return {
      placa: normalizePlate(this.takeFirstToken(placaRaw)),
      nit: cleanNit(nitRaw),
      pin: cleanPin(pinRaw),
      marca: cleanSimple(marcaRaw),
      vendedor: cleanSimple(venRaw),
      prefijo: prefCons.prefijo,
      consecutivo: prefCons.consecutivo,
      subtotal: cleanMoney(subRaw),
      iva: cleanMoney(ivaRaw),
      totalFactura: cleanMoney(totRaw),
    }
  }

  private async crop(imagePath: string, r: { x0: number; y0: number; x1: number; y1: number }) {
    const { default: sharp } = await import('sharp')
    const left = Math.max(r.x0 - 6, 0)
    const top = Math.max(r.y0 - 6, 0)
    const width = Math.max(r.x1 - r.x0 + 12, 12)
    const height = Math.max(r.y1 - r.y0 + 12, 12)
    return sharp(imagePath)
      .extract({ left, top, width, height })
      .grayscale()
      .normalize()
      .toFormat('png')
      .toBuffer()
  }

  // ================= MULTIPASS PIN (voto por mayoría dígito a dígito) =================
  private async readPinMultipass(
    imagePath: string,
    roi: { x0: number; y0: number; x1: number; y1: number }
  ): Promise<string | null> {
    const { default: sharp } = await import('sharp')
    const left = Math.max(roi.x0 - 6, 0)
    const top = Math.max(roi.y0 - 6, 0)
    const width = Math.max(roi.x1 - roi.x0 + 12, 12)
    const height = Math.max(roi.y1 - roi.y0 + 12, 12)

    // 3 pasadas con distintos thresholds
    const thresholds = [140, 165, 190]
    const resultados: string[] = []

    for (const t of thresholds) {
      const buf = await sharp(imagePath)
        .extract({ left, top, width, height })
        .resize(width * 4)
        .grayscale()
        .normalize()
        .sharpen(2, 1, 0.5)
        .threshold(t)
        .toFormat('png')
        .toBuffer()

      const { data } = await Tesseract.recognize(buf, 'eng', {
        tessedit_pageseg_mode: '7',
        user_defined_dpi: '300',
        tessedit_char_whitelist: '0123456789',
      } as any)

      const digits = (data?.text || '').replace(/\D/g, '')
      if (digits.length >= 6) resultados.push(digits)
    }

    if (!resultados.length) return null

    // Voto por mayoría dígito a dígito
    const maxLen = Math.max(...resultados.map((r) => r.length))
    let pinFinal = ''
    for (let i = 0; i < maxLen; i++) {
      const votos: Record<string, number> = {}
      for (const r of resultados) {
        const d = r[i]
        if (d) votos[d] = (votos[d] || 0) + 1
      }
      const ganador = Object.entries(votos).sort((a, b) => b[1] - a[1])[0]?.[0] || '0'
      pinFinal += ganador
    }

    return pinFinal.length >= 6 ? pinFinal : null
  }

  private takeFirstToken(s?: string | null) {
    if (!s) return null
    const t = s.replace(/\s+/g, ' ').trim()
    const tok = t.split(' ')[0] || ''
    return tok.replace(/[^\w-]/g, '') || null
  }

  // ================= EXTRACCIÓN POR TEXTO (GENÉRICO) =================
  private extractByText(one: string) {
    const pullNum = (s?: string | null) => (s ? Number(String(s).replace(/[^\d]/g, '')) || 0 : 0)

    const pickLine = (re: RegExp) => {
      const m = one.match(new RegExp(`(^|\\n)\\s*${re.source}[:\\s-]*([^\\n]+)`, re.flags + ''))
      return m ? m[2].trim() : null
    }

    const placa = normalizePlate(
      this.takeFirstToken(pickLine(/PLACA/i)) ||
        this.takeFirstToken(one.match(/\b([A-Z]{3}\d{2,3}[A-Z]?)\b/)?.[1])
    )
    const nit = cleanNit(pickLine(/NIT/i))
    const pin = cleanPin(pickLine(/PIN/i))
    const marca = cleanSimple(pickLine(/MARCA/i))
    const vendedor = cleanSimple(pickLine(/VEN(?:DEDOR)?/i))

    const { prefijo, consecutivo } = extraerPrefijoConsecutivo(one)

    // Línea que contenga FECHA y posiblemente HORA
    const rawFechaLine = (one.match(/(^|\n).*?FECHA[^\n]*$/im) || [])[0] || ''
    const fechaTok = pickDate(rawFechaLine) || pickDate(pickLine(/FECHA/i) || '')
    const horaTok = pickTime(rawFechaLine) || pickTime(pickLine(/HORA/i) || '')
    const fechaHora = toLocalDatetimeISO(fechaTok, horaTok)

    const mSub =
      one.match(/\bSUB\s*TOTAL[:\s]*\$?\s*([\d\.,]+)/i) ||
      one.match(/\bSUBTOTAL[:\s]*\$?\s*([\d\.,]+)/i)
    const mIva = one.match(/\bIVA(?:\s*\(\d+%?\))?[:\s]*\$?\s*([\d\.,]+)/i)
    const mTotFac = one.match(/\bTOTAL\s*FACTURA[:\s]*\$?\s*([\d\.,]+)/i)
    const mTot = one.match(/\bTOTAL[:\s]*\$?\s*([\d\.,]+)/i)

    return {
      placa,
      nit,
      pin,
      marca,
      vendedor,
      prefijo,
      consecutivo,
      fechaHora,
      subtotal: pullNum(mSub?.[1]),
      iva: pullNum(mIva?.[1]),
      totalFactura: pullNum(mTotFac?.[1]) || pullNum(mTot?.[1]),
      total: pullNum(mTot?.[1]),
    }
  }

  // ================= UTILIDADES ROI/LÍNEA =================
  private groupByLine(words: OCRWord[]) {
    if (!words?.length) return [] as OCRWord[][]
    const sorted = [...words].sort((a, b) => a.bbox.y0 - b.bbox.y0 || a.bbox.x0 - b.bbox.x0)
    const lines: OCRWord[][] = []
    const tol = 10
    for (const w of sorted) {
      const cy = (w.bbox.y0 + w.bbox.y1) / 2
      const last = lines[lines.length - 1]
      if (!last) {
        lines.push([w])
        continue
      }
      const ly = (last[0].bbox.y0 + last[0].bbox.y1) / 2
      if (Math.abs(cy - ly) <= tol) last.push(w)
      else lines.push([w])
    }
    for (const line of lines) line.sort((a, b) => a.bbox.x0 - b.bbox.x0)
    return lines
  }

  private findRightROI(lines: OCRWord[][], keyRegex: RegExp) {
    const labelRegex =
      /\b(PLACA|NIT|PIN|MARCA|VEN(?:DEDOR)?|FV|FE|SUB\s*TOTAL|SUBTOTAL|TOTAL\s*FACTURA|TOTAL|IVA|HORA|FECHA)\b/i
    for (const line of lines) {
      const lineText = line.map((w) => w.text).join(' ')
      if (!keyRegex.test(lineText)) continue
      const idx = line.findIndex((w) => keyRegex.test(w.text))
      if (idx === -1) continue

      let r = idx + 1
      while (r < line.length && !labelRegex.test(line[r].text)) r++
      const toks = line.slice(idx + 1, r)
      if (!toks.length) continue

      const x0 = Math.min(...toks.map((t) => t.bbox.x0))
      const x1 = Math.max(...toks.map((t) => t.bbox.x1))
      const y0 = Math.min(...toks.map((t) => t.bbox.y0))
      const y1 = Math.max(...toks.map((t) => t.bbox.y1))
      if (x1 - x0 < 8 || y1 - y0 < 8) continue
      return { x0, y0, x1, y1 }
    }
    return null
  }

  private combinePin(numPart?: string | null, fullPart?: string | null): string | null {
    const num = (numPart || '').replace(/\D/g, '')
    if (!num || num.length < 6) return null
    const sufijo = (fullPart || '').toUpperCase().match(/\b([A-Z]\d{1,3})\b/)?.[1] || null
    return sufijo ? `${num} ${sufijo}` : num
  }
} // ← cierra la clase
