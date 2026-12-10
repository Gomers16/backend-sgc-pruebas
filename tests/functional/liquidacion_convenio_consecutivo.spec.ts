import { test } from '@japa/runner'
import Database from '@adonisjs/lucid/services/db'
import LiquidacionConvenioListado, {
  type ListadoConvenioFila,
} from '#models/liquidacion_convenio_listado'
import {
  formatearConsecutivo,
  registrarListadoConvenio,
  siguienteConsecutivo,
  tipoListadoDeMetodo,
  type DatosListadoConvenio,
} from '#services/consecutivo_listado_convenio_service'
import { conSede } from '#services/sede_scope'

// Consecutivo de los PDF "Listado de convenios" (Liquidación RTM):
// uno por PDF, independiente por (sede, tipo), sin duplicados con varios
// usuarios a la vez y sin gastar números si la transacción falla.
//
// Usa sedes ficticias (sin llaves foráneas en estas tablas) para no tocar los
// contadores de sedes reales; el teardown borra todo lo de esas sedes.

const SEDE_A = 990_001
const SEDE_B = 990_002
const SEDES = [SEDE_A, SEDE_B]

function fila(extra: Partial<ListadoConvenioFila> = {}): ListadoConvenioFila {
  return {
    convenio_id: 1,
    convenio_nombre: 'CONVENIO PRUEBA',
    asesores: ['ASESOR PRUEBA'],
    direccion: 'CL 1 # 2-3',
    ruta: '2',
    sub_ruta: '2 . 1',
    numero_cuenta: null,
    metodo_pago: 'EFECTIVO',
    turnos: 3,
    placas: 3,
    valor: 30000,
    ...extra,
  }
}

function datos(extra: Partial<DatosListadoConvenio> = {}): DatosListadoConvenio {
  return {
    tipo: 'EFECTIVO',
    periodoInicio: '2026-12-01',
    periodoFin: '2026-12-07',
    convenios: [fila()],
    usuarioId: null,
    ...extra,
  }
}

/** Registra en la sede dada (como un request con esa sede activa). */
function registrarEn(sede: number, d: Partial<DatosListadoConvenio> = {}) {
  return conSede([sede], async () => await registrarListadoConvenio(datos(d)))
}

async function limpiar() {
  // sede: solo las sedes ficticias de este spec
  await Database.from('liquidacion_convenio_listados').whereIn('sede_id', SEDES).delete()
  // sede: solo las sedes ficticias de este spec
  await Database.from('liquidacion_convenio_consecutivos').whereIn('sede_id', SEDES).delete()
}

test.group('Listado de convenios · consecutivo', (group) => {
  group.setup(limpiar)
  group.teardown(limpiar)
  group.each.setup(limpiar)

  test('formato con mínimo 3 dígitos', ({ assert }) => {
    assert.equal(formatearConsecutivo(1), '001')
    assert.equal(formatearConsecutivo(25), '025')
    assert.equal(formatearConsecutivo(999), '999')
    assert.equal(formatearConsecutivo(1598), '1598')
  })

  test('lista según metodo_pago: EFECTIVO, TRANSFERENCIA y el resto a OTROS', ({ assert }) => {
    assert.equal(tipoListadoDeMetodo('EFECTIVO'), 'EFECTIVO')
    assert.equal(tipoListadoDeMetodo(' efectivo '), 'EFECTIVO')
    assert.equal(tipoListadoDeMetodo('TRANSFERENCIA'), 'TRANSFERENCIA')
    assert.equal(tipoListadoDeMetodo(null), 'OTROS')
    assert.equal(tipoListadoDeMetodo(''), 'OTROS')
    assert.equal(tipoListadoDeMetodo('TARJETA'), 'OTROS')
    assert.equal(tipoListadoDeMetodo('CHEQUE'), 'OTROS')
    assert.equal(tipoListadoDeMetodo('NEQUI'), 'OTROS')
  })

  test('empieza en 1 y avanza de uno en uno; guarda snapshot y totales', async ({ assert }) => {
    const l1 = await registrarEn(SEDE_A, {
      convenios: [
        fila({ placas: 2, valor: 20000 }),
        fila({ convenio_id: 2, placas: 5, valor: 80000 }),
      ],
    })
    const l2 = await registrarEn(SEDE_A)
    const l3 = await registrarEn(SEDE_A)
    assert.deepEqual([l1.consecutivo, l2.consecutivo, l3.consecutivo], [1, 2, 3])
    assert.equal(l1.sedeId, SEDE_A)
    assert.equal(l1.cantidadConvenios, 2)
    assert.equal(l1.totalPlacas, 7)
    assert.equal(l1.total, 100000)

    const recargado = await LiquidacionConvenioListado.querySinSede()
      .where('id', l1.id)
      .firstOrFail()
    assert.equal(recargado.convenios.length, 2)
    assert.equal(recargado.convenios[1].valor, 80000)
    assert.equal(recargado.total, 100000)
  })

  test('independiente por tipo y por sede', async ({ assert }) => {
    const a1 = await registrarEn(SEDE_A, { tipo: 'EFECTIVO' })
    const a2 = await registrarEn(SEDE_A, { tipo: 'EFECTIVO' })
    const at = await registrarEn(SEDE_A, { tipo: 'TRANSFERENCIA' })
    const ao = await registrarEn(SEDE_A, { tipo: 'OTROS' })
    const b1 = await registrarEn(SEDE_B, { tipo: 'EFECTIVO' })
    const bt = await registrarEn(SEDE_B, { tipo: 'TRANSFERENCIA' })
    assert.deepEqual(
      [a1, a2, at, ao, b1, bt].map((l) => [l.sedeId, l.tipo, l.consecutivo]),
      [
        [SEDE_A, 'EFECTIVO', 1],
        [SEDE_A, 'EFECTIVO', 2],
        [SEDE_A, 'TRANSFERENCIA', 1],
        [SEDE_A, 'OTROS', 1],
        [SEDE_B, 'EFECTIVO', 1],
        [SEDE_B, 'TRANSFERENCIA', 1],
      ]
    )
  })

  test('concurrencia: 8 PDF a la vez en la misma sede y tipo → 1..8 sin repetidos', async ({
    assert,
  }) => {
    const res = await Promise.all(Array.from({ length: 8 }, () => registrarEn(SEDE_A)))
    const nums = res.map((l) => l.consecutivo).sort((x, y) => x - y)
    assert.deepEqual(nums, [1, 2, 3, 4, 5, 6, 7, 8])

    // Mezcla concurrente de sedes y tipos: cada combinación con su propia serie.
    const mix = await Promise.all([
      registrarEn(SEDE_A, { tipo: 'TRANSFERENCIA' }),
      registrarEn(SEDE_B, { tipo: 'EFECTIVO' }),
      registrarEn(SEDE_A, { tipo: 'TRANSFERENCIA' }),
      registrarEn(SEDE_B, { tipo: 'EFECTIVO' }),
      registrarEn(SEDE_A, { tipo: 'EFECTIVO' }),
    ])
    const serie = (sede: number, tipo: string) =>
      mix
        .filter((l) => l.sedeId === sede && l.tipo === tipo)
        .map((l) => l.consecutivo)
        .sort((x, y) => x - y)
    assert.deepEqual(serie(SEDE_A, 'TRANSFERENCIA'), [1, 2])
    assert.deepEqual(serie(SEDE_B, 'EFECTIVO'), [1, 2])
    assert.deepEqual(serie(SEDE_A, 'EFECTIVO'), [9])
  }).timeout(30000)

  test('si la transacción falla, el número no se gasta', async ({ assert }) => {
    await registrarEn(SEDE_A) // 001
    await assert.rejects(() =>
      Database.transaction(async (trx) => {
        const n = await siguienteConsecutivo(trx, SEDE_A, 'EFECTIVO')
        assert.equal(n, 2)
        throw new Error('falla simulada después de tomar el número')
      })
    )
    const siguiente = await registrarEn(SEDE_A)
    assert.equal(siguiente.consecutivo, 2)
  })

  test('el índice único impide un consecutivo repetido escrito por fuera del servicio', async ({
    assert,
  }) => {
    const l = await registrarEn(SEDE_A)
    let codigo = ''
    try {
      // sede: inserción directa en la sede ficticia del spec
      await Database.table('liquidacion_convenio_listados').insert({
        sede_id: SEDE_A,
        tipo: 'EFECTIVO',
        consecutivo: l.consecutivo,
        fecha: '2026-12-10 10:00:00',
        periodo_inicio: '2026-12-01',
        periodo_fin: '2026-12-07',
        convenios: '[]',
      })
    } catch (e: any) {
      codigo = e.code
    }
    assert.equal(codigo, 'ER_DUP_ENTRY')
  })

  test('"todas" las sedes no puede generar (400) y no gasta número', async ({ assert }) => {
    let status = 0
    try {
      await conSede(SEDES, async () => await registrarListadoConvenio(datos()))
    } catch (e: any) {
      status = e.status
    }
    assert.equal(status, 400)
    const primero = await registrarEn(SEDE_A)
    assert.equal(primero.consecutivo, 1)
  })

  test('reimpresión: el listado se lee en su sede con el mismo número; otra sede no lo ve', async ({
    assert,
  }) => {
    const l = await registrarEn(SEDE_A)
    const enSuSede = await conSede([SEDE_A], async () => LiquidacionConvenioListado.find(l.id))
    const enOtraSede = await conSede([SEDE_B], async () => LiquidacionConvenioListado.find(l.id))
    assert.equal(enSuSede?.consecutivo, l.consecutivo)
    assert.isNull(enOtraSede)

    // Leerlo no gasta número.
    const siguiente = await registrarEn(SEDE_A)
    assert.equal(siguiente.consecutivo, l.consecutivo + 1)
  })
})
