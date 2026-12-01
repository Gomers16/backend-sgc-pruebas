// app/services/ocr_ticket_parser.ts
//
// Parser puro del texto OCR de los tickets de caja (plantilla Activautos).
// Sin Tesseract ni sharp: recibe el texto y devuelve los campos, para poder
// probarlo con texto fijo (tests/unit/ocr_ticket_parser.spec.ts).

export type CamposTicket = {
  placa: string | null
  nit: string | null
  pin: string | null
  marca: string | null
  vendedor: string | null
  prefijo: string | null
  consecutivo: string | null
  /** YYYY-MM-DDTHH:mm:ss; null si falta la fecha o la hora (no se inventa 00:00). */
  fechaHora: string | null
  /** YYYY-MM-DD */
  fecha: string | null
  /** HH:mm:ss (24 h) */
  hora: string | null
  subtotal: number
  iva: number
  /** RTE IVA + RTE FUENTE + RTE ICA (se restan del total). */
  retenciones: number
  totalFactura: number
  total: number
  /** Valor del "DETALLE DEL PAGO" (EFECTIVO / T DEBITO …); 0 si no se leyó. */
  totalPago: number
}

/** ¿El texto es de la plantilla Activautos (Ibagué y Bogotá)? */
export function esPlantillaActivAutos(text: string) {
  return /activautos\.com|TIQUETE\s+POS\s+NO/i.test(text)
}

// ================== EXTRACTOR ESPECIALIZADO (ACTIVAUTOS) ==================
export function extractActivAutos(fullText: string): CamposTicket {
  const txt = norm(fullText)

  // ——— Cabecera: FECHA y HORA suelen venir en la misma línea, pero el OCR
  // puede partirla; cada una se busca en su propia línea y, si no, en todo el
  // texto (la primera fecha/hora del ticket es la de la cabecera).
  const fechaLine = (txt.match(/(^|\n).*?FECHA[^\n]*/im) || [])[0] || ''
  const horaLine = (txt.match(/(^|\n).*?HORA[^\n]*/im) || [])[0] || ''

  const fechaTok =
    pickDate(fechaLine) || pickDate(matchAfterLabel(txt, /FECHA/i) || '') || pickDate(txt)
  const horaTok =
    pickTime(horaLine) ||
    pickTime(fechaLine) ||
    pickTime(matchAfterLabel(txt, /HORA/i) || '') ||
    pickTime(txt, true)

  const nit = matchAfterLabel(txt, /NIT\b/i)
  const vendedor = matchAfterLabel(txt, /VEND(?:EDOR)?/i)
  const placaRaw = matchAfterLabel(txt, /PLACA\b/i)
  const pinLine = (txt.match(/^.*\bPIN\b[:\s]*(.+)$/im) || [])[1] || matchAfterLabel(txt, /PIN\b/i)
  const pinRaw = pinLine
  const marcaRaw = matchAfterLabel(txt, /MARCA\b/i)

  // Cabecera "TIQUETE POS No   FV FE - 12174" / "FV POS1 - 10525"
  const { prefijo, consecutivo } = extraerPrefijoConsecutivo(txt)

  // Totales (líneas exactas). El IVA va anclado al inicio de línea para no
  // confundirse con "IVA REGIMEN COMUN" (cabecera) ni con "RTE IVA".
  const subLine =
    txt.match(/^[ \t]*SUB\s*TOTAL[ \t:]+([$\d\.\, ]+)/im)?.[1] ||
    matchAfterLabel(txt, /SUB\s*TOTAL|SUBTOTAL/i)
  const ivaLine =
    txt.match(/^[ \t]*IVA[ \t:]+([$\d\.\, ]+)$/im)?.[1] ||
    txt.match(/^[ \t]*IVA[ \t:]+([$\d\.\, ]+)/im)?.[1] ||
    matchAfterLabel(txt, /IVA\b/i)
  const totFac =
    txt.match(/^[ \t]*TOTAL\s+FACTURA[ \t:]+([$\d\.\, ]+)/im)?.[1] ||
    matchAfterLabel(txt, /TOTAL\s*FACTURA/i) ||
    matchAfterLabel(txt, /^TOTAL$/i)
  const rte = (label: string) =>
    moneyToInt(txt.match(new RegExp(`^[ \\t]*RTE\\s*${label}[ \\t:]+([$\\d\\.\\, ]+)`, 'im'))?.[1])
  const retenciones = rte('IVA') + rte('FUENTE') + rte('ICA')
  // "DETALLE DEL PAGO:\nEFECTIVO : 338.696" (o T DEBITO, T CREDITO…)
  const pagoLine = txt.match(/DETALLE\s+DEL\s+PAGO[^\n]*\n[^\n:]*:\s*\$?\s*([\d\.\,]+)/i)?.[1]

  // Normalizaciones
  const placa = normalizePlate(placaRaw || '')
  const pin = cleanPin(
    (pinRaw || '')
      .toUpperCase()
      .replace(/[^A-Z0-9\- ]/g, '')
      .trim()
  )

  // Fecha y hora por separado: sin hora no se arma fechaHora (antes quedaba
  // 00:00:00 y parecía una hora válida).
  const fechaIso = toLocalDatetimeISO(fechaTok || null, null)
  const fecha = fechaIso ? fechaIso.slice(0, 10) : null
  const hora = horaTok ? to24h(horaTok) : null
  const totalFactura = moneyToInt(totFac)

  return {
    placa: placa || null,
    nit: cleanNit(nit || ''),
    pin,
    marca: cleanSimple(marcaRaw || ''),
    vendedor: cleanSimple(vendedor || ''),
    prefijo,
    consecutivo,
    fechaHora: fecha && hora ? `${fecha}T${hora}` : null,
    fecha,
    hora,
    subtotal: moneyToInt(subLine),
    iva: moneyToInt(ivaLine),
    retenciones,
    totalFactura,
    total: totalFactura,
    totalPago: moneyToInt(pagoLine),
  }
}

// ================= PREFIJO + CONSECUTIVO =================
/**
 * Lee el prefijo de resolución y el consecutivo de la cabecera del ticket:
 *   "TIQUETE POS No   FV FE - 12174"   → { prefijo: 'FE',   consecutivo: '12174' }
 *   "TIQUETE POS No   FV POS1 - 10525" → { prefijo: 'POS1', consecutivo: '10525' }
 * "FV" (factura de venta) va en todos los tickets: el prefijo es lo que sigue.
 * Acepta prefijos con número (POS1, "POS 1"), guion/dos puntos opcionales y
 * O↔0 en la parte de letras ("P0S1"). Se ancla en "FV" para no tomar el
 * "POS No" de "TIQUETE POS No".
 */
export function extraerPrefijoConsecutivo(s?: string | null): {
  prefijo: string | null
  consecutivo: string | null
} {
  const vacio = { prefijo: null, consecutivo: null }
  if (!s) return vacio
  const up = s.toUpperCase()
  const PREF = String.raw`([A-Z0-9]{1,5}(?:\s?\d{1,2})?)`
  const patrones = [
    // FV <pref> - <num>
    new RegExp(String.raw`\bF\s?V[\s:.]*${PREF}\s*[-–:]\s*(\d{3,8})\b`),
    // FV <pref> <num>
    new RegExp(String.raw`\bF\s?V[\s:.]*([A-Z][A-Z0-9]{0,4})\s+(\d{3,8})\b`),
    // El OCR perdió "FV": "TIQUETE POS No   POS1 - 10525"
    new RegExp(String.raw`TIQUETE\s+POS\s+N[O0º°]\.?\s+${PREF}\s*[-–:]?\s*(\d{3,8})\b`),
  ]
  for (const re of patrones) {
    const m = up.match(re)
    if (!m) continue
    const prefijo = normalizarPrefijo(m[1])
    if (prefijo) return { prefijo, consecutivo: m[2] }
  }
  return vacio
}

/** "P0S 1" → "POS1"; "FE" → "FE". null si no tiene letras (era un número). */
function normalizarPrefijo(raw: string): string | null {
  // Letras al inicio y dígitos (opcionales) al final; en la parte de letras
  // el OCR confunde O con 0.
  const [, letras = '', digitos = ''] = raw.replace(/\s+/g, '').match(/^([A-Z0-9]*?)(\d*)$/) || []
  const out = `${letras.replace(/0/g, 'O')}${digitos}`
  return /^[A-Z]/.test(out) && out.length <= 6 ? out : null
}

// ================= COHERENCIA DE TOTALES =================
export const TOLERANCIA_TOTALES = 2 // pesos (redondeo)
const IVA_TARIFA_MAXIMA = 0.19

export type CampoTotal = 'subtotal' | 'iva' | 'totalFactura'

export type ValidacionTotales = {
  /** null: faltan valores para validar (subtotal o total en 0). */
  cuadra: boolean | null
  /** (subtotal + iva - retenciones) - total */
  diferencia: number
  camposRevisar: CampoTotal[]
  /** Corrección probable (un dígito por campo); nunca se aplica sola. */
  sugerencia: {
    subtotal: number
    iva: number
    totalFactura: number
    cambios: { campo: CampoTotal; leido: number; propuesto: number }[]
  } | null
  mensaje: string | null
}

/**
 * subtotal + IVA − retenciones debe ser igual al total (± tolerancia).
 * Si no cuadra, busca la corrección más simple: cambiar o quitar UN dígito en
 * uno o más campos de modo que la suma cuadre exacto y el IVA no pase del 19 %
 * del subtotal. Solo se propone si hay
 * una única corrección de costo mínimo (si hay varias igual de probables, no
 * se adivina). El total no se toca si coincide con el valor del pago.
 */
export function validarTotales(c: {
  subtotal: number
  iva: number
  totalFactura: number
  retenciones?: number
  totalPago?: number
}): ValidacionTotales {
  const sub = Number(c.subtotal) || 0
  const iva = Number(c.iva) || 0
  const tot = Number(c.totalFactura) || 0
  const ret = Number(c.retenciones) || 0
  if (!sub || !tot) {
    return { cuadra: null, diferencia: 0, camposRevisar: [], sugerencia: null, mensaje: null }
  }
  const diferencia = sub + iva - ret - tot
  if (Math.abs(diferencia) <= TOLERANCIA_TOTALES) {
    return { cuadra: true, diferencia, camposRevisar: [], sugerencia: null, mensaje: null }
  }

  const totalConfirmado = !!c.totalPago && c.totalPago === tot
  const opciones = (n: number, fijo = false) => {
    const m = new Map<number, number>([[n, 0]])
    if (!fijo) for (const v of variantesUnDigito(n)) if (!m.has(v)) m.set(v, 1)
    return m
  }
  const subs = opciones(sub)
  const ivas = opciones(iva, iva === 0)
  const tots = opciones(tot, totalConfirmado)

  let mejor = Infinity
  let soluciones: { s: number; i: number; t: number }[] = []
  for (const [s, cs] of subs) {
    for (const [i, ci] of ivas) {
      // El IVA sale de una tarifa ≤ 19 % sobre parte del subtotal: un IVA
      // mayor no es una lectura posible.
      if (i > s * IVA_TARIFA_MAXIMA + TOLERANCIA_TOTALES) continue
      const t = s + i - ret
      const ct = tots.get(t)
      if (ct === undefined) continue
      const costo = cs + ci + ct
      if (costo === 0 || costo > 2) continue
      if (costo < mejor) {
        mejor = costo
        soluciones = []
      }
      if (costo === mejor) soluciones.push({ s, i, t })
    }
  }

  let sugerencia: ValidacionTotales['sugerencia'] = null
  let camposRevisar: CampoTotal[] = ['subtotal', 'iva', 'totalFactura']
  if (soluciones.length === 1) {
    const { s, i, t } = soluciones[0]
    const cambios: { campo: CampoTotal; leido: number; propuesto: number }[] = []
    if (s !== sub) cambios.push({ campo: 'subtotal', leido: sub, propuesto: s })
    if (i !== iva) cambios.push({ campo: 'iva', leido: iva, propuesto: i })
    if (t !== tot) cambios.push({ campo: 'totalFactura', leido: tot, propuesto: t })
    sugerencia = { subtotal: s, iva: i, totalFactura: t, cambios }
    camposRevisar = cambios.map((x) => x.campo)
  }

  const fmt = (n: number) => n.toLocaleString('es-CO')
  const mensaje =
    `Subtotal + IVA${ret ? ' − retenciones' : ''} (${fmt(sub + iva - ret)}) no cuadra con el ` +
    `total (${fmt(tot)}); diferencia ${fmt(diferencia)}. Revise los valores contra el ticket.`
  return { cuadra: false, diferencia, camposRevisar, sugerencia, mensaje }
}

/** Valores que resultan de cambiar un dígito por otro o de quitar un dígito. */
function variantesUnDigito(n: number): number[] {
  const d = String(n)
  const out = new Set<number>()
  for (let k = 0; k < d.length; k++) {
    for (let x = 0; x <= 9; x++) {
      if (String(x) === d[k]) continue
      if (k === 0 && x === 0) continue // "044316" sería quitar, no cambiar
      out.add(Number(d.slice(0, k) + x + d.slice(k + 1)))
    }
    if (d.length > 1) {
      const sin = d.slice(0, k) + d.slice(k + 1)
      if (!sin.startsWith('0')) out.add(Number(sin))
    }
  }
  out.delete(n)
  return [...out]
}

// ================= NORMALIZADORES =================
export function cleanSimple(s?: string | null) {
  if (!s) return null
  return (
    s
      .replace(/\s{2,}/g, ' ')
      .replace(/[^\wÁÉÍÓÚÑ°\s\-\.]/g, '')
      .trim() || null
  )
}

export function cleanNit(s?: string | null) {
  if (typeof s !== 'string') return null
  const t = s.trim()
  if (!t) return null
  return t.replace(/\s+/g, '').replace(/[^\d\-\.]/g, '') || null
}

export function cleanPin(s?: string | null) {
  if (!s) return null
  return s.trim() || null
}

/** Normaliza placas colombianas (AAA123 / AAA12A) corrigiendo O↔0, I↔1, S↔5 por posición sin forzar cambios injustificados */
export function normalizePlate(p?: string | null) {
  if (!p) return null
  let s = p.toUpperCase().replace(/[\s\-]/g, '')
  if (s.length < 5 || s.length > 6) return s

  const toLetter: Record<string, string> = { '0': 'O', '1': 'I', '5': 'S', '8': 'B' }
  const toDigit: Record<string, string> = { O: '0', I: '1', S: '5', B: '8' }

  // Primeros 3 usualmente letras
  for (let i = 0; i < Math.min(3, s.length); i++) {
    if (!/[A-Z]/.test(s[i]) && toLetter[s[i]]) s = s.slice(0, i) + toLetter[s[i]] + s.slice(i + 1)
  }
  // Pos. 3-4 suelen ser dígitos
  if (s.length >= 5) {
    for (let i = 3; i <= 4 && i < s.length; i++) {
      if (!/\d/.test(s[i]) && toDigit[s[i]]) s = s.slice(0, i) + toDigit[s[i]] + s.slice(i + 1)
    }
  }
  return s
}

// ================= FECHA / HORA ROBUSTAS =================
export function pickDate(s?: string | null): string | null {
  if (!s) return null
  // El OCR confunde O↔0 y l/I/|↔1 dentro de la fecha ("0l/12/2O26").
  s = s.replace(/\b[\dOoIl|]{1,2}\s?[\/\-]\s?[\dOoIl|]{1,2}\s?[\/\-]\s?[\dOoIl|]{2,4}\b/g, (t) =>
    t.replace(/\s/g, '').replace(/[Oo]/g, '0').replace(/[Il|]/g, '1')
  )
  // dd/mm/yyyy o dd-mm-yyyy (también con año 2 dígitos)
  const m1 = s.match(/(\b\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4}\b)/)
  if (m1) {
    const d = m1[1].padStart(2, '0')
    const m = m1[2].padStart(2, '0')
    const y = m1[3].length === 2 ? `20${m1[3]}` : m1[3]
    return `${d}/${m}/${y}`
  }
  // yyyy-mm-dd
  const m2 = s.match(/\b(\d{4})-(\d{2})-(\d{2})\b/)
  if (m2) return `${m2[3]}/${m2[2]}/${m2[1]}`
  return null
}

/**
 * 08:54:59 AM | 08:54:59AM | 08 : 54 : 59 a. m. | 05.03.14 PM | 17:03:14 | 17:03
 * Devuelve "hh:mm[:ss][ AM|PM]". Con `exigeSegundos` (búsqueda en todo el
 * texto) solo acepta hh:mm:ss, para no tomar montos ni teléfonos.
 */
export function pickTime(s?: string | null, exigeSegundos = false): string | null {
  if (!s) return null
  const seg = exigeSegundos ? '' : '?'
  const re = new RegExp(
    String.raw`(?<![\d\/])(\d{1,2})\s?[:.]\s?(\d{2})(?:\s?[:.]\s?(\d{2}))${seg}(?!\d)(?:\s*([AP])\.?\s?M\.?(?![A-Z]))?`,
    'i'
  )
  const m = s.match(re)
  if (!m) return null
  const ap = m[4] ? ` ${m[4].toUpperCase()}M` : ''
  return `${m[1]}:${m[2]}${m[3] ? `:${m[3]}` : ''}${ap}`
}

/**
 * Corrige errores comunes del OCR en fechas
 * Recibe formato DD/MM/YYYY y devuelve formato corregido DD/MM/YYYY
 */
function corregirFechaOCR(fechaStr: string): string {
  if (!fechaStr) return fechaStr

  const parts = fechaStr.replace(/-/g, '/').split('/')
  if (parts.length !== 3) return fechaStr

  let [dia, mes, ano] = parts.map((p) => Number.parseInt(p, 10))

  // 1. Año absurdo (>2030 o <2020)
  if (ano > 2030 || ano < 2020) {
    if (ano >= 2600 && ano <= 2699) {
      ano = 2000 + (ano - 2600)
      console.log('🔧 OCR Backend: Año 26XX → 20XX:', ano)
    } else if (ano >= 2100 && ano <= 2199) {
      ano = 2000 + (ano - 2100)
      console.log('🔧 OCR Backend: Año 21XX → 20XX:', ano)
    } else if (ano >= 3000 && ano <= 3099) {
      ano = 2000 + (ano - 3000)
      console.log('🔧 OCR Backend: Año 30XX → 20XX:', ano)
    }
  }

  // 2. Mes inválido (>12)
  if (mes > 12) {
    if (mes === 18) {
      mes = 10
      console.log('🔧 OCR Backend: Mes 18 → 10')
    } else if (mes >= 13 && mes <= 17) {
      mes = mes - 10
      console.log('🔧 OCR Backend: Mes 1X → 0X:', mes)
    } else if (mes === 19) {
      mes = 9
      console.log('🔧 OCR Backend: Mes 19 → 09')
    } else if (mes >= 20 && mes <= 29) {
      mes = mes - 20
      console.log('🔧 OCR Backend: Mes 2X → 0X:', mes)
    } else if (mes >= 60 && mes <= 69) {
      mes = mes - 60
      console.log('🔧 OCR Backend: Mes 6X → 0X (confusión OCR 0↔6):', mes)
    } else if (mes >= 70 && mes <= 79) {
      mes = mes - 70
      console.log('🔧 OCR Backend: Mes 7X → 0X:', mes)
    } else if (mes >= 80 && mes <= 89) {
      mes = mes - 80
      console.log('🔧 OCR Backend: Mes 8X → 0X:', mes)
    }
  }

  // 3. Día inválido (>31)
  if (dia > 31) {
    if (dia === 38) {
      dia = 28
      console.log('🔧 OCR Backend: Día 38 → 28')
    } else if (dia >= 32 && dia <= 37) {
      dia = dia - 10
      console.log('🔧 OCR Backend: Día 3X → 2X:', dia)
    } else if (dia >= 81 && dia <= 89) {
      dia = dia - 80
      console.log('🔧 OCR Backend: Día 8X → 0X (confusión OCR 0↔8):', dia)
    } else if (dia >= 61 && dia <= 69) {
      dia = dia - 60
      console.log('🔧 OCR Backend: Día 6X → 0X (confusión OCR 0↔6):', dia)
    } else if (dia === 39) {
      dia = 29
      console.log('🔧 OCR Backend: Día 39 → 29')
    }
  }

  // 4. Validación final
  if (dia < 1 || dia > 31) {
    console.warn('⚠️ OCR Backend: Día fuera de rango después de corrección:', dia)
    return fechaStr
  }
  if (mes < 1 || mes > 12) {
    console.warn('⚠️ OCR Backend: Mes fuera de rango después de corrección:', mes)
    return fechaStr
  }
  if (ano < 2020 || ano > 2030) {
    console.warn('⚠️ OCR Backend: Año fuera de rango después de corrección:', ano)
    return fechaStr
  }

  const fechaCorregida = `${String(dia).padStart(2, '0')}/${String(mes).padStart(2, '0')}/${ano}`
  console.log('✅ OCR Backend: Fecha corregida:', fechaStr, '→', fechaCorregida)
  return fechaCorregida
}

/**
 * Aplica corrección de errores OCR antes de convertir a ISO
 */
export function toLocalDatetimeISO(fecha?: string | null, hora?: string | null): string | null {
  if (!fecha) return null

  const fechaCorregida = corregirFechaOCR(fecha)

  let yyyy = ''
  let mm = ''
  let dd = ''
  const f = (fechaCorregida || '').trim()
  if (/^\d{4}-\d{2}-\d{2}$/.test(f)) {
    ;[yyyy, mm, dd] = f.split('-')
  } else {
    const m = f.replace(/-/g, '/').match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/)
    if (!m) return null
    dd = m[1].padStart(2, '0')
    mm = m[2].padStart(2, '0')
    const yRaw = m[3]
    yyyy = yRaw.length === 2 ? `20${yRaw}` : yRaw
  }

  const mmNum = Number(mm)
  const ddNum = Number(dd)
  if (mmNum < 1 || mmNum > 12 || ddNum < 1 || ddNum > 31) {
    console.warn(
      '⚠️ Fecha final fuera de rango tras corrección, descartando:',
      `${yyyy}-${mm}-${dd}`
    )
    return null
  }

  const t = to24h((hora || '').trim() || '00:00')
  if (!t) return null
  return `${yyyy}-${mm}-${dd}T${t}`
}

export function to24h(h: string): string | null {
  if (!h) return '00:00:00'
  const t = h.replace(/\./g, ':').replace(/\s+/g, ' ').trim()
  const ampm = /(AM|PM)$/i.test(t)
  let [hh, mm = '00', ss = '00'] = t.replace(/\s?(AM|PM)$/i, '').split(':')
  if (!/^\d+$/.test(hh || '')) return null
  // El OCR lee 0 como 8: "88:54:59 AM" → 08:54:59. Solo si el valor leído es
  // imposible (hora > 12 con AM/PM o > 23; minutos/segundos > 59).
  // Primero un solo 8 (de izquierda a derecha: "88" → "08"), luego todos.
  const ochoACero = (v: string, max: number) => {
    if (Number(v) <= max) return v
    const candidatos = [...v]
      .map((ch, k) => (ch === '8' ? v.slice(0, k) + '0' + v.slice(k + 1) : null))
      .filter((x): x is string => x !== null)
    candidatos.push(v.replace(/8/g, '0'))
    return candidatos.find((x) => Number(x) <= max) ?? v
  }
  hh = ochoACero(hh, ampm ? 12 : 23)
  mm = ochoACero(mm, 59)
  ss = ochoACero(ss, 59)
  let H = Number(hh)
  if (ampm) {
    const isPM = /PM$/i.test(t)
    if (isPM && H < 12) H += 12
    if (!isPM && H === 12) H = 0
  }
  if (H < 0 || H > 23) return null
  return `${String(H).padStart(2, '0')}:${String(mm || '00').padStart(2, '0')}:${String(ss || '00').padStart(2, '0')}`
}

/* ===== Helpers ===== */
export function norm(text: string) {
  return text
    .replace(/\r/g, '')
    .replace(/[·•]/g, '.')
    .replace(/[""]/g, '"')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
}

export function matchAfterLabel(src: string, label: RegExp) {
  const re = new RegExp(`${label.source}[\\s:]*\\n?\\s*([^\\n]+)`, label.flags)
  const m = src.match(re)
  return m ? m[1].trim() : null
}

export function moneyToInt(s?: string | null) {
  return s ? Number(s.replace(/[^\d]/g, '') || '0') : 0
}
