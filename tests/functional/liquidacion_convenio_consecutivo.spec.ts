import { test } from '@japa/runner'
import Database from '@adonisjs/lucid/services/db'
import { DateTime } from 'luxon'
import LiquidacionConvenioListado, {
  type ListadoConvenioFila,
  type TipoListadoConvenio,
} from '#models/liquidacion_convenio_listado'
import {
  anioDeSerie,
  formatearConsecutivo,
  ListadoConvenioError,
  ordenarFilasListado,
  ordenarParaNumerar,
  registrarListadoConvenio,
  sincronizarPeriodo,
  tipoListadoDeMetodo,
  type FilaPeriodo,
  type ResultadoListadoConvenio,
} from '#services/consecutivo_listado_convenio_service'
import { conSede } from '#services/sede_scope'

// Consecutivo POR CONVENIO del "Listado de convenios" (Liquidación RTM):
// UNA serie por (sede, año) compartida por las tres listas, sin huecos.
// Período abierto (cola de la serie): compacta y agrega al final. Período
// cerrado: conserva sus números. Rangos que se cruzan: 409.
//
// Usa sedes ficticias (sin llaves foráneas en estas tablas) para no tocar
// los contadores de sedes reales; se borra todo lo de esas sedes.

const SEDE_A = 990_001
const SEDE_B = 990_002
const SEDES = [SEDE_A, SEDE_B]
const P1 = { periodoInicio: '2026-12-01', periodoFin: '2026-12-07' }
const P2 = { periodoInicio: '2026-12-08', periodoFin: '2026-12-14' }
const P3 = { periodoInicio: '2026-12-15', periodoFin: '2026-12-21' }
const AHORA = DateTime.fromISO('2026-12-10T10:00:00', { zone: 'America/Bogota' })

function fila(
  id: number,
  nombre: string,
  tipo: TipoListadoConvenio = 'EFECTIVO',
  asesor = 'ASESOR A',
  extra: Partial<ListadoConvenioFila> = {}
): FilaPeriodo {
  return {
    tipo,
    convenio_id: id,
    convenio_nombre: nombre,
    asesores: [asesor],
    direccion: 'CL 1 # 2-3',
    ruta: '2',
    sub_ruta: '2 . 1',
    numero_cuenta: null,
    metodo_pago: tipo,
    turnos: 1,
    placas: 1,
    valor: 10000,
    ...extra,
  }
}

/** n convenios de una lista, ids desde `desde`, nombres que ordenan por id. */
function varias(desde: number, n: number, tipo: TipoListadoConvenio): FilaPeriodo[] {
  return Array.from({ length: n }, (_, i) =>
    fila(desde + i, `${tipo} ${String(desde + i).padStart(5, '0')}`, tipo)
  )
}

interface Pedido {
  tipo?: TipoListadoConvenio
  periodo?: { periodoInicio: string; periodoFin: string }
  universo: FilaPeriodo[]
  /** Ids a imprimir; por omisión toda la lista `tipo` del universo. */
  ids?: number[]
  ahora?: DateTime
}

/** Genera un listado en la sede dada (como un request con esa sede activa). */
function generarEn(sede: number, p: Pedido): Promise<ResultadoListadoConvenio> {
  const tipo = p.tipo ?? 'EFECTIVO'
  const convenios = p.universo
    .filter((f) => f.tipo === tipo && (!p.ids || p.ids.includes(f.convenio_id)))
    .map(({ tipo: _t, ...f }) => f)
  return conSede([sede], async () =>
    registrarListadoConvenio({
      tipo,
      ...(p.periodo ?? P1),
      universo: p.universo,
      convenios,
      usuarioId: null,
      ahora: p.ahora ?? AHORA,
    })
  )
}

/** convenio_id → consecutivo, según la foto del listado. */
function numeros(l: LiquidacionConvenioListado): Record<number, number> {
  return Object.fromEntries(l.convenios.map((f) => [f.convenio_id, f.consecutivo]))
}

/** convenio_id → consecutivo vigente de un período (tabla de asignaciones). */
async function vigentes(
  sede: number,
  periodo = P1
): Promise<{ convenio_id: number; consecutivo: number; tipo: string }[]> {
  // sede: asignaciones de la sede ficticia del spec
  const rows = await Database.from('liquidacion_convenio_numeros')
    .where({
      sede_id: sede,
      periodo_inicio: periodo.periodoInicio,
      periodo_fin: periodo.periodoFin,
    })
    .orderBy('consecutivo')
    .select('convenio_id', 'consecutivo', 'tipo')
  return rows.map((r) => ({
    convenio_id: Number(r.convenio_id),
    consecutivo: Number(r.consecutivo),
    tipo: r.tipo,
  }))
}

/** [convenio_id, consecutivo, tipo] vigentes de un período, por número. */
async function triples(sede: number, periodo = P1) {
  const v = await vigentes(sede, periodo)
  return v.map((x) => [x.convenio_id, x.consecutivo, x.tipo])
}

/** [convenio_id, consecutivo] vigentes de un período, por número. */
async function pares(sede: number, periodo = P1) {
  const v = await vigentes(sede, periodo)
  return v.map((x) => [x.convenio_id, x.consecutivo])
}

/** convenio_id → consecutivo vigente de un período. */
async function mapaVigentes(sede: number, periodo = P1) {
  const v = await vigentes(sede, periodo)
  return new Map(v.map((x) => [x.convenio_id, x.consecutivo]))
}

/** Consecutivos vigentes de un período, ordenados. */
async function consecutivosDe(sede: number, periodo = P1) {
  const v = await vigentes(sede, periodo)
  return v.map((x) => x.consecutivo)
}

/** Todos los números del año en la sede, ordenados. */
async function serie(sede: number, anio = 2026): Promise<number[]> {
  // sede: asignaciones de la sede ficticia del spec
  const rows = await Database.from('liquidacion_convenio_numeros')
    .where({ sede_id: sede, anio })
    .orderBy('consecutivo')
    .select('consecutivo')
  return rows.map((r) => Number(r.consecutivo))
}

const de1a = (n: number) => Array.from({ length: n }, (_, i) => i + 1)

async function ultimo(sede: number, anio = 2026): Promise<number> {
  // sede: contador de la sede ficticia del spec
  const r = await Database.from('liquidacion_convenio_consecutivos')
    .where({ sede_id: sede, anio })
    .first()
  return r ? Number(r.ultimo) : 0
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

test.group('Listado de convenios · serie única por sede y año', (group) => {
  group.setup(limpiar)
  group.teardown(limpiar)
  group.each.setup(limpiar)
  group.each.timeout(60_000)

  test('formato con mínimo 3 dígitos y año de la serie en Bogotá', ({ assert }) => {
    assert.equal(formatearConsecutivo(1), '001')
    assert.equal(formatearConsecutivo(25), '025')
    assert.equal(formatearConsecutivo(1598), '1598')
    // 31/12 23:30 en Bogotá ya es 1 de enero en UTC: cuenta el año de Bogotá.
    assert.equal(anioDeSerie(DateTime.fromISO('2027-01-01T04:30:00Z')), 2026)
    assert.equal(anioDeSerie(DateTime.fromISO('2027-01-01T05:00:00Z')), 2027)
  })

  test('lista según metodo_pago: EFECTIVO, TRANSFERENCIA y el resto a OTROS', ({ assert }) => {
    assert.equal(tipoListadoDeMetodo(' efectivo '), 'EFECTIVO')
    assert.equal(tipoListadoDeMetodo('TRANSFERENCIA'), 'TRANSFERENCIA')
    assert.equal(tipoListadoDeMetodo(null), 'OTROS')
    assert.equal(tipoListadoDeMetodo('TARJETA'), 'OTROS')
  })

  test('orden de numeración: EFECTIVO (asesor, convenio), luego TRANSFERENCIA y OTROS (convenio)', ({
    assert,
  }) => {
    const filas = [
      fila(7, 'OMEGA', 'OTROS'),
      fila(5, 'BETA', 'TRANSFERENCIA'),
      fila(3, 'ZETA', 'EFECTIVO', 'BETO'),
      fila(6, 'ALFA', 'TRANSFERENCIA'),
      fila(2, 'ALFA', 'EFECTIVO', 'BETO'),
      fila(1, 'MEDIO', 'EFECTIVO', 'ANA'),
    ]
    assert.deepEqual(
      ordenarFilasListado(
        'EFECTIVO',
        filas.filter((f) => f.tipo === 'EFECTIVO')
      ).map((f) => f.convenio_id),
      [1, 2, 3]
    )
    assert.deepEqual(
      ordenarParaNumerar(filas).map((f) => f.convenio_id),
      [1, 2, 3, 6, 5, 7]
    )
  })

  test('serie única entre listas: un período se numera entero, sin huecos, y cada PDF imprime su lista', async ({
    assert,
  }) => {
    const u = [
      fila(30, 'C', 'EFECTIVO', 'BETO', { placas: 2, valor: 20000 }),
      fila(10, 'A', 'EFECTIVO', 'ANA', { placas: 3, valor: 30000 }),
      fila(40, 'T1', 'TRANSFERENCIA'),
      fila(50, 'O1', 'OTROS'),
      fila(20, 'B', 'EFECTIVO', 'ANA', { placas: 5, valor: 50000 }),
    ]
    const ef = await generarEn(SEDE_A, { universo: u })
    assert.equal(ef.estado, 'NUEVO')
    // ANA (A, B), BETO (C) → 1, 2, 3; luego T1 → 4 y O1 → 5.
    assert.deepEqual(
      ef.listado.convenios.map((f) => [f.convenio_id, f.consecutivo, f.anio]),
      [
        [10, 1, 2026],
        [20, 2, 2026],
        [30, 3, 2026],
      ]
    )
    assert.equal(ef.listado.cantidadConvenios, 3)
    assert.equal(ef.listado.totalPlacas, 10)
    assert.equal(ef.listado.total, 100000)
    assert.deepEqual(ef.listado.rangoConsecutivos, { desde: 1, hasta: 3 })
    assert.deepEqual(await triples(SEDE_A), [
      [10, 1, 'EFECTIVO'],
      [20, 2, 'EFECTIVO'],
      [30, 3, 'EFECTIVO'],
      [40, 4, 'TRANSFERENCIA'],
      [50, 5, 'OTROS'],
    ])
    // Otra lista del mismo período: usa los números ya dados, no gasta.
    const tr = await generarEn(SEDE_A, { tipo: 'TRANSFERENCIA', universo: u })
    const ot = await generarEn(SEDE_A, { tipo: 'OTROS', universo: u })
    assert.deepEqual(numeros(tr.listado), { 40: 4 })
    assert.deepEqual(numeros(ot.listado), { 50: 5 })
    assert.equal(tr.liberados + tr.corridos + ot.liberados + ot.corridos, 0)
    assert.deepEqual(await serie(SEDE_A), de1a(5))
    assert.equal(await ultimo(SEDE_A), 5)
  })

  test('23 convenios en efectivo → transferencia empieza en 24, aunque se genere primero', async ({
    assert,
  }) => {
    const u = [...varias(1000, 23, 'EFECTIVO'), ...varias(2000, 4, 'TRANSFERENCIA')]
    const tr = await generarEn(SEDE_A, { tipo: 'TRANSFERENCIA', universo: u })
    assert.deepEqual(
      tr.listado.convenios.map((f) => f.consecutivo),
      [24, 25, 26, 27]
    )
    const ef = await generarEn(SEDE_A, { universo: u })
    assert.deepEqual(
      ef.listado.convenios.map((f) => f.consecutivo),
      de1a(23)
    )
    assert.deepEqual(ef.listado.rangoConsecutivos, { desde: 1, hasta: 23 })
    assert.deepEqual(await serie(SEDE_A), de1a(27))
  })

  test('un convenio sale del período ($0): se libera su número y se compacta (133 → 132 sin huecos)', async ({
    assert,
  }) => {
    const u = [...varias(1000, 100, 'EFECTIVO'), ...varias(2000, 33, 'TRANSFERENCIA')]
    await generarEn(SEDE_A, { universo: u })
    assert.deepEqual(await serie(SEDE_A), de1a(133))
    const antes = await mapaVigentes(SEDE_A)
    assert.equal(antes.get(1036), 37)

    // El convenio 1036 (N.º 37) ya no tiene nada que cancelar.
    const sinEl = u.filter((f) => f.convenio_id !== 1036)
    const r = await generarEn(SEDE_A, { tipo: 'TRANSFERENCIA', universo: sinEl })
    assert.equal(r.estado, 'ABIERTO')
    assert.equal(r.liberados, 1)
    assert.equal(r.corridos, 96) // del 38 al 133 bajan uno
    const despues = await mapaVigentes(SEDE_A)
    assert.isFalse(despues.has(1036))
    assert.equal(despues.get(1035), 36) // los de antes no se mueven
    assert.equal(despues.get(1037), 37) // el 38 pasa a 37
    assert.equal(despues.get(2032), 132) // el 133 pasa a 132
    assert.deepEqual(await serie(SEDE_A), de1a(132))
    assert.equal(await ultimo(SEDE_A), 132)
    // El PDF de transferencia se imprime con los números vigentes.
    assert.deepEqual(r.listado.rangoConsecutivos, { desde: 100, hasta: 132 })
  })

  test('un convenio pasa de TRANSFERENCIA a EFECTIVO: libera su número, se compacta y entra al final', async ({
    assert,
  }) => {
    const u = [...varias(1000, 100, 'EFECTIVO'), ...varias(2000, 33, 'TRANSFERENCIA')]
    await generarEn(SEDE_A, { universo: u })
    // 2005 era el N.º 106 (transferencia). Ahora es de efectivo.
    const movido = u.map((f) => (f.convenio_id === 2005 ? { ...f, tipo: 'EFECTIVO' as const } : f))
    const r = await generarEn(SEDE_A, { universo: movido })
    assert.equal(r.liberados, 1)
    assert.equal(r.corridos, 27) // del 107 al 133
    const v = await vigentes(SEDE_A)
    // Los 132 que siguen en su lista: 1..132 sin huecos, en su orden de antes.
    assert.deepEqual(
      v.filter((x) => x.convenio_id !== 2005).map((x) => x.consecutivo),
      de1a(132)
    )
    assert.equal(v.find((x) => x.convenio_id === 2006)!.consecutivo, 106)
    // El movido entra como nuevo, al final, con su lista nueva.
    assert.deepEqual(
      v.find((x) => x.convenio_id === 2005),
      {
        convenio_id: 2005,
        consecutivo: 133,
        tipo: 'EFECTIVO',
      }
    )
    assert.equal(numeros(r.listado)[2005], 133)
    assert.deepEqual(await serie(SEDE_A), de1a(133))
  })

  test('convenio nuevo en un período ya numerado: va al final sin mover a los demás', async ({
    assert,
  }) => {
    const u = [fila(1, 'A'), fila(2, 'B'), fila(3, 'T', 'TRANSFERENCIA')]
    await generarEn(SEDE_A, { universo: u })
    // Nuevo de efectivo con nombre que iría primero: igual va al final.
    const r = await generarEn(SEDE_A, { universo: [...u, fila(9, 'AAA PRIMERO')] })
    assert.equal(r.liberados + r.corridos, 0)
    assert.deepEqual(numeros(r.listado), { 1: 1, 2: 2, 9: 4 })
    // La foto va por número: el nuevo al final.
    assert.deepEqual(
      r.listado.convenios.map((f) => f.convenio_id),
      [1, 2, 9]
    )
    assert.deepEqual(await pares(SEDE_A), [
      [1, 1],
      [2, 2],
      [3, 3],
      [9, 4],
    ])
  })

  test('períodos distintos continúan la serie; un rango que se cruza → 409 sin tocar nada', async ({
    assert,
  }) => {
    await generarEn(SEDE_A, { universo: [fila(1, 'A'), fila(2, 'T', 'TRANSFERENCIA')] })
    const p2 = await generarEn(SEDE_A, {
      periodo: P2,
      universo: [fila(1, 'A'), fila(3, 'O', 'OTROS')],
    })
    assert.equal(p2.estado, 'NUEVO')
    assert.deepEqual(numeros(p2.listado), { 1: 3 })
    assert.deepEqual(await serie(SEDE_A), de1a(4))

    let error: unknown = null
    try {
      await generarEn(SEDE_A, {
        periodo: { periodoInicio: '2026-12-05', periodoFin: '2026-12-31' },
        universo: [fila(1, 'A')],
      })
    } catch (e) {
      error = e
    }
    assert.instanceOf(error, ListadoConvenioError)
    assert.equal((error as ListadoConvenioError).status, 409)
    assert.equal((error as ListadoConvenioError).code, 'PERIODO_SE_CRUZA')
    assert.deepEqual(await serie(SEDE_A), de1a(4))
    assert.equal(await ultimo(SEDE_A), 4)
  })

  test('período anterior congelado: conserva sus números, no compacta y no numera nuevos (se avisa)', async ({
    assert,
  }) => {
    const u1 = [fila(1, 'A'), fila(2, 'B'), fila(3, 'T', 'TRANSFERENCIA')]
    await generarEn(SEDE_A, { universo: u1 })
    await generarEn(SEDE_A, { periodo: P2, universo: [fila(1, 'A'), fila(4, 'D')] }) // 4, 5

    // P1 otra vez: el 2 quedó en $0, el 3 cambió a efectivo y llega uno nuevo.
    const u1b = [fila(1, 'A'), fila(3, 'T', 'EFECTIVO'), fila(8, 'NUEVO')]
    const r = await generarEn(SEDE_A, { universo: u1b })
    assert.equal(r.estado, 'CERRADO')
    assert.equal(r.liberados + r.corridos, 0)
    assert.deepEqual(r.sinNumero, [8])
    // Imprime con los números de siempre (el 3 con el suyo, aunque cambió de lista).
    assert.deepEqual(numeros(r.listado), { 1: 1, 3: 3 })
    assert.deepEqual(await serie(SEDE_A), de1a(5))
    assert.equal(await ultimo(SEDE_A), 5)

    // Si ninguno de los pedidos tiene número: 422 y nada guardado.
    const antes = await LiquidacionConvenioListado.querySinSede().where('sede_id', SEDE_A)
    let error: unknown = null
    try {
      await generarEn(SEDE_A, { universo: u1b, ids: [8] })
    } catch (e) {
      error = e
    }
    assert.equal((error as ListadoConvenioError).code, 'PERIODO_CERRADO_SIN_NUMERO')
    const despues = await LiquidacionConvenioListado.querySinSede().where('sede_id', SEDE_A)
    assert.equal(despues.length, antes.length)

    // El período abierto (P2) sí se renumera.
    const p2 = await generarEn(SEDE_A, { periodo: P2, universo: [fila(4, 'D')] })
    assert.equal(p2.estado, 'ABIERTO')
    assert.deepEqual(numeros(p2.listado), { 4: 4 })
    assert.deepEqual(await serie(SEDE_A), de1a(4))
  })

  test('la serie vuelve a 001 el 1 de enero; un período de diciembre regenerado en enero conserva su año', async ({
    assert,
  }) => {
    const dic = await generarEn(SEDE_A, {
      ahora: DateTime.fromISO('2026-12-31T23:00:00', { zone: 'America/Bogota' }),
      universo: [fila(1, 'A'), fila(2, 'B')],
    })
    const ene = await generarEn(SEDE_A, {
      ahora: DateTime.fromISO('2027-01-01T08:00:00', { zone: 'America/Bogota' }),
      periodo: { periodoInicio: '2026-12-22', periodoFin: '2026-12-31' },
      universo: [fila(1, 'A')],
    })
    assert.deepEqual(numeros(dic.listado), { 1: 1, 2: 2 })
    assert.isTrue(dic.listado.convenios.every((f) => f.anio === 2026))
    assert.deepEqual(
      ene.listado.convenios.map((f) => [f.consecutivo, f.anio]),
      [[1, 2027]]
    )
    assert.equal(await ultimo(SEDE_A, 2026), 2)
    assert.equal(await ultimo(SEDE_A, 2027), 1)

    // P1 en enero: sigue en la serie de 2026 (y es su último período: abierto).
    const re = await generarEn(SEDE_A, {
      ahora: DateTime.fromISO('2027-01-02T08:00:00', { zone: 'America/Bogota' }),
      universo: [fila(1, 'A'), fila(2, 'B'), fila(3, 'C')],
    })
    assert.equal(re.estado, 'ABIERTO')
    assert.deepEqual(
      re.listado.convenios.map((f) => [f.convenio_id, f.consecutivo, f.anio]),
      [
        [1, 1, 2026],
        [2, 2, 2026],
        [3, 3, 2026],
      ]
    )
    assert.deepEqual(await serie(SEDE_A, 2026), de1a(3))
    assert.deepEqual(await serie(SEDE_A, 2027), [1])
  })

  test('independiente por sede', async ({ assert }) => {
    const a = await generarEn(SEDE_A, { universo: [fila(1, 'A'), fila(2, 'B')] })
    const b = await generarEn(SEDE_B, { universo: [fila(9, 'Z')] })
    assert.deepEqual(numeros(a.listado), { 1: 1, 2: 2 })
    assert.deepEqual(numeros(b.listado), { 9: 1 })
  })

  test('concurrencia: dos usuarios a la vez (listas y períodos distintos) → sin duplicados ni huecos', async ({
    assert,
  }) => {
    const u1 = [...varias(1000, 10, 'EFECTIVO'), ...varias(2000, 5, 'TRANSFERENCIA')]
    const u2 = [...varias(3000, 7, 'EFECTIVO'), ...varias(4000, 3, 'OTROS')]
    const res = await Promise.all([
      generarEn(SEDE_A, { universo: u1 }),
      generarEn(SEDE_A, { tipo: 'TRANSFERENCIA', universo: u1 }),
      generarEn(SEDE_A, { periodo: P2, tipo: 'OTROS', universo: u2 }),
      generarEn(SEDE_A, { periodo: P2, universo: u2 }),
      generarEn(SEDE_A, { universo: u1 }),
    ])
    assert.deepEqual(await serie(SEDE_A), de1a(25))
    assert.equal(await ultimo(SEDE_A), 25)
    // Las dos impresiones de efectivo de P1 tienen los mismos números.
    assert.deepEqual(numeros(res[0].listado), numeros(res[4].listado))
    // Cada período ocupa un bloque seguido de la serie.
    const p1 = await consecutivosDe(SEDE_A, P1)
    const p2 = await consecutivosDe(SEDE_A, P2)
    assert.equal(p1[p1.length - 1] - p1[0] + 1, 15)
    assert.equal(p2[p2.length - 1] - p2[0] + 1, 10)
  }).timeout(60_000)

  test('si la transacción falla antes de guardar, no se toca la numeración', async ({ assert }) => {
    const u = [fila(1, 'A'), fila(2, 'B'), fila(3, 'C')]
    await generarEn(SEDE_A, { universo: u })
    await assert.rejects(() =>
      Database.transaction(async (trx) => {
        // Saca el 1 (compacta) y agrega el 4, y luego falla.
        const r = await sincronizarPeriodo(
          trx,
          SEDE_A,
          P1,
          [fila(2, 'B'), fila(3, 'C'), fila(4, 'D')],
          2026
        )
        assert.equal(r.liberados, 1)
        throw new Error('falla simulada después de renumerar')
      })
    )
    assert.deepEqual(await pares(SEDE_A), [
      [1, 1],
      [2, 2],
      [3, 3],
    ])
    assert.equal(await ultimo(SEDE_A), 3)
  })

  test('índices únicos: ni número repetido en el año (aunque sea otra lista) ni dos números por convenio y rango', async ({
    assert,
  }) => {
    await generarEn(SEDE_A, { universo: [fila(1, 'A')] })
    const base = {
      sede_id: SEDE_A,
      anio: 2026,
      periodo_inicio: P3.periodoInicio,
      periodo_fin: P3.periodoFin,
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
    const mismoNumeroOtraLista = await codigo(() =>
      Database.table('liquidacion_convenio_numeros').insert({
        ...base,
        tipo: 'TRANSFERENCIA',
        consecutivo: 1,
        convenio_id: 99,
      })
    )
    // sede: inserción directa en la sede ficticia del spec
    const mismoConvenioOtraLista = await codigo(() =>
      Database.table('liquidacion_convenio_numeros').insert({
        ...base,
        ...P1Columnas(),
        tipo: 'OTROS',
        consecutivo: 50,
        convenio_id: 1,
      })
    )
    // sede: el mismo número en otro año sí se permite
    const otroAnio = await codigo(() =>
      Database.table('liquidacion_convenio_numeros').insert({
        ...base,
        tipo: 'EFECTIVO',
        anio: 2027,
        consecutivo: 1,
        convenio_id: 99,
      })
    )
    assert.equal(mismoNumeroOtraLista, 'ER_DUP_ENTRY')
    assert.equal(mismoConvenioOtraLista, 'ER_DUP_ENTRY')
    assert.equal(otroAnio, '')
  })

  test('"todas" las sedes no puede generar (400) y no toca la numeración', async ({ assert }) => {
    let status = 0
    try {
      await conSede(SEDES, async () =>
        registrarListadoConvenio({
          tipo: 'EFECTIVO',
          ...P1,
          universo: [fila(1, 'A')],
          convenios: [fila(1, 'A')],
          usuarioId: null,
          ahora: AHORA,
        })
      )
    } catch (e: any) {
      status = e.status
    }
    assert.equal(status, 400)
    assert.equal(await ultimo(SEDE_A), 0)
    assert.deepEqual(await serie(SEDE_A), [])
  })

  test('el listado se lee en su sede con los mismos números; otra sede no lo ve', async ({
    assert,
  }) => {
    const { listado: l } = await generarEn(SEDE_A, { universo: [fila(1, 'A'), fila(2, 'B')] })
    const enSuSede = await conSede([SEDE_A], async () => LiquidacionConvenioListado.find(l.id))
    const enOtraSede = await conSede([SEDE_B], async () => LiquidacionConvenioListado.find(l.id))
    assert.deepEqual(enSuSede && numeros(enSuSede), { 1: 1, 2: 2 })
    assert.isNull(enOtraSede)
  })
})

/** Columnas de período de P1 (para insertar a mano). */
function P1Columnas() {
  return { periodo_inicio: P1.periodoInicio, periodo_fin: P1.periodoFin }
}
