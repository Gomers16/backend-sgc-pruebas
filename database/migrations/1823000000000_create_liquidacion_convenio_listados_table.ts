import { BaseSchema } from '@adonisjs/lucid/schema'

/**
 * Listados de totales de convenios (Liquidación RTM → sección Convenios → "Listado PDF").
 *
 * El consecutivo es POR CONVENIO (cada fila del PDF = un pago), no por PDF:
 * una serie por (sede, tipo de lista, año) que vuelve a 001 cada 1 de enero
 * (año de la fecha en que se genera el PDF).
 *
 * liquidacion_convenio_listados: un registro por PDF generado, con la foto
 * (snapshot JSON) de las filas, incluido el consecutivo de cada una, para
 * reimprimir el mismo PDF sin gastar números.
 *
 * liquidacion_convenio_numeros: el número asignado a un convenio en un rango
 * exacto de fechas y una lista. Único por (sede, tipo, año, consecutivo) —
 * nunca se repite dentro del año — y por (sede, tipo, convenio, período) —
 * el mismo convenio en el mismo rango conserva su número en otros PDF.
 *
 * liquidacion_convenio_consecutivos: último número usado por (sede, tipo,
 * año). Se bloquea su fila durante la transacción que genera el PDF: dos
 * usuarios a la vez se serializan y, si algo falla, no se gasta ningún número.
 *
 * Sin llaves foráneas nuevas (sede_id, convenio_id, listado_id y usuario_id
 * son solo referencia).
 */
const TIPOS = ['EFECTIVO', 'TRANSFERENCIA', 'OTROS']

export default class extends BaseSchema {
  protected tableName = 'liquidacion_convenio_listados'
  protected tablaNumeros = 'liquidacion_convenio_numeros'
  protected tablaConsecutivos = 'liquidacion_convenio_consecutivos'

  public async up() {
    this.schema.createTable(this.tableName, (table) => {
      table.charset('utf8mb4')
      table.collate('utf8mb4_unicode_ci')
      table.increments('id')
      table.integer('sede_id').unsigned().notNullable()
      table.enu('tipo', TIPOS).notNullable()
      table.timestamp('fecha', { useTz: false }).notNullable()
      table.date('periodo_inicio').notNullable()
      table.date('periodo_fin').notNullable()
      // [{ consecutivo, anio, convenio_id, convenio_nombre, asesores[], direccion,
      //    ruta, sub_ruta, numero_cuenta, metodo_pago, turnos, placas, valor }]
      table.json('convenios').notNullable()
      table.integer('cantidad_convenios').unsigned().notNullable().defaultTo(0)
      table.integer('total_placas').unsigned().notNullable().defaultTo(0)
      table.decimal('total', 14, 2).notNullable().defaultTo(0)
      table.integer('usuario_id').unsigned().nullable()
      table.timestamp('created_at', { useTz: false }).notNullable().defaultTo(this.now())
      table.timestamp('updated_at', { useTz: false }).notNullable().defaultTo(this.now())

      table.index(
        ['sede_id', 'tipo', 'periodo_inicio', 'periodo_fin'],
        'idx_liq_conv_listado_periodo'
      )
    })

    this.schema.createTable(this.tablaNumeros, (table) => {
      table.charset('utf8mb4')
      table.collate('utf8mb4_unicode_ci')
      table.increments('id')
      table.integer('sede_id').unsigned().notNullable()
      table.enu('tipo', TIPOS).notNullable()
      table.smallint('anio').unsigned().notNullable()
      table.integer('consecutivo').unsigned().notNullable()
      table.integer('convenio_id').unsigned().notNullable()
      table.date('periodo_inicio').notNullable()
      table.date('periodo_fin').notNullable()
      // Primer listado que le dio el número (referencia).
      table.integer('listado_id').unsigned().nullable()
      table.timestamp('created_at', { useTz: false }).notNullable().defaultTo(this.now())

      table.unique(['sede_id', 'tipo', 'anio', 'consecutivo'], {
        indexName: 'uq_liq_conv_numero_consecutivo',
      })
      table.unique(['sede_id', 'tipo', 'convenio_id', 'periodo_inicio', 'periodo_fin'], {
        indexName: 'uq_liq_conv_numero_convenio_periodo',
      })
    })

    this.schema.createTable(this.tablaConsecutivos, (table) => {
      table.charset('utf8mb4')
      table.collate('utf8mb4_unicode_ci')
      table.integer('sede_id').unsigned().notNullable()
      table.enu('tipo', TIPOS).notNullable()
      table.smallint('anio').unsigned().notNullable()
      table.integer('ultimo').unsigned().notNullable().defaultTo(0)
      table.timestamp('updated_at', { useTz: false }).notNullable().defaultTo(this.now())

      table.primary(['sede_id', 'tipo', 'anio'])
    })
  }

  public async down() {
    this.schema.dropTableIfExists(this.tablaConsecutivos)
    this.schema.dropTableIfExists(this.tablaNumeros)
    this.schema.dropTableIfExists(this.tableName)
  }
}
