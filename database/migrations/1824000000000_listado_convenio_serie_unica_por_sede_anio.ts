import { BaseSchema } from '@adonisjs/lucid/schema'

/**
 * Listado PDF de convenios: el consecutivo pasa a ser UNA serie por (sede,
 * año), compartida por EFECTIVO / TRANSFERENCIA / OTROS (antes, una por tipo).
 * Reglas en app/services/consecutivo_listado_convenio_service.ts.
 *
 * liquidacion_convenio_numeros:
 *  - único (sede_id, anio, consecutivo)                          [antes con tipo]
 *  - único (sede_id, convenio_id, periodo_inicio, periodo_fin)   [antes con tipo]
 *  - índice (sede_id, periodo_inicio, periodo_fin) para leer un período.
 *  - `tipo` se conserva solo como dato (lista del convenio al numerarse).
 *
 * liquidacion_convenio_consecutivos: PK (sede_id, anio), sin `tipo`. Se
 * reconstruye en una tabla nueva y se cambia de nombre al final; `ultimo` =
 * el mayor entre los contadores viejos de ese (sede, año) y el número más
 * alto asignado.
 *
 * Con datos: si dos filas chocan con los índices nuevos (el mismo número en
 * dos listas del mismo año, o el mismo convenio y rango en dos listas), la
 * migración FALLA antes de cambiar nada, con ejemplos en el mensaje. No borra
 * datos. (En producción las tablas están vacías al desplegar.)
 */
export default class extends BaseSchema {
  protected numeros = 'liquidacion_convenio_numeros'
  protected contador = 'liquidacion_convenio_consecutivos'
  protected contadorNuevo = 'liquidacion_convenio_consecutivos_1824'
  protected contadorViejo = 'liquidacion_convenio_consecutivos_pre1824'

  public async up() {
    // 1) Comprobar ANTES de tocar nada.
    this.defer(async (db) => {
      const [numeroRepetido] = await db.rawQuery(
        `SELECT sede_id, anio, consecutivo, COUNT(*) AS n,
                GROUP_CONCAT(CONCAT(tipo, ' convenio ', convenio_id) SEPARATOR ', ') AS filas
           FROM ${this.numeros}
          GROUP BY sede_id, anio, consecutivo
         HAVING n > 1
          LIMIT 5`
      )
      const [convenioRepetido] = await db.rawQuery(
        `SELECT sede_id, convenio_id, DATE_FORMAT(periodo_inicio, '%Y-%m-%d') AS pi,
                DATE_FORMAT(periodo_fin, '%Y-%m-%d') AS pf, COUNT(*) AS n,
                GROUP_CONCAT(CONCAT(tipo, ' N.º ', consecutivo) SEPARATOR ', ') AS filas
           FROM ${this.numeros}
          GROUP BY sede_id, convenio_id, periodo_inicio, periodo_fin
         HAVING n > 1
          LIMIT 5`
      )
      const problemas = [
        ...(numeroRepetido as any[]).map(
          (r) =>
            `sede ${r.sede_id}, año ${r.anio}: el N.º ${r.consecutivo} está ${r.n} veces (${r.filas})`
        ),
        ...(convenioRepetido as any[]).map(
          (r) =>
            `sede ${r.sede_id}: el convenio ${r.convenio_id} tiene ${r.n} números en ${r.pi} a ${r.pf} (${r.filas})`
        ),
      ]
      if (problemas.length) {
        throw new Error(
          `1824: ${this.numeros} tiene números de las series por lista que chocan con la serie única por (sede, año). ` +
            `No se cambió nada. Revisa y resuelve a mano (p. ej. vaciar las tablas del listado si son de prueba) antes de migrar. ` +
            `Ejemplos: ${problemas.join(' | ')}`
        )
      }
    })

    // 2) Índices de liquidacion_convenio_numeros: primero los nuevos, luego
    // se quitan los viejos (nunca queda sin restricción).
    this.schema.alterTable(this.numeros, (table) => {
      table.unique(['sede_id', 'anio', 'consecutivo'], {
        indexName: 'uq_liq_conv_num_sede_anio_consecutivo',
      })
      table.unique(['sede_id', 'convenio_id', 'periodo_inicio', 'periodo_fin'], {
        indexName: 'uq_liq_conv_num_sede_convenio_periodo',
      })
      table.index(['sede_id', 'periodo_inicio', 'periodo_fin'], 'idx_liq_conv_num_sede_periodo')
    })
    this.schema.alterTable(this.numeros, (table) => {
      table.dropUnique([], 'uq_liq_conv_numero_consecutivo')
      table.dropUnique([], 'uq_liq_conv_numero_convenio_periodo')
    })

    // 3) Contador por (sede, año) en una tabla nueva, con los datos fusionados.
    this.schema.createTable(this.contadorNuevo, (table) => {
      table.charset('utf8mb4')
      table.collate('utf8mb4_unicode_ci')
      table.integer('sede_id').unsigned().notNullable()
      table.smallint('anio').unsigned().notNullable()
      table.integer('ultimo').unsigned().notNullable().defaultTo(0)
      table.timestamp('updated_at', { useTz: false }).notNullable().defaultTo(this.now())
      table.primary(['sede_id', 'anio'])
    })
    this.defer(async (db) => {
      await db.rawQuery(
        `INSERT INTO ${this.contadorNuevo} (sede_id, anio, ultimo, updated_at)
         SELECT sede_id, anio, MAX(ultimo), MAX(updated_at)
           FROM ${this.contador}
          GROUP BY sede_id, anio`
      )
      await db.rawQuery(
        `INSERT INTO ${this.contadorNuevo} (sede_id, anio, ultimo, updated_at)
         SELECT sede_id, anio, MAX(consecutivo), NOW()
           FROM ${this.numeros}
          GROUP BY sede_id, anio
         ON DUPLICATE KEY UPDATE ultimo = GREATEST(ultimo, VALUES(ultimo))`
      )
      await db.rawQuery(
        `RENAME TABLE ${this.contador} TO ${this.contadorViejo}, ${this.contadorNuevo} TO ${this.contador}`
      )
    })
    this.schema.dropTable(this.contadorViejo)
  }

  public async down() {
    // Volver a series por lista: los índices viejos son más débiles (incluyen
    // tipo), así que los datos de la serie única siempre caben.
    this.schema.alterTable(this.numeros, (table) => {
      table.unique(['sede_id', 'tipo', 'anio', 'consecutivo'], {
        indexName: 'uq_liq_conv_numero_consecutivo',
      })
      table.unique(['sede_id', 'tipo', 'convenio_id', 'periodo_inicio', 'periodo_fin'], {
        indexName: 'uq_liq_conv_numero_convenio_periodo',
      })
    })
    this.schema.alterTable(this.numeros, (table) => {
      table.dropUnique([], 'uq_liq_conv_num_sede_anio_consecutivo')
      table.dropUnique([], 'uq_liq_conv_num_sede_convenio_periodo')
      table.dropIndex([], 'idx_liq_conv_num_sede_periodo')
    })

    this.schema.createTable(this.contadorNuevo, (table) => {
      table.charset('utf8mb4')
      table.collate('utf8mb4_unicode_ci')
      table.integer('sede_id').unsigned().notNullable()
      table.enu('tipo', ['EFECTIVO', 'TRANSFERENCIA', 'OTROS']).notNullable()
      table.smallint('anio').unsigned().notNullable()
      table.integer('ultimo').unsigned().notNullable().defaultTo(0)
      table.timestamp('updated_at', { useTz: false }).notNullable().defaultTo(this.now())
      table.primary(['sede_id', 'tipo', 'anio'])
    })
    this.defer(async (db) => {
      await db.rawQuery(
        `INSERT INTO ${this.contadorNuevo} (sede_id, tipo, anio, ultimo, updated_at)
         SELECT sede_id, tipo, anio, MAX(consecutivo), NOW()
           FROM ${this.numeros}
          GROUP BY sede_id, tipo, anio`
      )
      await db.rawQuery(
        `RENAME TABLE ${this.contador} TO ${this.contadorViejo}, ${this.contadorNuevo} TO ${this.contador}`
      )
    })
    this.schema.dropTable(this.contadorViejo)
  }
}
