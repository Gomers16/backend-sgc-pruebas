// app/models/liquidacion_convenio_listado.ts
//
// Un PDF de "Listado de convenios" generado desde Liquidación RTM. Guarda la
// foto de lo que se imprimió (convenios, montos, placas) para reimprimirlo
// igual y con el mismo consecutivo. Ver consecutivo_listado_convenio_service.
import { compose } from '@adonisjs/core/helpers'
import { SedeScoped } from '#models/mixins/sede_scoped'
import { DateTime } from 'luxon'
import { BaseModel, column } from '@adonisjs/lucid/orm'

export type TipoListadoConvenio = 'EFECTIVO' | 'TRANSFERENCIA' | 'OTROS'

/** Una fila del listado: un convenio con sus totales del período. */
export interface ListadoConvenioFila {
  convenio_id: number
  convenio_nombre: string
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

export default class LiquidacionConvenioListado extends compose(BaseModel, SedeScoped) {
  public static table = 'liquidacion_convenio_listados'

  // Multi-sede: sede_id propio (la sede activa al generar el PDF).
  @column({ columnName: 'sede_id' })
  declare sedeId: number

  @column({ isPrimary: true })
  declare id: number

  @column()
  declare tipo: TipoListadoConvenio

  @column()
  declare consecutivo: number

  @column.dateTime()
  declare fecha: DateTime

  @column.date({ columnName: 'periodo_inicio' })
  declare periodoInicio: DateTime

  @column.date({ columnName: 'periodo_fin' })
  declare periodoFin: DateTime

  @column({
    prepare: (v: ListadoConvenioFila[]) => JSON.stringify(v ?? []),
    consume: (v: unknown): ListadoConvenioFila[] =>
      typeof v === 'string' ? JSON.parse(v) : ((v as ListadoConvenioFila[]) ?? []),
  })
  declare convenios: ListadoConvenioFila[]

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
}
