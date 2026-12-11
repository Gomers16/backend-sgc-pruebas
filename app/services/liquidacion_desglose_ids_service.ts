// app/services/liquidacion_desglose_ids_service.ts
//
// Ids de comisión de las 3 secciones del desglose de Liquidación RTM
// (Comerciales / Asesores Convenio / Convenios) sin GROUP_CONCAT.
//
// Antes los ids salían de GROUP_CONCAT(DISTINCT c.id), que MySQL corta en
// group_concat_max_len (1024 bytes por defecto) sin error: ~205 ids de 4
// dígitos por grupo. El Excel de placas, el detalle al expandir y "Pagar por
// sección" trabajaban con la lista cortada. Ahora se traen fila a fila
// (c.id, c.estado y la clave del grupo) con la MISMA base de consulta que el
// agregado (baseSeccionDesglose) y se arman en JS.

import Database from '@adonisjs/lucid/services/db'
import logger from '@adonisjs/core/services/logger'
import { aplicarSede } from '#services/sede_scope'

export type SeccionDesglose = 'comerciales' | 'asesoresConvenio' | 'convenios'
export const SECCIONES_DESGLOSE: SeccionDesglose[] = [
  'comerciales',
  'asesoresConvenio',
  'convenios',
]

/** Estados que entran a comision_ids_pagables y que pagarMasivo puede pagar. */
export const ESTADOS_PAGABLES = ['PENDIENTE', 'APROBADA']

export interface FiltrosDesglose {
  fechaInicio: string
  fechaFin: string
  estado: string | null
  tipoServicio?: string
}

/**
 * Base de cada sección: joins + filtros (fechas por DATE(fecha_calculo),
 * es_config, tipo_servicio, estado, tipo de asesor y sede). La usan el
 * agregado de buildDesgloseComisiones() y la consulta de ids, así los dos
 * cuentan exactamente las mismas comisiones.
 *  - comerciales:      asesor ASESOR_COMERCIAL (con o sin convenio).
 *  - asesoresConvenio: asesor ASESOR_CONVENIO, LEFT JOIN convenio.
 *  - convenios:        asesor ASESOR_COMERCIAL con convenio (JOIN convenio).
 */
export function baseSeccionDesglose(seccion: SeccionDesglose, f: FiltrosDesglose) {
  // sede: aplicarSede(q, 'c.sede_id') al final de esta función
  const q = Database.from('comisiones as c').join('agentes_captacions as a', 'a.id', 'c.asesor_id')
  // sede: misma consulta, filtrada por c.sede_id abajo
  if (seccion === 'asesoresConvenio') q.leftJoin('convenios as conv', 'conv.id', 'c.convenio_id')
  // sede: misma consulta, filtrada por c.sede_id abajo
  if (seccion === 'convenios') q.join('convenios as conv', 'conv.id', 'c.convenio_id')

  q.where('c.es_config', false).whereRaw('DATE(c.fecha_calculo) BETWEEN ? AND ?', [
    f.fechaInicio,
    f.fechaFin,
  ])
  if (f.tipoServicio) q.where('c.tipo_servicio', f.tipoServicio)
  if (f.estado) q.where('c.estado', f.estado)
  q.where('a.tipo', seccion === 'asesoresConvenio' ? 'ASESOR_CONVENIO' : 'ASESOR_COMERCIAL')

  aplicarSede(q, 'c.sede_id')
  return q
}

/** Clave del grupo, igual al GROUP BY del agregado de cada sección. */
export function claveGrupo(
  seccion: SeccionDesglose,
  r: { asesor_id: unknown; convenio_id?: unknown }
): string {
  const asesor = String(Number(r.asesor_id))
  const convenio =
    r.convenio_id === null || r.convenio_id === undefined ? '' : String(Number(r.convenio_id))
  if (seccion === 'comerciales') return asesor
  if (seccion === 'asesoresConvenio') return `${asesor}|${convenio}`
  return `${convenio}|${asesor}`
}

export interface GrupoIds {
  nombre: string
  ids: number[]
  pagables: number[]
}

export interface FilaIdDesglose {
  id: unknown
  estado: unknown
  asesor_id: unknown
  asesor_nombre?: unknown
  convenio_id?: unknown
  convenio_nombre?: unknown
}

/** Agrupa filas (una por comisión) en ids y pagables por grupo, en orden de id y sin repetidos. */
export function armarGruposIds(
  seccion: SeccionDesglose,
  filas: FilaIdDesglose[]
): Map<string, GrupoIds> {
  const grupos = new Map<string, GrupoIds & { vistos: Set<number> }>()
  for (const r of filas) {
    const id = Number(r.id)
    if (!Number.isSafeInteger(id) || id <= 0) continue
    const clave = claveGrupo(seccion, r)
    let g = grupos.get(clave)
    if (!g) {
      const nombre =
        seccion === 'convenios'
          ? String(r.convenio_nombre ?? r.asesor_nombre ?? '—')
          : String(r.asesor_nombre ?? '—')
      g = { nombre, ids: [], pagables: [], vistos: new Set() }
      grupos.set(clave, g)
    }
    if (g.vistos.has(id)) continue
    g.vistos.add(id)
    g.ids.push(id)
    if (ESTADOS_PAGABLES.includes(String(r.estado))) g.pagables.push(id)
  }
  const salida = new Map<string, GrupoIds>()
  for (const [clave, g] of grupos) {
    salida.set(clave, {
      nombre: g.nombre,
      ids: [...g.ids].sort((x, y) => x - y),
      pagables: [...g.pagables].sort((x, y) => x - y),
    })
  }
  return salida
}

/** Ids por grupo de una sección (consulta fila a fila, sin GROUP_CONCAT). */
export async function idsPorGrupo(
  seccion: SeccionDesglose,
  f: FiltrosDesglose
): Promise<Map<string, GrupoIds>> {
  const q = baseSeccionDesglose(seccion, f).select(
    'c.id',
    'c.estado',
    'a.id as asesor_id',
    'a.nombre as asesor_nombre'
  )
  if (seccion !== 'comerciales')
    q.select('conv.id as convenio_id', 'conv.nombre as convenio_nombre')
  const filas = (await q.orderBy('c.id', 'asc')) as FilaIdDesglose[]
  return armarGruposIds(seccion, filas)
}

/**
 * Seguro anti-silencio: si un grupo no trae tantos ids como su COUNT(*),
 * lo deja en el log como error (no corta la respuesta).
 */
export function verificarConteoGrupo(
  seccion: SeccionDesglose,
  clave: string,
  nombre: string,
  cantidad: number,
  ids: number[]
): boolean {
  if (ids.length === cantidad) return true
  logger.error(
    { seccion, clave, nombre, cantidad_vehiculos: cantidad, comision_ids: ids.length },
    `Liquidación RTM: el grupo "${nombre}" (${seccion}) cuenta ${cantidad} comisiones pero trae ${ids.length} ids`
  )
  return false
}

/**
 * Normaliza una lista de ids (arreglo JSON o texto "1,2,3"): solo enteros
 * positivos completos; descarta vacíos, decimales, texto con letras y
 * repetidos. `invalidos` trae lo descartado (salvo repetidos y vacíos).
 */
export function analizarIds(raw: unknown): { ids: number[]; invalidos: unknown[] } {
  if (raw === null || raw === undefined || raw === '') return { ids: [], invalidos: [] }
  const tokens: unknown[] = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(',')
      : [raw]
  const ids: number[] = []
  const vistos = new Set<number>()
  const invalidos: unknown[] = []
  for (const t of tokens) {
    let n: number | null = null
    if (typeof t === 'number') {
      n = Number.isSafeInteger(t) && t > 0 ? t : null
    } else if (typeof t === 'string') {
      const s = t.trim()
      if (s === '') continue
      n = /^\d+$/.test(s) && Number.isSafeInteger(Number(s)) && Number(s) > 0 ? Number(s) : null
    }
    if (n === null) {
      invalidos.push(t)
      continue
    }
    if (vistos.has(n)) continue
    vistos.add(n)
    ids.push(n)
  }
  return { ids, invalidos }
}

/** Igual que analizarIds pero solo los ids válidos. */
export function normalizarIds(raw: unknown): number[] {
  return analizarIds(raw).ids
}

export interface GrupoIncompleto {
  seccion: SeccionDesglose
  nombre: string
  esperados: number
  recibidos: number
  faltantes: number[]
}

/**
 * Para pagos desde el modal de Liquidación: la lista debe ser la unión de
 * grupos COMPLETOS (comision_ids_pagables de una o más filas). Un id queda
 * cubierto si algún grupo que lo contiene llegó entero. Si sobra algún id sin
 * cubrir, la lista es parcial (o ya no corresponde al período).
 */
export function evaluarListaCompleta(
  ids: number[],
  grupos: Array<{ seccion: SeccionDesglose; grupo: GrupoIds }>
): { ok: boolean; incompletos: GrupoIncompleto[]; fueraDeGrupo: number[] } {
  const enviados = new Set(ids)
  const cubiertos = new Set<number>()
  for (const { grupo } of grupos) {
    if (grupo.pagables.length === 0) continue
    if (grupo.pagables.every((id) => enviados.has(id))) {
      for (const id of grupo.pagables) cubiertos.add(id)
    }
  }
  const sinCubrir = ids.filter((id) => !cubiertos.has(id))
  if (sinCubrir.length === 0) return { ok: true, incompletos: [], fueraDeGrupo: [] }

  const sinCubrirSet = new Set(sinCubrir)
  const incompletos: GrupoIncompleto[] = []
  const enAlgunGrupo = new Set<number>()
  for (const { seccion, grupo } of grupos) {
    const tocados = grupo.pagables.filter((id) => sinCubrirSet.has(id))
    if (tocados.length === 0) continue
    for (const id of tocados) enAlgunGrupo.add(id)
    const recibidos = grupo.pagables.filter((id) => enviados.has(id)).length
    incompletos.push({
      seccion,
      nombre: grupo.nombre,
      esperados: grupo.pagables.length,
      recibidos,
      faltantes: grupo.pagables.filter((id) => !enviados.has(id)),
    })
  }
  return {
    ok: false,
    incompletos,
    fueraDeGrupo: sinCubrir.filter((id) => !enAlgunGrupo.has(id)),
  }
}

/** Grupos pagables de Liquidación RTM del rango (las 3 secciones). */
export async function gruposPagablesLiquidacionRtm(fechaInicio: string, fechaFin: string) {
  const filtros: FiltrosDesglose = { fechaInicio, fechaFin, estado: null, tipoServicio: 'RTM' }
  const salida: Array<{ seccion: SeccionDesglose; grupo: GrupoIds }> = []
  for (const seccion of SECCIONES_DESGLOSE) {
    const mapa = await idsPorGrupo(seccion, filtros)
    for (const grupo of mapa.values()) salida.push({ seccion, grupo })
  }
  return salida
}
