// app/services/consecutivo_listado_convenio_service.ts
//
// Consecutivo de los convenios en el "Listado de convenios" (Liquidación RTM).
// Es POR CONVENIO (cada fila del PDF = un pago), no por PDF:
//  - Una serie por (sede, tipo de lista, año): 001, 002… que vuelve a 001 el
//    1 de enero. El año es el de la fecha en que se genera el PDF (Bogotá).
//  - Un convenio en el MISMO rango exacto de fechas y la misma lista conserva
//    su número en cualquier PDF posterior (no gasta otro). En otro rango
//    (otra semana, otro mes) recibe el siguiente número.
//  - Dentro de un PDF las filas van en un orden estable (efectivo: asesor y
//    luego convenio; las demás: convenio) y los números nuevos se asignan
//    seguidos en ese orden.
// No tiene relación con el consecutivo de descuentos de facturación.
//
// Concurrencia: todo ocurre en UNA transacción que primero bloquea la fila
// del contador (sede, tipo, año). Un segundo usuario espera, ve los números
// ya asignados (reutiliza en vez de duplicar) y continúa la serie sin
// huecos. Si algo falla antes del commit, el rollback devuelve el contador:
// no se gasta ningún número. Los índices únicos de liquidacion_convenio_numeros
// impiden un número repetido en el año o dos números para el mismo
// convenio y rango, aunque alguien escriba por fuera de este servicio.

import Database from '@adonisjs/lucid/services/db'
import type { TransactionClientContract } from '@adonisjs/lucid/types/database'
import { DateTime } from 'luxon'
import LiquidacionConvenioListado, {
  type ListadoConvenioFila,
  type ListadoConvenioFilaNumerada,
  type TipoListadoConvenio,
} from '#models/liquidacion_convenio_listado'
import { sedeParaEscritura, SedeScopeError } from '#services/sede_scope'

export const ZONA_LISTADO = 'America/Bogota'

export const TIPOS_LISTADO_CONVENIO: readonly TipoListadoConvenio[] = [
  'EFECTIVO',
  'TRANSFERENCIA',
  'OTROS',
]

export function esTipoListadoConvenio(v: unknown): v is TipoListadoConvenio {
  return typeof v === 'string' && (TIPOS_LISTADO_CONVENIO as readonly string[]).includes(v)
}

/** Lista a la que va un convenio según convenios.metodo_pago. */
export function tipoListadoDeMetodo(metodo: string | null | undefined): TipoListadoConvenio {
  const m = String(metodo ?? '')
    .trim()
    .toUpperCase()
  if (m === 'EFECTIVO') return 'EFECTIVO'
  if (m === 'TRANSFERENCIA') return 'TRANSFERENCIA'
  return 'OTROS' // NULL, vacío, TARJETA, CHEQUE u otro valor
}

/** 1 → "001", 25 → "025", 1598 → "1598". */
export function formatearConsecutivo(n: number): string {
  return String(Math.trunc(n)).padStart(3, '0')
}

/** Asesor bajo el que va un convenio en la lista de efectivo (el de más turnos). */
export function asesorPrincipal(f: Pick<ListadoConvenioFila, 'asesores'>): string {
  return f.asesores[0] ?? 'Sin asesor'
}

const comparar = (a: string, b: string) => a.localeCompare(b, 'es')

/**
 * Orden estable de las filas de un PDF (el mismo en que se numeran y se
 * imprimen): EFECTIVO por asesor y luego convenio; las demás por convenio.
 * Desempate final por convenio_id.
 */
export function ordenarFilasListado<T extends ListadoConvenioFila>(
  tipo: TipoListadoConvenio,
  filas: T[]
): T[] {
  return [...filas].sort(
    (a, b) =>
      (tipo === 'EFECTIVO' ? comparar(asesorPrincipal(a), asesorPrincipal(b)) : 0) ||
      comparar(a.convenio_nombre, b.convenio_nombre) ||
      a.convenio_id - b.convenio_id
  )
}

/** Año de la serie para una fecha de generación (zona de Bogotá). */
export function anioDeSerie(fecha: DateTime): number {
  return fecha.setZone(ZONA_LISTADO).year
}

interface Periodo {
  periodoInicio: string // yyyy-MM-dd
  periodoFin: string // yyyy-MM-dd
}

/**
 * Numera las filas (ya en su orden final) dentro de la transacción: reutiliza
 * el número de los convenios que ya lo tienen en ese rango exacto y lista, y
 * da los siguientes de la serie (sede, tipo, año) a los demás. Bloquea el
 * contador hasta el commit. No inserta las asignaciones nuevas: devuelve
 * cuáles son para guardarlas con el id del listado.
 */
export async function numerarFilas<T extends ListadoConvenioFila>(
  trx: TransactionClientContract,
  sedeId: number,
  tipo: TipoListadoConvenio,
  anio: number,
  periodo: Periodo,
  filasOrdenadas: T[]
): Promise<{ filas: (T & { consecutivo: number; anio: number })[]; nuevas: number[] }> {
  if (!Number.isInteger(sedeId) || sedeId <= 0) {
    throw new Error(`numerarFilas: sede inválida (${sedeId})`)
  }
  if (!esTipoListadoConvenio(tipo)) throw new Error(`numerarFilas: tipo inválido (${tipo})`)

  // 1) Bloqueo exclusivo de la fila del contador (la crea en 0 si no existe).
  // sede: contador propio de la sede de escritura recibida
  await trx.rawQuery(
    `INSERT INTO liquidacion_convenio_consecutivos (sede_id, tipo, anio, ultimo, updated_at)
     VALUES (?, ?, ?, 0, NOW())
     ON DUPLICATE KEY UPDATE ultimo = ultimo`,
    [sedeId, tipo, anio]
  )
  // sede: contador propio de la sede de escritura recibida
  const [contador] = await trx.rawQuery(
    `SELECT ultimo FROM liquidacion_convenio_consecutivos
      WHERE sede_id = ? AND tipo = ? AND anio = ? FOR UPDATE`,
    [sedeId, tipo, anio]
  )
  let ultimo = Number(contador?.[0]?.ultimo ?? 0)

  // 2) Números que ya tienen estos convenios en este rango y lista.
  const ids = [...new Set(filasOrdenadas.map((f) => f.convenio_id))]
  const existentes = new Map<number, { consecutivo: number; anio: number }>()
  if (ids.length) {
    // sede: asignaciones de la sede de escritura recibida
    const rows = (await trx
      .from('liquidacion_convenio_numeros')
      .where({ sede_id: sedeId, tipo })
      .where('periodo_inicio', periodo.periodoInicio)
      .where('periodo_fin', periodo.periodoFin)
      .whereIn('convenio_id', ids)
      .select('convenio_id', 'consecutivo', 'anio')) as any[]
    for (const r of rows) {
      existentes.set(Number(r.convenio_id), {
        consecutivo: Number(r.consecutivo),
        anio: Number(r.anio),
      })
    }
  }

  // 3) Nuevos números, seguidos, en el orden de las filas.
  const nuevas: number[] = []
  const filas = filasOrdenadas.map((f) => {
    const ya = existentes.get(f.convenio_id)
    if (ya) return { ...f, ...ya }
    ultimo += 1
    existentes.set(f.convenio_id, { consecutivo: ultimo, anio })
    nuevas.push(f.convenio_id)
    return { ...f, consecutivo: ultimo, anio }
  })

  if (nuevas.length) {
    // sede: contador propio de la sede de escritura recibida
    await trx.rawQuery(
      `UPDATE liquidacion_convenio_consecutivos SET ultimo = ?, updated_at = NOW()
        WHERE sede_id = ? AND tipo = ? AND anio = ?`,
      [ultimo, sedeId, tipo, anio]
    )
  }
  return { filas, nuevas }
}

export interface DatosListadoConvenio extends Periodo {
  tipo: TipoListadoConvenio
  convenios: ListadoConvenioFila[]
  usuarioId: number | null
  /** Solo pruebas: fecha de generación (decide el año de la serie). */
  ahora?: DateTime
}

const REINTENTOS_DEADLOCK = 3

/**
 * Registra un listado nuevo en la sede de escritura activa, con el
 * consecutivo de cada fila, en una sola transacción. "todas" o sin sede →
 * error 400 sin tocar contadores.
 */
export async function registrarListadoConvenio(
  datos: DatosListadoConvenio
): Promise<LiquidacionConvenioListado> {
  const sedeId = sedeParaEscritura()
  if (!sedeId) {
    // Bypass sin sede (comando/test sin conSede): no hay a qué sede numerar.
    throw new SedeScopeError('Para generar el listado debes elegir una sede concreta.', 400)
  }
  if (!esTipoListadoConvenio(datos.tipo)) {
    throw new Error(`registrarListadoConvenio: tipo inválido (${datos.tipo})`)
  }

  // Al segundo: la columna TIMESTAMP no guarda milisegundos y el PDF se
  // regenera desde lo guardado (misma fecha → mismo PDF al reimprimir).
  const fecha = (datos.ahora ?? DateTime.now()).startOf('second')
  const anio = anioDeSerie(fecha)
  const ordenadas = ordenarFilasListado(datos.tipo, datos.convenios)
  const totalPlacas = ordenadas.reduce((acc, f) => acc + (Number(f.placas) || 0), 0)
  const total = ordenadas.reduce((acc, f) => acc + (Number(f.valor) || 0), 0)

  for (let intento = 1; ; intento++) {
    try {
      return await Database.transaction(async (trx) => {
        const { filas, nuevas } = await numerarFilas(
          trx,
          sedeId,
          datos.tipo,
          anio,
          datos,
          ordenadas
        )
        const listado = new LiquidacionConvenioListado()
        listado.useTransaction(trx)
        listado.merge({
          tipo: datos.tipo,
          fecha,
          periodoInicio: DateTime.fromISO(datos.periodoInicio),
          periodoFin: DateTime.fromISO(datos.periodoFin),
          convenios: filas as ListadoConvenioFilaNumerada[],
          cantidadConvenios: filas.length,
          totalPlacas,
          total,
          usuarioId: datos.usuarioId,
        })
        await listado.save() // before:create pone sede_id = sede de escritura
        if (listado.sedeId !== sedeId) {
          throw new Error(
            'registrarListadoConvenio: la sede del listado no coincide con el contador'
          )
        }

        if (nuevas.length) {
          const porConvenio = new Map(filas.map((f) => [f.convenio_id, f]))
          // sede: asignaciones de la sede de escritura (la del listado)
          await trx.table('liquidacion_convenio_numeros').multiInsert(
            nuevas.map((convenioId) => ({
              sede_id: sedeId,
              tipo: datos.tipo,
              anio,
              consecutivo: porConvenio.get(convenioId)!.consecutivo,
              convenio_id: convenioId,
              periodo_inicio: datos.periodoInicio,
              periodo_fin: datos.periodoFin,
              listado_id: listado.id,
            }))
          )
        }
        return listado
      })
    } catch (e: any) {
      // Dos inserciones simultáneas del primer contador del año pueden
      // terminar en deadlock: MySQL revierte una y se reintenta entera.
      if (e?.code === 'ER_LOCK_DEADLOCK' && intento < REINTENTOS_DEADLOCK) continue
      throw e
    }
  }
}
