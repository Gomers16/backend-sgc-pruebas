import { test } from '@japa/runner'
import { embudo } from '#services/telemercadeo_resumen_service'
import { proyectarSeccionTelemercadeo } from '#services/super_informe_telemercadeo_service'

// Súper Informe → sección 9 "Telemercadeo": proyección pura del resumen de
// Control (sin BD). Los números se copian tal cual; las metas no salen.

const conteos = (gestiones: number, dateos: number, exitosos: number, turnos: number) =>
  embudo({ gestiones, dateos, exitosos, turnos, turnos_directos: 0 })

const metaFalsa = { meta: 10, avance: 1, faltante: 9, pct: 10, pct_ritmo: 10, semaforo: 'ROJO' }

test.group('super_informe_telemercadeo_service · proyectarSeccionTelemercadeo', () => {
  test('copia totales, asesores, orígenes y medios sin metas ni dinero', ({ assert }) => {
    const s = proyectarSeccionTelemercadeo('2033-06-01', '2033-06-30', {
      totales: conteos(10, 4, 2, 1),
      por_asesor: [
        {
          agente_id: 7,
          nombre: 'Asesor',
          activo: true,
          ...conteos(10, 4, 2, 1),
          metas: { gestiones: metaFalsa, dateos: metaFalsa, exitosos: metaFalsa },
          semaforo: 'ROJO',
        },
      ] as any,
      por_origen: [
        { origen_id: 1, codigo: 'RECURRENCIA', nombre: 'Recurrencia', ...conteos(10, 4, 2, 1) },
      ],
      por_medio: [{ medio: 'LLAMADA', ...conteos(10, 4, 2, 1) }],
    })

    assert.isTrue(s.disponible)
    assert.isFalse(s.sin_datos)
    assert.deepEqual(s.totales, conteos(10, 4, 2, 1))
    assert.equal(s.totales!.tasa_dateo, 40)
    assert.equal(s.totales!.tasa_exito_sobre_dateos, 50)
    assert.equal(s.totales!.tasa_exito_sobre_gestiones, 20)
    assert.equal(s.totales!.tasa_turno_sobre_gestiones, 10)
    assert.deepEqual(s.por_asesor[0], {
      agente_id: 7,
      nombre: 'Asesor',
      activo: true,
      ...conteos(10, 4, 2, 1),
    })
    assert.notProperty(s.por_asesor[0], 'metas')
    assert.notProperty(s.por_asesor[0], 'semaforo')
    assert.equal(s.por_origen[0].codigo, 'RECURRENCIA')
    assert.equal(s.por_medio[0].medio, 'LLAMADA')
    // Ningún campo de dinero ni comisión en toda la sección.
    assert.notMatch(JSON.stringify(s), /monto|comision|valor|pesos/i)
  })

  test('sin datos: sin_datos true y tasas null (nunca NaN)', ({ assert }) => {
    const s = proyectarSeccionTelemercadeo('2033-07-01', '2033-07-31', {
      totales: conteos(0, 0, 0, 0),
      por_asesor: [],
      por_origen: [
        { origen_id: 1, codigo: 'RECURRENCIA', nombre: 'Recurrencia', ...conteos(0, 0, 0, 0) },
      ],
      por_medio: [],
    })
    assert.isTrue(s.sin_datos)
    assert.isNull(s.totales!.tasa_dateo)
    assert.isNull(s.totales!.tasa_exito_sobre_dateos)
    assert.isNull(s.totales!.tasa_turno_sobre_gestiones)
    assert.notMatch(JSON.stringify(s), /NaN/)
  })

  test('dateos sin gestiones (solo directos) no cuentan como vacío', ({ assert }) => {
    const s = proyectarSeccionTelemercadeo('2033-06-01', '2033-06-30', {
      totales: conteos(0, 2, 1, 0),
      por_asesor: [],
      por_origen: [],
      por_medio: [],
    })
    assert.isFalse(s.sin_datos)
    assert.isNull(s.totales!.tasa_dateo)
    assert.equal(s.totales!.tasa_exito_sobre_dateos, 50)
  })
})
