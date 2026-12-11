// app/services/listado_convenio_pdf.ts
//
// PDF del "Listado de convenios" (Liquidación RTM). Hoja carta vertical, una
// lista por PDF (efectivo, transferencia u otros), sin detalle de placas.
//
//  - Encabezado en TODAS las páginas: título, sede, período liquidado y fecha
//    de generación; línea gruesa debajo.
//  - Cada fila (convenio) lleva su consecutivo en la columna "N.º".
//  - EFECTIVO: un bloque por asesor comercial (N.º, Convenio, Dirección, Ruta,
//    Placas, Valor a cancelar) con subtotal; total y firmas Entregó/Recibió.
//  - TRANSFERENCIA: una tabla (N.º, Convenio, Cédula, Número de cuenta, Ruta,
//    Placas, Valor a cancelar) y total. Sin firmas. Solo esta lista dibuja la
//    cédula (aunque la foto la guarda para todas las filas).
//  - OTROS: como transferencia, más la columna Método.
//  - Tablas en cuadrícula: bordes finos gris medio en todas las celdas;
//    títulos de columna con fondo gris claro y subtotales con fondo gris muy
//    claro, ambos en negrita.
//  - Si una tabla no cabe, sigue en otra página repitiendo encabezado y
//    títulos de columnas (con sus bordes). Pie: "Página X de Y".
//
// Determinista: se genera solo desde lo guardado en
// liquidacion_convenio_listados (filas en su orden y con su número, y la
// fecha, que también es la CreationDate del PDF), así que reimprimir da el
// mismo archivo. Las filas NO se reordenan aquí: el orden es el de la foto
// (por número). En EFECTIVO se agrupan por asesor en el orden en que aparece
// cada uno.

import PDFDocument from 'pdfkit'
import type { DateTime } from 'luxon'
import type {
  ListadoConvenioFila,
  ListadoConvenioFilaNumerada,
  TipoListadoConvenio,
} from '#models/liquidacion_convenio_listado'
import {
  asesorPrincipal,
  formatearConsecutivo,
} from '#services/consecutivo_listado_convenio_service'

type Doc = PDFKit.PDFDocument

export interface DatosPdfListadoConvenio {
  tipo: TipoListadoConvenio
  fecha: DateTime
  periodoInicio: DateTime
  periodoFin: DateTime
  sedeNombre: string
  /** En el orden en que se imprimen (el de la foto del listado). */
  convenios: ListadoConvenioFilaNumerada[]
}

const MARGEN = 40
const ANCHO = 612 - MARGEN * 2 // carta: 612 x 792 pt
const ALTO_PIE = 24
const COLOR_MARCA = '#1a3c5e'
const COLOR_TEXTO = '#222222'
const COLOR_SUAVE = '#555555'
// Cuadrícula: bordes finos gris medio en todas las celdas.
const COLOR_BORDE = '#9a9a9a'
const GROSOR_BORDE = 0.5
const FONDO_ENCABEZADO = '#e3e3e3' // títulos de columna: gris claro
const FONDO_SUBTOTAL = '#f4f4f4' // subtotales: gris muy claro
const TAM_FILA = 8.5
const PAD = 4

const TITULO_TIPO: Record<TipoListadoConvenio, string> = {
  EFECTIVO: 'efectivo',
  TRANSFERENCIA: 'transferencia',
  OTROS: 'otros / sin método',
}
const TOTAL_TIPO: Record<TipoListadoConvenio, string> = {
  EFECTIVO: 'Total efectivo',
  TRANSFERENCIA: 'Total transferencias',
  OTROS: 'Total otros / sin método',
}

/** 80000 → "$ 80.000" (pesos, sin decimales, punto de miles). */
export function formatearPesos(n: number): string {
  const v = Math.round(Number(n) || 0)
  const miles = String(Math.abs(v)).replace(/\B(?=(\d{3})+(?!\d))/g, '.')
  return `${v < 0 ? '-' : ''}$ ${miles}`
}

function textoPlacas(n: number): string {
  return `${n} ${n === 1 ? 'placa' : 'placas'}`
}

/**
 * Ruta con sub_ruta si existe. Si la sub_ruta ya empieza con la ruta
 * ("1" y "1 . 2"), se muestra solo la sub_ruta para no repetirla.
 */
export function textoRuta(f: Pick<ListadoConvenioFila, 'ruta' | 'sub_ruta'>): string {
  const ruta = f.ruta?.trim() || null
  const sub = f.sub_ruta?.trim() || null
  if (ruta && sub) {
    const sinEspacios = (v: string) => v.replace(/\s+/g, '').toUpperCase()
    const repiteRuta = sinEspacios(sub).startsWith(`${sinEspacios(ruta)}.`)
    return repiteRuta ? sub : `${ruta} · ${sub}`
  }
  return ruta ?? sub ?? '—'
}

export interface Columna {
  titulo: string
  ancho: number
  derecha?: boolean
  valor: (f: ListadoConvenioFilaNumerada) => string
}

const COL_NUMERO: Columna = {
  titulo: 'N.º',
  ancho: 34,
  valor: (f) => formatearConsecutivo(f.consecutivo),
}
const COL_CONVENIO = (ancho: number): Columna => ({
  titulo: 'Convenio',
  ancho,
  valor: (f) => f.convenio_nombre,
})
// Anchos medidos a 8,5 pt (útil = ancho − 8 de relleno): Ruta para
// "5 · IBAGUE" (43,7 pt) en una línea y para que la palabra más larga de las
// rutas, "CAJAMARCA" (52,2 pt), no se parta a la mitad; Placas para el título en negrita (26,9 pt); Valor
// para "$ 1.390.000" en negrita (44,9 pt, cabe hasta "$ 12.345.678"; el
// título se parte en "Valor a / cancelar").
const COL_RUTA: Columna = { titulo: 'Ruta', ancho: 61, valor: textoRuta }
const COL_PLACAS: Columna = {
  titulo: 'Placas',
  ancho: 36,
  derecha: true,
  valor: (f) => String(f.placas),
}
const COL_VALOR: Columna = {
  titulo: 'Valor a cancelar',
  ancho: 58,
  derecha: true,
  valor: (f) => formatearPesos(f.valor),
}
const COL_CUENTA = (ancho: number): Columna => ({
  titulo: 'Número de cuenta',
  ancho,
  valor: (f) => f.numero_cuenta ?? '—',
})

/**
 * Cédula/NIT del titular para el PDF: "—" si falta (fotos anteriores al
 * 2026-12-10 o convenio sin documento) y "Pendiente" si es una de las
 * cédulas inventadas por convenios_excel_seeder.ts (9999 + 6 dígitos), igual
 * que formatearCedulaConvenio() en los Excel de liquidación.
 */
export function textoCedula(f: Pick<ListadoConvenioFila, 'cedula'>): string {
  const doc = String(f.cedula ?? '').trim()
  if (!doc) return '—'
  if (/^9999\d{6}$/.test(doc)) return 'Pendiente'
  return doc
}

/**
 * TRANSFERENCIA lleva "Cédula" entre Convenio y Número de cuenta, con el
 * ancho justo para 10 dígitos (47,3 pt). Número de cuenta con espacio para
 * "BANCOLOMBIA 41150566094" (116,7 pt) en una línea.
 */
const COLUMNAS_TRANSFERENCIA: Columna[] = [
  COL_NUMERO,
  COL_CONVENIO(160),
  { titulo: 'Cédula', ancho: 57, valor: textoCedula },
  COL_CUENTA(126),
  COL_RUTA,
  COL_PLACAS,
  COL_VALOR,
]

/** Columnas por lista; los anchos suman ANCHO (532). */
export function columnasDe(tipo: TipoListadoConvenio): Columna[] {
  if (tipo === 'EFECTIVO') {
    return [
      COL_NUMERO,
      COL_CONVENIO(176),
      { titulo: 'Dirección', ancho: 167, valor: (f) => f.direccion ?? '—' },
      COL_RUTA,
      COL_PLACAS,
      COL_VALOR,
    ]
  }
  if (tipo === 'TRANSFERENCIA') return COLUMNAS_TRANSFERENCIA
  return [
    COL_NUMERO,
    COL_CONVENIO(155),
    { titulo: 'Método', ancho: 62, valor: (f) => f.metodo_pago ?? 'Sin método' },
    COL_CUENTA(126),
    COL_RUTA,
    COL_PLACAS,
    COL_VALOR,
  ]
}

class Dibujante {
  constructor(
    private doc: Doc,
    private datos: DatosPdfListadoConvenio
  ) {}

  private get limiteInferior() {
    return this.doc.page.height - MARGEN - ALTO_PIE
  }

  encabezado() {
    const { doc, datos } = this
    const top = MARGEN
    doc
      .font('Helvetica-Bold')
      .fontSize(14)
      .fillColor(COLOR_MARCA)
      .text(`Liquidación de convenios RTM — ${TITULO_TIPO[datos.tipo]}`, MARGEN, top, {
        width: ANCHO,
      })
    const periodo = `${datos.periodoInicio.toFormat('dd/MM/yyyy')} a ${datos.periodoFin.toFormat('dd/MM/yyyy')}`
    doc.font('Helvetica').fontSize(9).fillColor(COLOR_SUAVE)
    doc.text(`Sede: ${datos.sedeNombre}`, MARGEN, top + 22, { width: ANCHO })
    doc.text(`Período liquidado: ${periodo}`, MARGEN, top + 34, { width: ANCHO })
    doc.text(`Generado: ${datos.fecha.toFormat('dd/MM/yyyy hh:mm a')}`, MARGEN, top + 46, {
      width: ANCHO,
    })
    const yLinea = top + 62
    doc
      .moveTo(MARGEN, yLinea)
      .lineTo(MARGEN + ANCHO, yLinea)
      .lineWidth(2)
      .strokeColor(COLOR_MARCA)
      .stroke()
    doc.lineWidth(1)
    doc.x = MARGEN
    doc.y = yLinea + 12
  }

  /** Nueva página si no caben `alto` puntos; devuelve true si saltó. */
  asegurar(alto: number): boolean {
    if (this.doc.y + alto <= this.limiteInferior) return false
    this.doc.addPage() // pageAdded dibuja el encabezado
    return true
  }

  private alturaFila(cols: Columna[], valores: string[], negrita: boolean) {
    this.doc.font(negrita ? 'Helvetica-Bold' : 'Helvetica').fontSize(TAM_FILA)
    let alto = 0
    cols.forEach((c, i) => {
      alto = Math.max(
        alto,
        this.doc.heightOfString(valores[i] || ' ', { width: c.ancho - PAD * 2 })
      )
    })
    return alto + PAD * 2
  }

  private fila(
    cols: Columna[],
    valores: string[],
    opts: { negrita?: boolean; fondo?: string; color?: string } = {}
  ) {
    const { doc } = this
    const alto = this.alturaFila(cols, valores, !!opts.negrita)
    const y = doc.y
    if (opts.fondo) doc.rect(MARGEN, y, ANCHO, alto).fill(opts.fondo)
    doc
      .font(opts.negrita ? 'Helvetica-Bold' : 'Helvetica')
      .fontSize(TAM_FILA)
      .fillColor(opts.color ?? COLOR_TEXTO)
    let x = MARGEN
    cols.forEach((c, i) => {
      doc.text(valores[i] ?? '', x + PAD, y + PAD, {
        width: c.ancho - PAD * 2,
        align: c.derecha ? 'right' : 'left',
      })
      x += c.ancho
    })
    // Borde de cada celda (líneas horizontales y verticales).
    doc.lineWidth(GROSOR_BORDE).strokeColor(COLOR_BORDE)
    let xBorde = MARGEN
    for (const c of cols) {
      doc.rect(xBorde, y, c.ancho, alto).stroke()
      xBorde += c.ancho
    }
    doc.lineWidth(1)
    doc.x = MARGEN
    doc.y = y + alto
  }

  private titulosColumnas(cols: Columna[]) {
    this.fila(
      cols,
      cols.map((c) => c.titulo),
      { negrita: true, fondo: FONDO_ENCABEZADO, color: COLOR_MARCA }
    )
  }

  private subtitulo(texto: string) {
    const { doc } = this
    doc.font('Helvetica-Bold').fontSize(10.5).fillColor(COLOR_MARCA)
    doc.text(texto, MARGEN, doc.y, { width: ANCHO })
    doc.y += 4
  }

  /**
   * Tabla con salto de página: en cada página nueva repite el subtítulo
   * (con "continuación") y los títulos de columnas.
   */
  tabla(
    cols: Columna[],
    filas: { valores: string[] }[],
    subtitulo: string | null,
    pie?: { valores: string[] }
  ) {
    const altoTitulos = this.alturaFila(
      cols,
      cols.map((c) => c.titulo),
      true
    )
    const altoSub = subtitulo ? 18 : 0
    const primera = filas[0] ? this.alturaFila(cols, filas[0].valores, false) : 0
    this.asegurar(altoSub + altoTitulos + primera)
    if (subtitulo) this.subtitulo(subtitulo)
    this.titulosColumnas(cols)

    const todas = pie ? [...filas, { ...pie, esPie: true }] : filas
    for (const f of todas) {
      const esPie = 'esPie' in f
      const alto = this.alturaFila(cols, f.valores, esPie)
      if (this.asegurar(alto)) {
        if (subtitulo) this.subtitulo(`${subtitulo} (continuación)`)
        this.titulosColumnas(cols)
      }
      this.fila(cols, f.valores, esPie ? { negrita: true, fondo: FONDO_SUBTOTAL } : {})
    }
  }

  total(texto: string, valor: string) {
    const { doc } = this
    this.asegurar(30)
    doc.y += 8
    const y = doc.y
    doc
      .moveTo(MARGEN, y)
      .lineTo(MARGEN + ANCHO, y)
      .lineWidth(1.5)
      .strokeColor(COLOR_MARCA)
      .stroke()
    doc.lineWidth(1)
    doc.font('Helvetica-Bold').fontSize(11).fillColor(COLOR_MARCA)
    doc.text(texto, MARGEN, y + 6, { width: ANCHO - 160 })
    doc.text(valor, MARGEN + ANCHO - 160, y + 6, { width: 160, align: 'right' })
    doc.x = MARGEN
    doc.y = y + 24
  }

  firmas() {
    const { doc } = this
    this.asegurar(80)
    const y = doc.y + 48
    const anchoFirma = 220
    const xs = [MARGEN, MARGEN + ANCHO - anchoFirma]
    const etiquetas = ['Entregó', 'Recibió']
    xs.forEach((x, i) => {
      doc
        .moveTo(x, y)
        .lineTo(x + anchoFirma, y)
        .lineWidth(0.8)
        .strokeColor(COLOR_TEXTO)
        .stroke()
      doc.font('Helvetica-Bold').fontSize(9.5).fillColor(COLOR_TEXTO)
      doc.text(etiquetas[i], x, y + 4, { width: anchoFirma })
      doc.font('Helvetica').fontSize(8).fillColor(COLOR_SUAVE)
      doc.text('Nombre y C.C.', x, y + 17, { width: anchoFirma })
    })
    doc.lineWidth(1)
    doc.x = MARGEN
    doc.y = y + 32
  }

  pies() {
    const { doc } = this
    const rango = doc.bufferedPageRange()
    for (let i = rango.start; i < rango.start + rango.count; i++) {
      doc.switchToPage(i)
      // Escribir en el margen inferior sin que pdfkit agregue otra página.
      const margenOriginal = doc.page.margins.bottom
      doc.page.margins.bottom = 0
      doc.font('Helvetica').fontSize(8).fillColor(COLOR_SUAVE)
      doc.text(
        `Página ${i - rango.start + 1} de ${rango.count}`,
        MARGEN,
        doc.page.height - MARGEN - 10,
        { width: ANCHO, align: 'right' }
      )
      doc.page.margins.bottom = margenOriginal
    }
  }
}

/**
 * Agrupa filas de efectivo por asesor principal (el de más turnos) SIN
 * reordenar: las filas vienen por número desde la foto; un convenio agregado
 * al final del período queda con su asesor (en el bloque donde apareció
 * primero ese asesor).
 */
function gruposPorAsesor(filas: ListadoConvenioFilaNumerada[]) {
  const grupos = new Map<string, ListadoConvenioFilaNumerada[]>()
  for (const f of filas) {
    const asesor = asesorPrincipal(f)
    if (!grupos.has(asesor)) grupos.set(asesor, [])
    grupos.get(asesor)!.push(f)
  }
  return [...grupos.entries()]
}

/** Nombre del convenio + otros asesores del período, si los hubo. */
function nombreConvenioEfectivo(f: ListadoConvenioFila): string {
  const otros = f.asesores.slice(1)
  return otros.length ? `${f.convenio_nombre}\n(también: ${otros.join(', ')})` : f.convenio_nombre
}

export function generarPdfListadoConvenio(datos: DatosPdfListadoConvenio): Promise<Buffer> {
  const doc = new PDFDocument({
    size: 'LETTER',
    layout: 'portrait',
    margins: { top: MARGEN, bottom: MARGEN, left: MARGEN, right: MARGEN },
    bufferPages: true,
    info: {
      Title: `Liquidación de convenios RTM — ${TITULO_TIPO[datos.tipo]}`,
      Author: 'SGC',
      Creator: 'SGC',
      Producer: 'SGC',
      CreationDate: datos.fecha.toJSDate(),
      ModDate: datos.fecha.toJSDate(),
    },
  })
  const chunks: Buffer[] = []
  const fin = new Promise<Buffer>((resolve, reject) => {
    doc.on('data', (c: Buffer) => chunks.push(c))
    doc.on('end', () => resolve(Buffer.concat(chunks)))
    doc.on('error', reject)
  })

  const d = new Dibujante(doc, datos)
  doc.on('pageAdded', () => d.encabezado())
  d.encabezado()

  const cols = columnasDe(datos.tipo)
  const filas = datos.convenios
  const placas = filas.reduce((acc, f) => acc + f.placas, 0)
  const valor = filas.reduce((acc, f) => acc + f.valor, 0)

  if (datos.tipo === 'EFECTIVO') {
    for (const [asesor, filasAsesor] of gruposPorAsesor(filas)) {
      const sub = filasAsesor.reduce(
        (acc, f) => ({ placas: acc.placas + f.placas, valor: acc.valor + f.valor }),
        { placas: 0, valor: 0 }
      )
      d.tabla(
        cols,
        filasAsesor.map((f) => ({
          valores: cols.map((c) =>
            c.titulo === 'Convenio' ? nombreConvenioEfectivo(f) : c.valor(f)
          ),
        })),
        `Asesor: ${asesor}`,
        {
          valores: [
            '',
            `Subtotal ${asesor}`,
            '',
            '',
            String(sub.placas),
            formatearPesos(sub.valor),
          ],
        }
      )
      doc.y += 10
    }
  } else {
    d.tabla(
      cols,
      filas.map((f) => ({ valores: cols.map((c) => c.valor(f)) })),
      null
    )
  }

  d.total(`${TOTAL_TIPO[datos.tipo]} · ${textoPlacas(placas)}`, formatearPesos(valor))
  if (datos.tipo === 'EFECTIVO') d.firmas()

  d.pies()
  doc.end()
  return fin
}
