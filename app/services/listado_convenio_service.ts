// app/services/listado_convenio_service.ts
//
// Filas del "Listado de convenios" (Liquidación RTM → sección Convenios):
// UNA fila por convenio en el período, aunque en la tabla de la sección
// salga en varias por tener varios asesores comerciales.
//
// Mismo universo que la sección Convenios de buildDesgloseComisiones()
// (reportes_administrativos_controller): comisiones RTM (no config) del
// período por DATE(fecha_calculo), de asesores ASESOR_COMERCIAL que
// referencian un convenio. Diferencias, a propósito:
//  - Valor a cancelar = SUM(monto_convenio) (no el monto completo de la
//    comisión) y SIN comisiones ANULADA.
//  - Placas = COUNT(DISTINCT placa) de los turnos de esas comisiones
//    (comisiones → captacion_dateos → turnos_rtms). Una comisión sin turno
//    vinculado cuenta en turnos pero no en placas.
//  - Solo convenios con algo que cancelar: valor > 0. Uno con todas sus
//    comisiones del período ANULADAS, o con valor $0, sale en la tabla pero
//    no en el listado; la tabla lo marca con en_listado = false y la causa
//    (marcarEnListado), para que chips, casillas y PDF cuenten lo mismo.
//
// La lista (EFECTIVO / TRANSFERENCIA / OTROS) sale de convenios.metodo_pago,
// con tipoListadoDeMetodo().

import Database from '@adonisjs/lucid/services/db'
import { aplicarSede } from '#services/sede_scope'
import { tipoListadoDeMetodo } from '#services/consecutivo_listado_convenio_service'
import type { ListadoConvenioFila, TipoListadoConvenio } from '#models/liquidacion_convenio_listado'

export interface FilaListadoConTipo extends ListadoConvenioFila {
  tipo: TipoListadoConvenio
}

/** Comisiones del universo del listado (alias c, a, conv). */
function baseComisiones(fechaInicio: string, fechaFin: string) {
  const q = Database.from('comisiones as c')
    .join('agentes_captacions as a', 'a.id', 'c.asesor_id')
    .join('convenios as conv', 'conv.id', 'c.convenio_id')
    .where('c.es_config', false)
    .where('c.tipo_servicio', 'RTM')
    .whereNot('c.estado', 'ANULADA')
    .where('a.tipo', 'ASESOR_COMERCIAL')
    .whereRaw('DATE(c.fecha_calculo) BETWEEN ? AND ?', [fechaInicio, fechaFin])
  aplicarSede(q, 'c.sede_id')
  return q
}

/**
 * Filas del listado del período en la(s) sede(s) activa(s), ordenadas por
 * nombre de convenio. `asesores` va de más a menos turnos (desempate por nombre).
 */
export async function filasListadoConvenios(
  fechaInicio: string,
  fechaFin: string
): Promise<FilaListadoConTipo[]> {
  // sede: baseComisiones() aplica aplicarSede(c.sede_id)
  const totales = (await baseComisiones(fechaInicio, fechaFin)
    .leftJoin('captacion_dateos as cd', 'cd.id', 'c.captacion_dateo_id')
    .leftJoin('turnos_rtms as t', 't.id', 'cd.consumido_turno_id')
    .select(
      'conv.id as convenio_id',
      'conv.nombre as convenio_nombre',
      'conv.doc_numero',
      'conv.direccion',
      'conv.ruta',
      'conv.sub_ruta',
      'conv.metodo_pago',
      'conv.numero_metodo_pago'
    )
    .select(Database.raw('COUNT(DISTINCT c.id) as turnos'))
    .select(Database.raw(`COUNT(DISTINCT UPPER(REPLACE(t.placa, ' ', ''))) as placas`))
    .groupBy(
      'conv.id',
      'conv.nombre',
      'conv.doc_numero',
      'conv.direccion',
      'conv.ruta',
      'conv.sub_ruta',
      'conv.metodo_pago',
      'conv.numero_metodo_pago'
    )) as any[]

  // El valor se suma aparte, sin el join de placas: así un join duplicado
  // nunca lo infla.
  // sede: baseComisiones() aplica aplicarSede(c.sede_id)
  const valores = (await baseComisiones(fechaInicio, fechaFin)
    .select('conv.id as convenio_id')
    .select(Database.raw('COALESCE(SUM(c.monto_convenio), 0) as valor'))
    .groupBy('conv.id')) as any[]
  const valorDe = new Map(valores.map((r) => [Number(r.convenio_id), Number(r.valor) || 0]))

  // sede: baseComisiones() aplica aplicarSede(c.sede_id)
  const porAsesor = (await baseComisiones(fechaInicio, fechaFin)
    .select('conv.id as convenio_id', 'a.nombre as asesor_nombre')
    .count('* as turnos')
    .groupBy('conv.id', 'a.id', 'a.nombre')) as any[]
  const asesoresDe = new Map<number, { nombre: string; turnos: number }[]>()
  for (const r of porAsesor) {
    const id = Number(r.convenio_id)
    if (!asesoresDe.has(id)) asesoresDe.set(id, [])
    asesoresDe.get(id)!.push({ nombre: String(r.asesor_nombre ?? '—'), turnos: Number(r.turnos) })
  }

  return totales
    .filter((r) => (valorDe.get(Number(r.convenio_id)) ?? 0) > 0)
    .map((r) => {
      const id = Number(r.convenio_id)
      const asesores = (asesoresDe.get(id) ?? [])
        .sort((x, y) => y.turnos - x.turnos || x.nombre.localeCompare(y.nombre, 'es'))
        .map((x) => x.nombre)
      return {
        tipo: tipoListadoDeMetodo(r.metodo_pago),
        convenio_id: id,
        convenio_nombre: String(r.convenio_nombre ?? ''),
        cedula: limpio(r.doc_numero),
        asesores,
        direccion: limpio(r.direccion),
        ruta: limpio(r.ruta),
        sub_ruta: limpio(r.sub_ruta),
        numero_cuenta: limpio(r.numero_metodo_pago),
        metodo_pago: limpio(r.metodo_pago),
        turnos: Number(r.turnos) || 0,
        placas: Number(r.placas) || 0,
        valor: valorDe.get(id) ?? 0,
      }
    })
    .sort((x, y) => x.convenio_nombre.localeCompare(y.convenio_nombre, 'es'))
}

function limpio(v: unknown): string | null {
  const s = v === null || v === undefined ? '' : String(v).trim()
  return s ? s : null
}

/** Por qué un convenio de la tabla no entra al listado del período. */
export type CausaFueraListado = 'ANULADAS' | 'VALOR_CERO'

export const TEXTO_CAUSA_FUERA_LISTADO: Record<CausaFueraListado, string> = {
  ANULADAS: 'todas sus comisiones del período están ANULADAS',
  VALOR_CERO: 'valor a cancelar $ 0',
}

/**
 * Para las filas de la sección Convenios del modal: `en_listado` (el convenio
 * es una fila de filasListadoConvenios() en el período) y, si no lo es, la
 * causa. Recibe las filas ya calculadas del listado para no consultar dos veces.
 */
export function marcarEnListado<T extends { convenio_id: number; estados: string }>(
  filasTabla: T[],
  listado: Pick<FilaListadoConTipo, 'convenio_id'>[]
): (T & { en_listado: boolean; causa_fuera_listado: CausaFueraListado | null })[] {
  const enListado = new Set(listado.map((f) => f.convenio_id))
  // Un convenio puede tener varias filas (una por asesor): la causa se mira
  // con los estados de todas.
  const estadosDe = new Map<number, Set<string>>()
  for (const r of filasTabla) {
    const set = estadosDe.get(r.convenio_id) ?? new Set<string>()
    for (const e of String(r.estados ?? '').split(',')) if (e) set.add(e)
    estadosDe.set(r.convenio_id, set)
  }
  return filasTabla.map((r) => {
    if (enListado.has(r.convenio_id)) return { ...r, en_listado: true, causa_fuera_listado: null }
    const estados = estadosDe.get(r.convenio_id) ?? new Set<string>()
    const soloAnuladas = estados.size > 0 && [...estados].every((e) => e === 'ANULADA')
    return {
      ...r,
      en_listado: false,
      causa_fuera_listado: soloAnuladas ? 'ANULADAS' : 'VALOR_CERO',
    }
  })
}

/**
 * Nombre y causa de cada id pedido que no está en la lista `tipo` del
 * período, para el mensaje del 422. `sinNadaPorPagar` = ids de la misma
 * lista con comisiones en el período pero sin valor a cancelar (se omiten).
 */
export async function explicarConveniosFueraDeLista(
  ids: number[],
  tipo: TipoListadoConvenio,
  fechaInicio: string,
  fechaFin: string
): Promise<{ sinNadaPorPagar: Explicacion[]; fuera: Explicacion[] }> {
  if (!ids.length) return { sinNadaPorPagar: [], fuera: [] }
  // sede: aplicarSede(conv.sede_id) abajo
  const qConv = Database.from('convenios as conv')
    .whereIn('conv.id', ids)
    .select('conv.id', 'conv.nombre', 'conv.metodo_pago')
  aplicarSede(qConv, 'conv.sede_id')
  const convenios = new Map(((await qConv) as any[]).map((r) => [Number(r.id), r]))

  // Comisiones del universo (con ANULADA) por convenio: ¿hay algo y está vivo?
  // sede: aplicarSede(c.sede_id) abajo
  const qCom = Database.from('comisiones as c')
    .join('agentes_captacions as a', 'a.id', 'c.asesor_id')
    .whereIn('c.convenio_id', ids)
    .where('c.es_config', false)
    .where('c.tipo_servicio', 'RTM')
    .where('a.tipo', 'ASESOR_COMERCIAL')
    .whereRaw('DATE(c.fecha_calculo) BETWEEN ? AND ?', [fechaInicio, fechaFin])
    .select('c.convenio_id')
    .select(Database.raw(`SUM(c.estado <> 'ANULADA') as vivas`))
    .count('* as total')
    .groupBy('c.convenio_id')
  aplicarSede(qCom, 'c.sede_id')
  const comisiones = new Map(((await qCom) as any[]).map((r) => [Number(r.convenio_id), r]))

  const sinNadaPorPagar: Explicacion[] = []
  const fuera: Explicacion[] = []
  for (const id of ids) {
    const c = convenios.get(id)
    if (!c) {
      fuera.push({ convenio_id: id, nombre: `convenio ${id}`, causa: 'no existe en esta sede' })
      continue
    }
    const nombre = String(c.nombre ?? `convenio ${id}`)
    const suTipo = tipoListadoDeMetodo(c.metodo_pago)
    if (suTipo !== tipo) {
      fuera.push({ convenio_id: id, nombre, causa: `es de la lista ${suTipo}` })
      continue
    }
    const com = comisiones.get(id)
    if (!com || Number(com.total) === 0) {
      fuera.push({
        convenio_id: id,
        nombre,
        causa: 'no tiene comisiones RTM de asesor comercial en el período',
      })
      continue
    }
    const causa: CausaFueraListado = Number(com.vivas) === 0 ? 'ANULADAS' : 'VALOR_CERO'
    sinNadaPorPagar.push({ convenio_id: id, nombre, causa: TEXTO_CAUSA_FUERA_LISTADO[causa] })
  }
  return { sinNadaPorPagar, fuera }
}

export interface Explicacion {
  convenio_id: number
  nombre: string
  causa: string
}

/** "A (causa); B (causa)". */
export function textoExplicaciones(lista: Explicacion[]): string {
  return lista.map((e) => `${e.nombre} (${e.causa})`).join('; ')
}
