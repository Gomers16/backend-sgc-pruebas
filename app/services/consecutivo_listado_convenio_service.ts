// app/services/consecutivo_listado_convenio_service.ts
//
// Consecutivo de los convenios en el "Listado de convenios" (Liquidación RTM).
// Es POR CONVENIO (cada fila del PDF = un pago), no por PDF.
//
// Reglas (2026-12-11):
//  1. UNA serie por (sede, año), compartida por EFECTIVO, TRANSFERENCIA y
//     OTROS: 001, 002… que vuelve a 001 el 1 de enero (año de la fecha de
//     generación en Bogotá). Un período (rango exacto de fechas) se numera
//     entero, con sus tres listas, en este orden: EFECTIVO (asesor y luego
//     convenio), TRANSFERENCIA y OTROS (por convenio). Si efectivo termina en
//     23, transferencia empieza en 24, aunque se genere primero transferencia.
//  2. Sin huecos: si un convenio sale del período (cambió de lista, quedó en
//     $0, se anularon sus comisiones…) su número se libera y los que van
//     después se corren hacia abajo.
//  3. Convenios nuevos en un período ya numerado van al final del período,
//     sin mover a los demás. Un convenio que cambió de lista entra como nuevo.
//  4. Un período nuevo sigue donde terminó el anterior de esa sede y año.
//     Solo el período ABIERTO (el que tiene los números más altos del año, la
//     cola de la serie) se renumera; los anteriores quedan CERRADOS: conservan
//     sus números aunque el convenio cambie de lista o quede en $0, y un
//     convenio nuevo en un período cerrado no recibe número (se avisa).
//  5. Los PDF guardados (foto en liquidacion_convenio_listados) no cambian al
//     reimprimirlos; regenerar el período crea un listado nuevo con los
//     números vigentes.
//  6. Un rango nuevo que se cruza con otro ya numerado en la sede se rechaza
//     (409): las mismas comisiones quedarían con dos números (doble pago).
//     El mismo rango exacto sí se regenera.
//  7. Un período conserva el año en que se numeró: el de diciembre regenerado
//     en enero sigue en la serie de diciembre.
// No tiene relación con el consecutivo de descuentos de facturación.
//
// Concurrencia: todo ocurre en UNA transacción que primero bloquea la fila
// del contador (sede, año). Un segundo usuario espera y ve lo ya asignado.
// Si algo falla antes del commit, el rollback lo deshace todo. Los índices
// únicos de liquidacion_convenio_numeros impiden un número repetido en el año
// o dos números para el mismo convenio y rango, aunque alguien escriba por
// fuera de este servicio. Al compactar se actualiza en orden ascendente
// (cada número baja a un lugar ya libre), así nunca choca con el índice.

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

/** También es el orden de las listas dentro de la serie de un período. */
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
 * Orden estable dentro de una lista: EFECTIVO por asesor y luego convenio;
 * las demás por convenio. Desempate final por convenio_id.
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

/** Fila del universo de un período, con su lista. */
export type FilaPeriodo = ListadoConvenioFila & { tipo: TipoListadoConvenio }

/** Orden en que se numeran convenios nuevos: EFECTIVO, TRANSFERENCIA, OTROS (cada uno estable). */
export function ordenarParaNumerar<T extends FilaPeriodo>(filas: T[]): T[] {
  return TIPOS_LISTADO_CONVENIO.flatMap((t) =>
    ordenarFilasListado(
      t,
      filas.filter((f) => f.tipo === t)
    )
  )
}

/** Año de la serie para una fecha de generación (zona de Bogotá). */
export function anioDeSerie(fecha: DateTime): number {
  return fecha.setZone(ZONA_LISTADO).year
}

export interface Periodo {
  periodoInicio: string // yyyy-MM-dd
  periodoFin: string // yyyy-MM-dd
}

/** Error de negocio del listado, con status HTTP y código para el front. */
export class ListadoConvenioError extends Error {
  constructor(
    message: string,
    public status: number,
    public code: string,
    public extra: Record<string, unknown> = {}
  ) {
    super(message)
    this.name = 'ListadoConvenioError'
  }
}

/**
 * NUEVO: el período no tenía números. ABIERTO: tenía y es la cola de la
 * serie del año (se renumera). CERRADO: hay un período posterior (no se toca).
 */
export type EstadoPeriodo = 'NUEVO' | 'ABIERTO' | 'CERRADO'

export interface NumeracionPeriodo {
  anio: number
  estado: EstadoPeriodo
  /** convenio_id → consecutivo vigente en el período. */
  numeros: Map<number, number>
  /** Números liberados (convenios que salieron del período o cambiaron de lista). */
  liberados: number
  /** Convenios que siguen en el período pero bajaron de número al compactar. */
  corridos: number
  /** Asignaciones nuevas, para guardarlas con el id del listado. */
  nuevas: { convenio_id: number; tipo: TipoListadoConvenio; consecutivo: number }[]
  /** Convenios del universo sin número: nuevos en un período CERRADO. */
  sinNumero: number[]
}

interface FilaNumero {
  id: number
  convenio_id: number
  consecutivo: number
  tipo: TipoListadoConvenio
  anio: number
}

/** Reintento interno: el período se numeró en otro año mientras se esperaba el bloqueo. */
const REINTENTAR = 'LISTADO_REINTENTAR'

/**
 * Números de un período. `bloquear` = lectura con FOR UPDATE: lee lo último
 * confirmado (no la foto de la transacción, que en REPEATABLE READ quedó
 * fijada en la primera lectura) y bloquea esas filas hasta el commit.
 */
async function filasDelPeriodo(
  trx: TransactionClientContract,
  sedeId: number,
  periodo: Periodo,
  bloquear: boolean
): Promise<FilaNumero[]> {
  // sede: asignaciones de la sede de escritura recibida
  const q = trx
    .from('liquidacion_convenio_numeros')
    .where('sede_id', sedeId)
    .where('periodo_inicio', periodo.periodoInicio)
    .where('periodo_fin', periodo.periodoFin)
    .orderBy('consecutivo', 'asc')
    .select('id', 'convenio_id', 'consecutivo', 'tipo', 'anio')
  if (bloquear) q.forUpdate()
  const rows = (await q) as any[]
  return rows.map((r) => ({
    id: Number(r.id),
    convenio_id: Number(r.convenio_id),
    consecutivo: Number(r.consecutivo),
    tipo: r.tipo as TipoListadoConvenio,
    anio: Number(r.anio),
  }))
}

/**
 * Pone al día la numeración de UN período con su universo completo (las tres
 * listas) dentro de la transacción, según las reglas de arriba. Bloquea el
 * contador (sede, año) hasta el commit. No inserta las asignaciones nuevas:
 * las devuelve para guardarlas con el id del listado.
 */
export async function sincronizarPeriodo(
  trx: TransactionClientContract,
  sedeId: number,
  periodo: Periodo,
  universo: FilaPeriodo[],
  anioActual: number
): Promise<NumeracionPeriodo> {
  if (!Number.isInteger(sedeId) || sedeId <= 0) {
    throw new Error(`sincronizarPeriodo: sede inválida (${sedeId})`)
  }

  // 1) Año del período: el de sus números si ya existe; si no, el actual.
  const previas = await filasDelPeriodo(trx, sedeId, periodo, false)
  const anio = previas[0]?.anio ?? anioActual

  // 2) Bloqueo exclusivo de la fila del contador (la crea en 0 si no existe).
  // sede: contador propio de la sede de escritura recibida
  await trx.rawQuery(
    `INSERT INTO liquidacion_convenio_consecutivos (sede_id, anio, ultimo, updated_at)
     VALUES (?, ?, 0, NOW())
     ON DUPLICATE KEY UPDATE ultimo = ultimo`,
    [sedeId, anio]
  )
  // sede: contador propio de la sede de escritura recibida
  await trx.rawQuery(
    `SELECT ultimo FROM liquidacion_convenio_consecutivos
      WHERE sede_id = ? AND anio = ? FOR UPDATE`,
    [sedeId, anio]
  )

  // 3) Con el bloqueo tomado, lo que hay de verdad. Desde aquí todas las
  // lecturas son FOR UPDATE: ven lo que otro usuario confirmó mientras
  // esperábamos el bloqueo.
  const filas = await filasDelPeriodo(trx, sedeId, periodo, true)
  if ((filas[0]?.anio ?? anio) !== anio) {
    // Otro usuario lo numeró en otro año mientras esperábamos: se repite todo.
    throw Object.assign(new Error('El período cambió de año al numerarse'), { code: REINTENTAR })
  }

  if (!filas.length) {
    // Período nuevo: no puede cruzarse con otro ya numerado en la sede.
    // sede: asignaciones de la sede de escritura recibida
    const cruce = await trx
      .from('liquidacion_convenio_numeros')
      .where('sede_id', sedeId)
      .where('periodo_inicio', '<=', periodo.periodoFin)
      .where('periodo_fin', '>=', periodo.periodoInicio)
      .forUpdate()
      .select(
        Database.raw(`DATE_FORMAT(periodo_inicio, '%Y-%m-%d') as periodo_inicio`),
        Database.raw(`DATE_FORMAT(periodo_fin, '%Y-%m-%d') as periodo_fin`)
      )
      .first()
    if (cruce) {
      throw new ListadoConvenioError(
        `El rango ${periodo.periodoInicio} a ${periodo.periodoFin} se cruza con el período ya numerado ${cruce.periodo_inicio} a ${cruce.periodo_fin}: las mismas comisiones quedarían con dos números. Genera ese mismo período o un rango que no se cruce.`,
        409,
        'PERIODO_SE_CRUZA',
        { periodo_existente: { inicio: cruce.periodo_inicio, fin: cruce.periodo_fin } }
      )
    }
  }

  // sede: asignaciones de la sede de escritura recibida
  const [maxRow] = await trx
    .from('liquidacion_convenio_numeros')
    .where({ sede_id: sedeId, anio })
    .forUpdate()
    .max('consecutivo as m')
  const maxAnio = Number(maxRow?.m ?? 0)

  const numeros = new Map<number, number>()
  const resultado: NumeracionPeriodo = {
    anio,
    estado: 'NUEVO',
    numeros,
    liberados: 0,
    corridos: 0,
    nuevas: [],
    sinNumero: [],
  }

  // 4) Período cerrado: no se toca nada.
  if (filas.length && filas[filas.length - 1].consecutivo < maxAnio) {
    resultado.estado = 'CERRADO'
    for (const f of filas) numeros.set(f.convenio_id, f.consecutivo)
    resultado.sinNumero = universo
      .filter((f) => !numeros.has(f.convenio_id))
      .map((f) => f.convenio_id)
    return resultado
  }

  // 5) Período nuevo o abierto (la cola de la serie): compactar y agregar.
  resultado.estado = filas.length ? 'ABIERTO' : 'NUEVO'
  const tipoEnUniverso = new Map(universo.map((f) => [f.convenio_id, f.tipo]))
  const siguen = filas.filter((f) => tipoEnUniverso.get(f.convenio_id) === f.tipo)
  const salen = filas.filter((f) => tipoEnUniverso.get(f.convenio_id) !== f.tipo)
  const inicio = filas.length ? filas[0].consecutivo : maxAnio + 1

  if (salen.length) {
    // sede: filas de la sede de escritura recibida (ids leídos arriba)
    await trx
      .from('liquidacion_convenio_numeros')
      .whereIn(
        'id',
        salen.map((f) => f.id)
      )
      .delete()
    resultado.liberados = salen.length
  }
  // Ascendente: el número destino siempre está libre (es menor o igual).
  for (const [i, f] of siguen.entries()) {
    const nuevo = inicio + i
    if (nuevo !== f.consecutivo) {
      // sede: fila de la sede de escritura recibida (id leído arriba)
      await trx
        .from('liquidacion_convenio_numeros')
        .where('id', f.id)
        .update({ consecutivo: nuevo })
      resultado.corridos++
    }
    numeros.set(f.convenio_id, nuevo)
  }

  let siguiente = inicio + siguen.length
  for (const f of ordenarParaNumerar(universo.filter((u) => !numeros.has(u.convenio_id)))) {
    numeros.set(f.convenio_id, siguiente)
    resultado.nuevas.push({ convenio_id: f.convenio_id, tipo: f.tipo, consecutivo: siguiente })
    siguiente++
  }

  // El período es la cola: el último del año es su último número.
  // sede: contador propio de la sede de escritura recibida
  await trx.rawQuery(
    `UPDATE liquidacion_convenio_consecutivos SET ultimo = ?, updated_at = NOW()
      WHERE sede_id = ? AND anio = ?`,
    [siguiente - 1, sedeId, anio]
  )
  return resultado
}

export interface DatosListadoConvenio extends Periodo {
  tipo: TipoListadoConvenio
  /** Todas las filas del período (las tres listas): deciden la numeración. */
  universo: FilaPeriodo[]
  /** Filas a imprimir: de la lista `tipo` y del universo. */
  convenios: ListadoConvenioFila[]
  usuarioId: number | null
  /** Solo pruebas: fecha de generación (decide el año de un período nuevo). */
  ahora?: DateTime
}

export interface ResultadoListadoConvenio {
  listado: LiquidacionConvenioListado
  estado: EstadoPeriodo
  liberados: number
  corridos: number
  /** Pedidos que no se imprimieron por no tener número (período cerrado). */
  sinNumero: number[]
}

const REINTENTOS = 3

/**
 * Numera el período y registra un listado nuevo en la sede de escritura
 * activa, en una sola transacción. "todas" o sin sede → 400 sin tocar nada.
 * Las filas del PDF van por número.
 */
export async function registrarListadoConvenio(
  datos: DatosListadoConvenio
): Promise<ResultadoListadoConvenio> {
  const sedeId = sedeParaEscritura()
  if (!sedeId) {
    // Bypass sin sede (comando/test sin conSede): no hay a qué sede numerar.
    throw new SedeScopeError('Para generar el listado debes elegir una sede concreta.', 400)
  }
  if (!esTipoListadoConvenio(datos.tipo)) {
    throw new Error(`registrarListadoConvenio: tipo inválido (${datos.tipo})`)
  }
  const enUniverso = new Map(datos.universo.map((f) => [f.convenio_id, f.tipo]))
  for (const f of datos.convenios) {
    if (enUniverso.get(f.convenio_id) !== datos.tipo) {
      throw new Error(
        `registrarListadoConvenio: el convenio ${f.convenio_id} no es de la lista ${datos.tipo} del período`
      )
    }
  }

  // Al segundo: la columna TIMESTAMP no guarda milisegundos y el PDF se
  // regenera desde lo guardado (misma fecha → mismo PDF al reimprimir).
  const fecha = (datos.ahora ?? DateTime.now()).startOf('second')
  const anioActual = anioDeSerie(fecha)

  for (let intento = 1; ; intento++) {
    try {
      return await Database.transaction(async (trx) => {
        const num = await sincronizarPeriodo(trx, sedeId, datos, datos.universo, anioActual)
        const sinNumero = datos.convenios
          .filter((f) => !num.numeros.has(f.convenio_id))
          .map((f) => f.convenio_id)
        const filas: ListadoConvenioFilaNumerada[] = datos.convenios
          .filter((f) => num.numeros.has(f.convenio_id))
          .map((f) => ({ ...f, consecutivo: num.numeros.get(f.convenio_id)!, anio: num.anio }))
          .sort((a, b) => a.consecutivo - b.consecutivo)
        if (!filas.length) {
          // Nada que imprimir: el rollback deja todo como estaba.
          throw new ListadoConvenioError(
            `El período ${datos.periodoInicio} a ${datos.periodoFin} ya está cerrado (hay un período posterior) y ninguno de estos convenios tiene número en él: no se imprimió nada.`,
            422,
            'PERIODO_CERRADO_SIN_NUMERO',
            { convenio_ids: sinNumero }
          )
        }

        const listado = new LiquidacionConvenioListado()
        listado.useTransaction(trx)
        listado.merge({
          tipo: datos.tipo,
          fecha,
          periodoInicio: DateTime.fromISO(datos.periodoInicio),
          periodoFin: DateTime.fromISO(datos.periodoFin),
          convenios: filas,
          cantidadConvenios: filas.length,
          totalPlacas: filas.reduce((acc, f) => acc + (Number(f.placas) || 0), 0),
          total: filas.reduce((acc, f) => acc + (Number(f.valor) || 0), 0),
          usuarioId: datos.usuarioId,
        })
        await listado.save() // before:create pone sede_id = sede de escritura
        if (listado.sedeId !== sedeId) {
          throw new Error(
            'registrarListadoConvenio: la sede del listado no coincide con el contador'
          )
        }

        if (num.nuevas.length) {
          // sede: asignaciones de la sede de escritura (la del listado)
          await trx.table('liquidacion_convenio_numeros').multiInsert(
            num.nuevas.map((n) => ({
              sede_id: sedeId,
              tipo: n.tipo,
              anio: num.anio,
              consecutivo: n.consecutivo,
              convenio_id: n.convenio_id,
              periodo_inicio: datos.periodoInicio,
              periodo_fin: datos.periodoFin,
              listado_id: listado.id,
            }))
          )
        }
        return {
          listado,
          estado: num.estado,
          liberados: num.liberados,
          corridos: num.corridos,
          sinNumero,
        }
      })
    } catch (e: any) {
      // Dos inserciones simultáneas del primer contador del año pueden
      // terminar en deadlock: MySQL revierte una y se reintenta entera.
      const reintentable = e?.code === 'ER_LOCK_DEADLOCK' || e?.code === REINTENTAR
      if (reintentable && intento < REINTENTOS) continue
      throw e
    }
  }
}
