// app/models/liquidacion_convenio_listado.ts
//
// Un PDF de "Listado de convenios" generado desde Liquidación RTM. Guarda la
// foto de lo que se imprimió (filas con su consecutivo, montos, placas) para
// reimprimirlo igual y con los mismos números, aunque después el período se
// renumere. El consecutivo es por fila (convenio), no por PDF: serie única
// por (sede, año). Ver consecutivo_listado_convenio_service.
import { compose } from '@adonisjs/core/helpers'
import { SedeScoped } from '#models/mixins/sede_scoped'
import { DateTime } from 'luxon'
import { BaseModel, column } from '@adonisjs/lucid/orm'

export type TipoListadoConvenio = 'EFECTIVO' | 'TRANSFERENCIA' | 'OTROS'

/** Una fila del listado: un convenio con sus totales del período. */
export interface ListadoConvenioFila {
  convenio_id: number
  convenio_nombre: string
  /**
   * Cédula o NIT del titular (convenios.doc_numero). Opcional: las fotos
   * guardadas antes del 2026-12-10 no la tienen (el PDF muestra "—").
   */
  cedula?: string | null
  /** Asesores comerciales del período (un convenio puede tener varios). */
  asesores: string[]
  direccion: string | null
  ruta: string | null
  sub_ruta: string | null
  numero_cuenta: string | null
  metodo_pago: string | null
  turnos: number
  placas: number
  valor: number
}

/** Fila ya numerada, tal como queda en la foto del listado e impresa en el PDF. */
export interface ListadoConvenioFilaNumerada extends ListadoConvenioFila {
  /** Consecutivo del convenio en la serie (sede, año), el vigente al imprimir. */
  consecutivo: number
  /** Año de la serie del consecutivo. */
  anio: number
}

export default class LiquidacionConvenioListado extends compose(BaseModel, SedeScoped) {
  public static table = 'liquidacion_convenio_listados'

  // Multi-sede: sede_id propio (la sede activa al generar el PDF).
  @column({ columnName: 'sede_id' })
  declare sedeId: number

  @column({ isPrimary: true })
  declare id: number

  @column()
  declare tipo: TipoListadoConvenio

  @column.dateTime()
  declare fecha: DateTime

  @column.date({ columnName: 'periodo_inicio' })
  declare periodoInicio: DateTime

  @column.date({ columnName: 'periodo_fin' })
  declare periodoFin: DateTime

  @column({
    prepare: (v: ListadoConvenioFilaNumerada[]) => JSON.stringify(v ?? []),
    consume: (v: unknown): ListadoConvenioFilaNumerada[] =>
      typeof v === 'string' ? JSON.parse(v) : ((v as ListadoConvenioFilaNumerada[]) ?? []),
  })
  declare convenios: ListadoConvenioFilaNumerada[]

  @column({ columnName: 'cantidad_convenios' })
  declare cantidadConvenios: number

  @column({ columnName: 'total_placas' })
  declare totalPlacas: number

  @column({ consume: (v: unknown) => Number(v) || 0 })
  declare total: number

  @column({ columnName: 'usuario_id' })
  declare usuarioId: number | null

  @column.dateTime({ autoCreate: true, columnName: 'created_at' })
  declare createdAt: DateTime

  @column.dateTime({ autoCreate: true, autoUpdate: true, columnName: 'updated_at' })
  declare updatedAt: DateTime

  /** Rango de consecutivos del PDF (para el aviso "N.º 001 a 026"). */
  get rangoConsecutivos(): { desde: number; hasta: number } | null {
    const nums = this.convenios.map((f) => f.consecutivo)
    if (!nums.length) return null
    return { desde: Math.min(...nums), hasta: Math.max(...nums) }
  }
}
