import { test } from '@japa/runner'
import Database from '@adonisjs/lucid/services/db'
import { DateTime } from 'luxon'
import LiquidacionConvenioListado, {
  type ListadoConvenioFila,
} from '#models/liquidacion_convenio_listado'
import {
  anioDeSerie,
  formatearConsecutivo,
  numerarFilas,
  ordenarFilasListado,
  registrarListadoConvenio,
  tipoListadoDeMetodo,
  type DatosListadoConvenio,
} from '#services/consecutivo_listado_convenio_service'
import { conSede } from '#services/sede_scope'

// Consecutivo POR CONVENIO del "Listado de convenios" (Liquidación RTM):
// serie por (sede, tipo, año) que vuelve a 001 cada 1 de enero; el mismo
// convenio en el mismo rango exacto y lista conserva su número; sin
// duplicados ni números gastados de más con varios usuarios a la vez; nada
// se gasta si la transacción falla.
//
// Usa sedes ficticias (sin llaves foráneas en estas tablas) para no tocar
// los contadores de sedes reales; se borra todo lo de esas sedes.

const SEDE_A = 990_001
const SEDE_B = 990_002
const SEDES = [SEDE_A, SEDE_B]
const P1 = { periodoInicio: '2026-12-01', periodoFin: '2026-12-07' }
const P2 = { periodoInicio: '2026-12-08', periodoFin: '2026-12-14' }
const AHORA = DateTime.fromISO('2026-12-10T10:00:00', { zone: 'America/Bogota' })

function fila(
  id: number,
  nombre: string,
  asesor = 'ASESOR A',
  extra: Partial<ListadoConvenioFila> = {}
): ListadoConvenioFila {
  return {
    convenio_id: id,
    convenio_nombre: nombre,
    asesores: [asesor],
    direccion: 'CL 1 # 2-3',
    ruta: '2',
    sub_ruta: '2 . 1',
    numero_cuenta: null,
    metodo_pago: 'EFECTIVO',
    turnos: 1,
    placas: 1,
    valor: 10000,
    ...extra,
  }
}

function datos(extra: Partial<DatosListadoConvenio> = {}): DatosListadoConvenio {
  return {
    tipo: 'EFECTIVO',
    ...P1,
    convenios: [fila(1, 'CONVENIO UNO')],
    usuarioId: null,
    ahora: AHORA,
    ...extra,
  }
}

/** Registra en la sede dada (como un request con esa sede activa). */
function registrarEn(sede: number, d: Partial<DatosListadoConvenio> = {}) {
  return conSede([sede], async () => await registrarListadoConvenio(datos(d)))
}

/** convenio_id → consecutivo, según la foto del listado. */
function numeros(l: LiquidacionConvenioListado): Record<number, number> {
  return Object.fromEntries(l.convenios.map((f) => [f.convenio_id, f.consecutivo]))
}

async function ultimo(sede: number, tipo: string, anio = 2026): Promise<number> {
  // sede: contador de la sede ficticia del spec
  const r = await Database.from('liquidacion_convenio_consecutivos')
    .where({ sede_id: sede, tipo, anio })
    .first()
  return r ? Number(r.ultimo) : 0
}

async function asignaciones(sede: number): Promise<number> {
  // sede: asignaciones de la sede ficticia del spec
  const [r] = await Database.from('liquidacion_convenio_numeros')
    .where('sede_id', sede)
    .count('* as n')
  return Number(r.n)
}

async function limpiar() {
  for (const tabla of [
    'liquidacion_convenio_listados',
    'liquidacion_convenio_numeros',
    'liquidacion_convenio_consecutivos',
  ]) {
    // sede: solo las sedes ficticias de este spec
    await Database.from(tabla).whereIn('sede_id', SEDES).delete()
  }
}

test.group('Listado de convenios · consecutivo por convenio', (group) => {
  group.setup(limpiar)
  group.teardown(limpiar)
  group.each.setup(limpiar)

  test('formato con mínimo 3 dígitos y año de la serie en Bogotá', ({ assert }) => {
    assert.equal(formatearConsecutivo(1), '001')
    assert.equal(formatearConsecutivo(25), '025')
    assert.equal(formatearConsecutivo(1598), '1598')
    // 31/12 23:30 en Bogotá ya es 1 de enero en UTC: cuenta el año de Bogotá.
    assert.equal(anioDeSerie(DateTime.fromISO('2027-01-01T04:30:00Z')), 2026)
    assert.equal(anioDeSerie(DateTime.fromISO('2027-01-01T05:00:00Z')), 2027)
  })

  test('lista según metodo_pago: EFECTIVO, TRANSFERENCIA y el resto a OTROS', ({ assert }) => {
    assert.equal(tipoListadoDeMetodo('EFECTIVO'), 'EFECTIVO')
    assert.equal(tipoListadoDeMetodo(' efectivo '), 'EFECTIVO')
    assert.equal(tipoListadoDeMetodo('TRANSFERENCIA'), 'TRANSFERENCIA')
    assert.equal(tipoListadoDeMetodo(null), 'OTROS')
    assert.equal(tipoListadoDeMetodo(''), 'OTROS')
    assert.equal(tipoListadoDeMetodo('TARJETA'), 'OTROS')
    assert.equal(tipoListadoDeMetodo('CHEQUE'), 'OTROS')
  })

  test('orden estable: efectivo por asesor y luego convenio; las demás por convenio', ({
    assert,
  }) => {
    const filas = [
      fila(3, 'ZETA', 'BETO'),
      fila(2, 'ALFA', 'BETO'),
      fila(1, 'MEDIO', 'ANA'),
      fila(4, 'ALFA', 'ANA'),
    ]
    assert.deepEqual(
      ordenarFilasListado('EFECTIVO', filas).map((f) => f.convenio_id),
      [4, 1, 2, 3]
    )
    assert.deepEqual(
      ordenarFilasListado('TRANSFERENCIA', filas).map((f) => f.convenio_id),
      [2, 4, 1, 3]
    )
  })

  test('cada fila lleva su número, seguidos en el orden del PDF; totales y foto', async ({
    assert,
  }) => {
    const l = await registrarEn(SEDE_A, {
      convenios: [
        fila(30, 'CONVENIO C', 'BETO', { placas: 2, valor: 20000 }),
        fila(10, 'CONVENIO A', 'ANA', { placas: 3, valor: 30000 }),
        fila(20, 'CONVENIO B', 'ANA', { placas: 5, valor: 50000 }),
      ],
    })
    // Orden: ANA (A, B), BETO (C) → 001, 002, 003.
    assert.deepEqual(
      l.convenios.map((f) => [f.convenio_id, f.consecutivo, f.anio]),
      [
        [10, 1, 2026],
        [20, 2, 2026],
        [30, 3, 2026],
      ]
    )
    assert.equal(l.sedeId, SEDE_A)
    assert.equal(l.cantidadConvenios, 3)
    assert.equal(l.totalPlacas, 10)
    assert.equal(l.total, 100000)
    assert.deepEqual(l.rangoConsecutivos, { desde: 1, hasta: 3 })
    assert.equal(await ultimo(SEDE_A, 'EFECTIVO'), 3)
    assert.equal(await asignaciones(SEDE_A), 3)

    const recargado = await LiquidacionConvenioListado.querySinSede()
      .where('id', l.id)
      .firstOrFail()
    assert.deepEqual(
      recargado.convenios.map((f) => f.consecutivo),
      [1, 2, 3]
    )
  })

  test('mismo convenio, mismo rango y lista: conserva su número; los nuevos siguen la serie', async ({
    assert,
  }) => {
    const l1 = await registrarEn(SEDE_A, {
      convenios: [fila(1, 'C1 UNO'), fila(2, 'C2 DOS')],
    })
    assert.deepEqual(numeros(l1), { 1: 1, 2: 2 })

    // Otro PDF del mismo rango con uno repetido y uno nuevo.
    const l2 = await registrarEn(SEDE_A, {
      convenios: [fila(2, 'C2 DOS'), fila(3, 'C3 TRES')],
    })
    assert.deepEqual(numeros(l2), { 2: 2, 3: 3 })

    // Volver a sacar exactamente los mismos: no gasta nada.
    const l3 = await registrarEn(SEDE_A, {
      convenios: [fila(1, 'C1 UNO'), fila(2, 'C2 DOS'), fila(3, 'C3 TRES')],
    })
    assert.deepEqual(numeros(l3), { 1: 1, 2: 2, 3: 3 })
    assert.equal(await ultimo(SEDE_A, 'EFECTIVO'), 3)

    // Otro rango (otra semana): el mismo convenio recibe el siguiente número.
    const otraSemana = await registrarEn(SEDE_A, { ...P2, convenios: [fila(1, 'C1 UNO')] })
    assert.deepEqual(numeros(otraSemana), { 1: 4 })
    // Rango que se cruza pero no es igual: también es otro período.
    const cruzado = await registrarEn(SEDE_A, {
      periodoInicio: '2026-12-01',
      periodoFin: '2026-12-14',
      convenios: [fila(1, 'C1 UNO')],
    })
    assert.deepEqual(numeros(cruzado), { 1: 5 })
    assert.equal(await ultimo(SEDE_A, 'EFECTIVO'), 5)
  })

  test('independiente por tipo y por sede', async ({ assert }) => {
    const ef = await registrarEn(SEDE_A, { convenios: [fila(1, 'C1 UNO'), fila(2, 'C2 DOS')] })
    const tr = await registrarEn(SEDE_A, {
      tipo: 'TRANSFERENCIA',
      convenios: [fila(5, 'C5 CINCO')],
    })
    const ot = await registrarEn(SEDE_A, { tipo: 'OTROS', convenios: [fila(6, 'C6 SEIS')] })
    const efB = await registrarEn(SEDE_B, { convenios: [fila(9, 'C9 NUEVE')] })
    assert.deepEqual(numeros(ef), { 1: 1, 2: 2 })
    assert.deepEqual(numeros(tr), { 5: 1 })
    assert.deepEqual(numeros(ot), { 6: 1 })
    assert.deepEqual(numeros(efB), { 9: 1 })
  })

  test('la serie vuelve a 001 el 1 de enero; el mismo número puede existir en años distintos', async ({
    assert,
  }) => {
    const dic = await registrarEn(SEDE_A, {
      ahora: DateTime.fromISO('2026-12-31T23:00:00', { zone: 'America/Bogota' }),
      convenios: [fila(1, 'C1 UNO'), fila(2, 'C2 DOS')],
    })
    const ene = await registrarEn(SEDE_A, {
      ahora: DateTime.fromISO('2027-01-01T08:00:00', { zone: 'America/Bogota' }),
      ...P2,
      convenios: [fila(1, 'C1 UNO')],
    })
    assert.deepEqual(numeros(dic), { 1: 1, 2: 2 })
    assert.isTrue(dic.convenios.every((f) => f.anio === 2026))
    assert.deepEqual(
      ene.convenios.map((f) => [f.consecutivo, f.anio]),
      [[1, 2027]]
    )
    assert.equal(await ultimo(SEDE_A, 'EFECTIVO', 2026), 2)
    assert.equal(await ultimo(SEDE_A, 'EFECTIVO', 2027), 1)

    // Reimprimir en enero un rango de diciembre conserva el número de 2026.
    const reimpreso = await registrarEn(SEDE_A, {
      ahora: DateTime.fromISO('2027-01-02T08:00:00', { zone: 'America/Bogota' }),
      convenios: [fila(2, 'C2 DOS')],
    })
    assert.deepEqual(
      reimpreso.convenios.map((f) => [f.consecutivo, f.anio]),
      [[2, 2026]]
    )
    assert.equal(await ultimo(SEDE_A, 'EFECTIVO', 2027), 1)
  })

  test('concurrencia: PDF con convenios distintos a la vez → números únicos, seguidos y sin huecos', async ({
    assert,
  }) => {
    const res = await Promise.all(
      Array.from({ length: 6 }, (_, k) =>
        registrarEn(SEDE_A, {
          convenios: [fila(100 + k * 2, `C${k}A`), fila(101 + k * 2, `C${k}B`)],
        })
      )
    )
    const todos = res.flatMap((l) => l.convenios.map((f) => f.consecutivo)).sort((a, b) => a - b)
    assert.deepEqual(
      todos,
      Array.from({ length: 12 }, (_, i) => i + 1)
    )
    // Dentro de cada PDF, sus números nuevos van seguidos.
    for (const l of res) {
      const [a, b] = l.convenios.map((f) => f.consecutivo)
      assert.equal(b, a + 1)
    }
    assert.equal(await ultimo(SEDE_A, 'EFECTIVO'), 12)
    assert.equal(await asignaciones(SEDE_A), 12)
  }).timeout(30000)

  test('concurrencia: el mismo grupo de convenios a la vez → mismos números y sin gastar de más', async ({
    assert,
  }) => {
    const mismos = [fila(1, 'C1 UNO'), fila(2, 'C2 DOS'), fila(3, 'C3 TRES')]
    const res = await Promise.all(
      Array.from({ length: 5 }, () => registrarEn(SEDE_A, { convenios: mismos }))
    )
    for (const l of res) assert.deepEqual(numeros(l), { 1: 1, 2: 2, 3: 3 })
    assert.equal(await ultimo(SEDE_A, 'EFECTIVO'), 3)
    assert.equal(await asignaciones(SEDE_A), 3)
  }).timeout(30000)

  test('si la transacción falla antes de guardar, no se gasta ningún número', async ({
    assert,
  }) => {
    await registrarEn(SEDE_A, { convenios: [fila(1, 'C1 UNO')] }) // 001
    await assert.rejects(() =>
      Database.transaction(async (trx) => {
        const r = await numerarFilas(trx, SEDE_A, 'EFECTIVO', 2026, P1, [
          fila(2, 'C2 DOS'),
          fila(3, 'C3 TRES'),
        ])
        assert.deepEqual(
          r.filas.map((f) => f.consecutivo),
          [2, 3]
        )
        throw new Error('falla simulada después de tomar los números')
      })
    )
    assert.equal(await ultimo(SEDE_A, 'EFECTIVO'), 1)
    const siguiente = await registrarEn(SEDE_A, {
      convenios: [fila(2, 'C2 DOS'), fila(3, 'C3 TRES')],
    })
    assert.deepEqual(numeros(siguiente), { 2: 2, 3: 3 })
  })

  test('índices únicos: ni número repetido en el año ni dos números para el mismo convenio y rango', async ({
    assert,
  }) => {
    await registrarEn(SEDE_A, { convenios: [fila(1, 'C1 UNO')] })
    const base = {
      sede_id: SEDE_A,
      tipo: 'EFECTIVO',
      anio: 2026,
      periodo_inicio: P1.periodoInicio,
      periodo_fin: P1.periodoFin,
    }
    const codigo = async (fn: () => Promise<unknown>) => {
      try {
        await fn()
        return ''
      } catch (e: any) {
        return e.code
      }
    }
    // sede: inserción directa en la sede ficticia del spec
    const mismoNumero = await codigo(() =>
      Database.table('liquidacion_convenio_numeros').insert({
        ...base,
        consecutivo: 1,
        convenio_id: 99,
      })
    )
    // sede: inserción directa en la sede ficticia del spec
    const mismoConvenio = await codigo(() =>
      Database.table('liquidacion_convenio_numeros').insert({
        ...base,
        consecutivo: 50,
        convenio_id: 1,
      })
    )
    // sede: el mismo número en otro año sí se permite
    const otroAnio = await codigo(() =>
      Database.table('liquidacion_convenio_numeros').insert({
        ...base,
        anio: 2027,
        consecutivo: 1,
        convenio_id: 99,
        periodo_inicio: '2027-01-01',
        periodo_fin: '2027-01-07',
      })
    )
    assert.equal(mismoNumero, 'ER_DUP_ENTRY')
    assert.equal(mismoConvenio, 'ER_DUP_ENTRY')
    assert.equal(otroAnio, '')
  })

  test('"todas" las sedes no puede generar (400) y no gasta números', async ({ assert }) => {
    let status = 0
    try {
      await conSede(SEDES, async () => await registrarListadoConvenio(datos()))
    } catch (e: any) {
      status = e.status
    }
    assert.equal(status, 400)
    assert.equal(await ultimo(SEDE_A, 'EFECTIVO'), 0)
    assert.equal(await asignaciones(SEDE_A), 0)
    const primero = await registrarEn(SEDE_A)
    assert.deepEqual(numeros(primero), { 1: 1 })
  })

  test('el listado se lee en su sede con los mismos números; otra sede no lo ve', async ({
    assert,
  }) => {
    const l = await registrarEn(SEDE_A, { convenios: [fila(1, 'C1 UNO'), fila(2, 'C2 DOS')] })
    const enSuSede = await conSede([SEDE_A], async () => LiquidacionConvenioListado.find(l.id))
    const enOtraSede = await conSede([SEDE_B], async () => LiquidacionConvenioListado.find(l.id))
    assert.deepEqual(enSuSede && numeros(enSuSede), { 1: 1, 2: 2 })
    assert.isNull(enOtraSede)
    assert.equal(await ultimo(SEDE_A, 'EFECTIVO'), 2)
  })
})
