import { BaseSchema } from '@adonisjs/lucid/schema'

/**
 * Listados de totales de convenios (Liquidación RTM → sección Convenios → "Listado PDF").
 *
 * liquidacion_convenio_listados: un registro por PDF generado, con la foto
 * (snapshot JSON) de los convenios incluidos, para reimprimir el mismo PDF
 * con el mismo consecutivo sin gastar uno nuevo.
 *
 * liquidacion_convenio_consecutivos: último consecutivo usado por
 * (sede_id, tipo). Se incrementa con INSERT … ON DUPLICATE KEY UPDATE dentro
 * de la misma transacción que crea el listado: el bloqueo de esa fila
 * serializa a dos usuarios a la vez y, si la transacción falla, el número no
 * se gasta. Independiente del consecutivo de descuentos de facturación.
 *
 * Sin llaves foráneas nuevas (sede_id y usuario_id son solo referencia).
 */
const TIPOS = ['EFECTIVO', 'TRANSFERENCIA', 'OTROS']

export default class extends BaseSchema {
  protected tableName = 'liquidacion_convenio_listados'
  protected tablaConsecutivos = 'liquidacion_convenio_consecutivos'

  public async up() {
    this.schema.createTable(this.tableName, (table) => {
      table.charset('utf8mb4')
      table.collate('utf8mb4_unicode_ci')
      table.increments('id')
      table.integer('sede_id').unsigned().notNullable()
      table.enu('tipo', TIPOS).notNullable()
      table.integer('consecutivo').unsigned().notNullable()
      table.timestamp('fecha', { useTz: false }).notNullable()
      table.date('periodo_inicio').notNullable()
      table.date('periodo_fin').notNullable()
      // [{ convenio_id, convenio_nombre, asesores[], direccion, ruta, sub_ruta,
      //    numero_cuenta, metodo_pago, turnos, placas, valor }]
      table.json('convenios').notNullable()
      table.integer('cantidad_convenios').unsigned().notNullable().defaultTo(0)
      table.integer('total_placas').unsigned().notNullable().defaultTo(0)
      table.decimal('total', 14, 2).notNullable().defaultTo(0)
      table.integer('usuario_id').unsigned().nullable()
      table.timestamp('created_at', { useTz: false }).notNullable().defaultTo(this.now())
      table.timestamp('updated_at', { useTz: false }).notNullable().defaultTo(this.now())

      table.unique(['sede_id', 'tipo', 'consecutivo'], {
        indexName: 'uq_liq_conv_listado_consecutivo',
      })
      table.index(['sede_id', 'periodo_inicio', 'periodo_fin'], 'idx_liq_conv_listado_periodo')
    })

    this.schema.createTable(this.tablaConsecutivos, (table) => {
      table.charset('utf8mb4')
      table.collate('utf8mb4_unicode_ci')
      table.integer('sede_id').unsigned().notNullable()
      table.enu('tipo', TIPOS).notNullable()
      table.integer('ultimo').unsigned().notNullable().defaultTo(0)
      table.timestamp('updated_at', { useTz: false }).notNullable().defaultTo(this.now())

      table.primary(['sede_id', 'tipo'])
    })
  }

  public async down() {
    this.schema.dropTableIfExists(this.tablaConsecutivos)
    this.schema.dropTableIfExists(this.tableName)
  }
}
