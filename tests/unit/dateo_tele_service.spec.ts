import { test } from '@japa/runner'
import { dateoSinComision } from '#services/comision_tele_service'
import { cambiosProtegidosTele } from '#services/dateo_tele_service'

// Dateos de Telemercadeo (2026-11-30): regla de comisión por canal o por
// agente, y qué cambios de un PUT tocan campos protegidos (comparando con el
// valor actual: el front manda todos los campos al guardar).

const tele = {
  canal: 'TELE',
  agenteId: 7,
  convenioId: null,
  descuentoId: null,
  esAvance: false,
}

test.group('comision_tele_service · dateoSinComision', () => {
  test('canal TELE o agente de Telemercadeo → sin comisión', ({ assert }) => {
    assert.isTrue(dateoSinComision({ canal: 'TELE' }))
    assert.isTrue(dateoSinComision({ canal: 'tele' }))
    assert.isTrue(
      dateoSinComision({ canal: 'ASESOR_COMERCIAL', agente: { tipo: 'ASESOR_TELEMERCADEO' } })
    )
  })

  test('comercial, convenio, sin agente o null → con comisión (como antes)', ({ assert }) => {
    assert.isFalse(
      dateoSinComision({ canal: 'ASESOR_COMERCIAL', agente: { tipo: 'ASESOR_COMERCIAL' } })
    )
    assert.isFalse(
      dateoSinComision({ canal: 'ASESOR_CONVENIO', agente: { tipo: 'ASESOR_CONVENIO' } })
    )
    assert.isFalse(dateoSinComision({ canal: 'ASESOR_COMERCIAL', agente: null }))
    assert.isFalse(dateoSinComision({ canal: 'FACHADA' }))
    assert.isFalse(dateoSinComision(null))
    assert.isFalse(dateoSinComision(undefined))
  })
})

test.group('dateo_tele_service · cambiosProtegidosTele', () => {
  test('el payload del front sin cambios no toca nada', ({ assert }) => {
    assert.deepEqual(
      cambiosProtegidosTele(tele, {
        canal: 'TELE',
        agente_id: 7,
        convenio_id: null,
        descuento_id: null,
        es_avance: false,
      }),
      []
    )
    assert.deepEqual(cambiosProtegidosTele(tele, {}), [])
    // agente vacío no cambia (update() lo ignora)
    assert.deepEqual(cambiosProtegidosTele(tele, { agente_id: null }), [])
  })

  test('detecta cada campo que cambia', ({ assert }) => {
    assert.deepEqual(cambiosProtegidosTele(tele, { canal: 'ASESOR' }), ['canal'])
    assert.deepEqual(cambiosProtegidosTele(tele, { canal: 'FACHADA' }), ['canal'])
    assert.deepEqual(cambiosProtegidosTele(tele, { agente_id: '8' }), ['agente_id'])
    assert.deepEqual(cambiosProtegidosTele(tele, { convenio_id: 5 }), ['convenio_id'])
    assert.deepEqual(cambiosProtegidosTele(tele, { descuento_id: 2 }), ['descuento_id'])
    assert.deepEqual(cambiosProtegidosTele(tele, { es_avance: true }), ['es_avance'])
    assert.deepEqual(
      cambiosProtegidosTele(tele, { canal: 'ASESOR', agente_id: 8, es_avance: 'true' }),
      ['canal', 'agente_id', 'es_avance']
    )
  })

  test('quitar un convenio o descuento que tenía también es un cambio', ({ assert }) => {
    const conConvenio = { ...tele, convenioId: 5, descuentoId: 2 }
    assert.deepEqual(cambiosProtegidosTele(conConvenio, { convenio_id: null, descuento_id: '' }), [
      'convenio_id',
      'descuento_id',
    ])
    assert.deepEqual(cambiosProtegidosTele(conConvenio, { convenio_id: 5, descuento_id: 2 }), [])
  })

  test('canal ASESOR sobre un dateo ya ASESOR_* no es cambio (misma regla que update)', ({
    assert,
  }) => {
    const comercial = { ...tele, canal: 'ASESOR_COMERCIAL' }
    assert.deepEqual(cambiosProtegidosTele(comercial, { canal: 'ASESOR' }), [])
    assert.deepEqual(cambiosProtegidosTele(comercial, { canal: 'TELE' }), ['canal'])
  })
})
