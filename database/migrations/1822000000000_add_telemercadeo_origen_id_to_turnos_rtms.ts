import { BaseSchema } from '@adonisjs/lucid/schema'
import { columnaExiste, fkExiste } from '../helpers/multisede.js'

/**
 * Origen de Telemercadeo (catálogo telemercadeo_origenes) del turno creado con
 * canal Telemercadeo sin dateo ("turno directo", 2026-11-30). Solo aditiva,
 * nullable e idempotente: los turnos existentes ("Call Center" incluidos)
 * quedan en NULL y el código que no la conoce la ignora. Misma FK que la 1820.
 */
export default class extends BaseSchema {
  private readonly tabla = 'turnos_rtms'
  private readonly columna = 'telemercadeo_origen_id'
  private readonly fk = 'fk_turnos_rtms_tele_origen'

  async up() {
    if (!(await columnaExiste(this.db, this.tabla, this.columna))) {
      await this.db.rawQuery(
        `ALTER TABLE ${this.tabla} ADD COLUMN ${this.columna} INT UNSIGNED NULL DEFAULT NULL`
      )
    }
    if (!(await fkExiste(this.db, this.tabla, this.fk))) {
      await this.db.rawQuery(
        `ALTER TABLE ${this.tabla} ADD CONSTRAINT ${this.fk} FOREIGN KEY (${this.columna})
           REFERENCES telemercadeo_origenes (id) ON DELETE RESTRICT`
      )
    }
  }

  async down() {
    if (await fkExiste(this.db, this.tabla, this.fk)) {
      await this.db.rawQuery(`ALTER TABLE ${this.tabla} DROP FOREIGN KEY ${this.fk}`)
    }
    if (await columnaExiste(this.db, this.tabla, this.columna)) {
      // El índice de la FK se llama igual que la FK en MySQL.
      await this.db.rawQuery(`ALTER TABLE ${this.tabla} DROP INDEX ${this.fk}`).catch(() => {})
      await this.db.rawQuery(`ALTER TABLE ${this.tabla} DROP COLUMN ${this.columna}`)
    }
  }
}
