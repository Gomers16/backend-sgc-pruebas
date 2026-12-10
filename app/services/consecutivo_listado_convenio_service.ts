// app/services/consecutivo_listado_convenio_service.ts
//
// Consecutivo de los PDF "Listado de convenios" (Liquidación RTM). Uno por PDF
// generado, independiente por (sede, tipo de lista), empezando en 1 y
// mostrado con mínimo 3 dígitos (001, 002…). No tiene relación con el
// consecutivo de descuentos de facturación.
//
// Asignación segura con varios usuarios a la vez: el contador vive en
// liquidacion_convenio_consecutivos y se incrementa con
//   INSERT … ON DUPLICATE KEY UPDATE ultimo = LAST_INSERT_ID(ultimo + 1)
// en la MISMA transacción que inserta el listado. Esa sentencia toma bloqueo
// exclusivo sobre la fila (sede, tipo) hasta el commit, así que un segundo
// usuario espera y recibe el número siguiente; si algo falla, el rollback
// devuelve el contador y el número no se gasta. Además, el índice único
// (sede_id, tipo, consecutivo) del listado impide duplicados aunque alguien
// escriba por fuera de este servicio.

import Database from '@adonisjs/lucid/services/db'
import type { TransactionClientContract } from '@adonisjs/lucid/types/database'
import { DateTime } from 'luxon'
import LiquidacionConvenioListado, {
  type ListadoConvenioFila,
  type TipoListadoConvenio,
} from '#models/liquidacion_convenio_listado'
import { sedeParaEscritura, SedeScopeError } from '#services/sede_scope'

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

/**
 * Siguiente consecutivo de (sede, tipo). Debe llamarse dentro de una
 * transacción: el bloqueo de la fila del contador dura hasta su commit.
 */
export async function siguienteConsecutivo(
  trx: TransactionClientContract,
  sedeId: number,
  tipo: TipoListadoConvenio
): Promise<number> {
  if (!Number.isInteger(sedeId) || sedeId <= 0) {
    throw new Error(`siguienteConsecutivo: sede inválida (${sedeId})`)
  }
  if (!esTipoListadoConvenio(tipo)) {
    throw new Error(`siguienteConsecutivo: tipo inválido (${tipo})`)
  }
  // sede: contador propio de la sede recibida (sede de escritura del request)
  await trx.rawQuery(
    `INSERT INTO liquidacion_convenio_consecutivos (sede_id, tipo, ultimo, updated_at)
     VALUES (?, ?, LAST_INSERT_ID(1), NOW())
     ON DUPLICATE KEY UPDATE ultimo = LAST_INSERT_ID(ultimo + 1), updated_at = NOW()`,
    [sedeId, tipo]
  )
  // LAST_INSERT_ID() es por conexión: la transacción usa una sola.
  const [rows] = await trx.rawQuery('SELECT LAST_INSERT_ID() AS n')
  const n = Number(rows?.[0]?.n)
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error('siguienteConsecutivo: el contador no devolvió un número válido')
  }
  return n
}

export interface DatosListadoConvenio {
  tipo: TipoListadoConvenio
  periodoInicio: string // yyyy-MM-dd
  periodoFin: string // yyyy-MM-dd
  convenios: ListadoConvenioFila[]
  usuarioId: number | null
}

/**
 * Registra un listado nuevo en la sede de escritura activa, con su
 * consecutivo, en una sola transacción. "todas" o sin sede → error 400.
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

  const totalPlacas = datos.convenios.reduce((acc, f) => acc + (Number(f.placas) || 0), 0)
  const total = datos.convenios.reduce((acc, f) => acc + (Number(f.valor) || 0), 0)

  return Database.transaction(async (trx) => {
    const consecutivo = await siguienteConsecutivo(trx, sedeId, datos.tipo)
    const listado = new LiquidacionConvenioListado()
    listado.useTransaction(trx)
    listado.merge({
      tipo: datos.tipo,
      consecutivo,
      // Al segundo: la columna TIMESTAMP no guarda milisegundos y el PDF se
      // regenera desde lo guardado (misma fecha → mismo PDF al reimprimir).
      fecha: DateTime.now().startOf('second'),
      periodoInicio: DateTime.fromISO(datos.periodoInicio),
      periodoFin: DateTime.fromISO(datos.periodoFin),
      convenios: datos.convenios,
      cantidadConvenios: datos.convenios.length,
      totalPlacas,
      total,
      usuarioId: datos.usuarioId,
    })
    await listado.save() // before:create pone sede_id = sede de escritura
    if (listado.sedeId !== sedeId) {
      // No debería pasar: el contador y el listado tienen que ser de la misma sede.
      throw new Error('registrarListadoConvenio: la sede del listado no coincide con el contador')
    }
    return listado
  })
}
