import { test } from '@japa/runner'
import {
  analizarIds,
  armarGruposIds,
  claveGrupo,
  evaluarListaCompleta,
  normalizarIds,
  type GrupoIds,
} from '#services/liquidacion_desglose_ids_service'

// Ids de comisión de Liquidación RTM sin GROUP_CONCAT (que MySQL cortaba en
// 1024 bytes: ~205 ids de 4 dígitos). Funciones puras: agrupado, parseo y
// verificación de lista completa para pagar.

const rango = (desde: number, n: number) => Array.from({ length: n }, (_, i) => desde + i)

test.group('Liquidación RTM · ids por grupo (sin GROUP_CONCAT)', () => {
  test('ids de 5 y 6 dígitos: llegan todos, enteros y en orden', ({ assert }) => {
    for (const desde of [10_000, 100_000]) {
      const ids = rango(desde, 400)
      const filas = [...ids].reverse().map((id) => ({
        id,
        estado: id % 2 ? 'PENDIENTE' : 'PAGADA',
        asesor_id: 7,
        asesor_nombre: 'ASESOR',
      }))
      const g = armarGruposIds('comerciales', filas).get('7')!
      assert.deepEqual(g.ids, ids)
      assert.deepEqual(
        g.pagables,
        ids.filter((id) => id % 2)
      )
      // El texto que antes salía de GROUP_CONCAT pasaba de 1024 bytes.
      assert.isAbove(ids.join(',').length, 1024)
    }
  })

  test('pagables: solo PENDIENTE y APROBADA', ({ assert }) => {
    const estados = ['PENDIENTE', 'APROBADA', 'PAGADA', 'ANULADA']
    const filas = estados.map((estado, i) => ({ id: 100 + i, estado, asesor_id: 1 }))
    const g = armarGruposIds('comerciales', filas).get('1')!
    assert.deepEqual(g.ids, [100, 101, 102, 103])
    assert.deepEqual(g.pagables, [100, 101])
  })

  test('agrupa por la misma clave que el GROUP BY de cada sección y quita repetidos', ({
    assert,
  }) => {
    const filas = [
      { id: 1, estado: 'PENDIENTE', asesor_id: 5, convenio_id: 9, convenio_nombre: 'CV' },
      { id: 2, estado: 'PENDIENTE', asesor_id: 5, convenio_id: null },
      { id: 1, estado: 'PENDIENTE', asesor_id: 5, convenio_id: 9, convenio_nombre: 'CV' },
    ]
    const ac = armarGruposIds('asesoresConvenio', filas)
    assert.deepEqual([...ac.keys()].sort(), ['5|', '5|9'])
    assert.deepEqual(ac.get('5|9')!.ids, [1])
    assert.equal(claveGrupo('convenios', { asesor_id: 5, convenio_id: 9 }), '9|5')
    assert.equal(armarGruposIds('convenios', filas.slice(0, 1)).get('9|5')!.nombre, 'CV')
  })
})

test.group('Liquidación RTM · parseo de ids', () => {
  test('acepta arreglo o texto; descarta vacíos, decimales, letras, negativos y repetidos', ({
    assert,
  }) => {
    assert.deepEqual(normalizarIds('12345,123456,12345,'), [12345, 123456])
    assert.deepEqual(normalizarIds([3, '4', ' 5 ', 3]), [3, 4, 5])
    const r = analizarIds(['1.5', '12a', '', 0, -3, 2.5, 2 ** 60, '99999999999999999999', ' 7 '])
    assert.deepEqual(r.ids, [7])
    assert.lengthOf(r.invalidos, 7)
    assert.deepEqual(normalizarIds(null), [])
    assert.deepEqual(normalizarIds(''), [])
  })

  test('un número partido no se reconoce como id válido', ({ assert }) => {
    // "10345" cortado a "103" sí es numérico: por eso los ids ya no viajan
    // en un GROUP_CONCAT. Lo que no es un entero completo se rechaza.
    assert.deepEqual(analizarIds('10345,10346,103 4').ids, [10345, 10346])
    assert.deepEqual(analizarIds('10345,10346,103 4').invalidos, ['103 4'])
  })
})

test.group('Liquidación RTM · lista completa para pagar', () => {
  const grupo = (nombre: string, pagables: number[]): GrupoIds => ({
    nombre,
    ids: pagables,
    pagables,
  })
  const comercial = grupo('COMERCIAL C', [1, 2, 3, 4])
  const convenioDeC = grupo('CONVENIO CC', [3, 4])
  const otro = grupo('OTRO', [10, 11])
  const grupos = [
    { seccion: 'comerciales' as const, grupo: comercial },
    { seccion: 'convenios' as const, grupo: convenioDeC },
    { seccion: 'comerciales' as const, grupo: otro },
  ]

  test('fila completa o unión de filas completas → ok', ({ assert }) => {
    assert.isTrue(evaluarListaCompleta([1, 2, 3, 4], grupos).ok)
    assert.isTrue(evaluarListaCompleta([3, 4], grupos).ok) // solo la fila Convenios
    assert.isTrue(evaluarListaCompleta([1, 2, 3, 4, 10, 11], grupos).ok)
  })

  test('lista cortada → no ok, con recibidos/esperados y faltantes', ({ assert }) => {
    const r = evaluarListaCompleta([1, 2, 3], grupos)
    assert.isFalse(r.ok)
    const c = r.incompletos.find((i) => i.nombre === 'COMERCIAL C')!
    assert.equal(c.esperados, 4)
    assert.equal(c.recibidos, 3)
    assert.deepEqual(c.faltantes, [4])
  })

  test('id que no está por pagar en el período → fuera de grupo', ({ assert }) => {
    const r = evaluarListaCompleta([10, 11, 999], grupos)
    assert.isFalse(r.ok)
    assert.deepEqual(r.fueraDeGrupo, [999])
  })
})
