import { test } from '@japa/runner'
import { DateTime } from 'luxon'
import ExcelJS from 'exceljs'
import Database from '@adonisjs/lucid/services/db'
import Usuario from '#models/usuario'
import TurnoRtm from '#models/turno_rtm'

// Liquidación RTM: los ids de comisión de cada fila llegan COMPLETOS.
// Antes salían de GROUP_CONCAT y MySQL los cortaba en 1024 bytes (~205 ids
// de 4 dígitos por asesor): el Excel de placas, el detalle y "Pagar por
// sección" trabajaban con una lista parcial.
//
// Siembra en Ibagué, agosto de 2031 (fuera de datos reales):
//  - comercial A: 310 comisiones con turno y dateo (placas LQ0001…), estados
//    mezclados (pagables = PENDIENTE/APROBADA);
//  - asesor convenio B con su convenio: 6 comisiones;
//  - comercial C con convenio CC: 4 comisiones (fila en Comerciales y en Convenios).
// Limpieza completa (comisiones, liquidaciones, dateos, turnos, convenios,
// asesores y usuarios de prueba).

const SEDE = 1
const DIA = '2031-08-12'
const RANGO = { fecha_inicio: '2031-08-01', fecha_fin: '2031-08-31' }
const MARCA = 'test.lqids.'
const PREFIJO_AGENTE = 'TEST LQIDS'
const PREFIJO_CONVENIO = 'TEST LQIDS CONVENIO'
const N_A = 310
const placaDe = (i: number) => `LQ${String(i).padStart(4, '0')}`
const estadoDe = (i: number) =>
  i % 10 === 0 ? 'PAGADA' : i % 10 === 1 ? 'ANULADA' : i % 10 === 2 ? 'APROBADA' : 'PENDIENTE'

async function limpiar() {
  const ags = await Database.from('agentes_captacions')
    .where('nombre', 'like', `${PREFIJO_AGENTE}%`)
    .select('id')
  const agIds = ags.map((a: any) => a.id)
  if (agIds.length) {
    const cs = await Database.from('comisiones').whereIn('asesor_id', agIds).select('id')
    const cIds = cs.map((c: any) => c.id)
    if (cIds.length) {
      const liqs = await Database.from('liquidacion_detalle')
        .whereIn('comision_id', cIds)
        .distinct('liquidacion_id')
      const liqIds = liqs.map((l: any) => l.liquidacion_id)
      await Database.from('liquidacion_detalle').whereIn('comision_id', cIds).delete()
      if (liqIds.length) await Database.from('liquidaciones').whereIn('id', liqIds).delete()
      await Database.from('comisiones').whereIn('id', cIds).delete()
    }
  }
  await Database.from('captacion_dateos')
    .where('placa', 'like', 'LQ%')
    .whereRaw('CHAR_LENGTH(placa) = 6')
    .where('sede_id', SEDE)
    .whereIn('consumido_turno_id', Database.from('turnos_rtms').where('fecha', DIA).select('id'))
    .delete()
  await Database.from('turnos_rtms')
    .where('fecha', DIA)
    .where('sede_id', SEDE)
    .where('turno_codigo', 'like', 'LQIDS-%')
    .delete()
  await Database.from('convenios').where('nombre', 'like', `${PREFIJO_CONVENIO}%`).delete()
  if (agIds.length) await Database.from('agentes_captacions').whereIn('id', agIds).delete()
  const us = await Database.from('usuarios').where('correo', 'like', `${MARCA}%`).select('id')
  const ids = us.map((u: any) => u.id)
  if (ids.length) {
    await Database.from('auth_access_tokens').whereIn('tokenable_id', ids).delete()
    await Database.from('usuario_preferencia_modulo').whereIn('usuario_id', ids).delete()
    await Database.from('usuarios').whereIn('id', ids).delete()
  }
}

test.group('Liquidación RTM · ids completos por fila (sin GROUP_CONCAT)', (group) => {
  group.each.timeout(180_000)

  let token = ''
  let usuarioId = 0
  let asesorA = 0
  let asesorB = 0
  let asesorC = 0
  let convenioB = 0
  let convenioCC = 0
  const auth = () => ({ Authorization: `Bearer ${token}` })
  const base = () => `http://${process.env.HOST}:${process.env.PORT}/api`

  async function agente(nombre: string, tipo: string) {
    const [id] = await Database.table('agentes_captacions').insert({
      nombre: `${PREFIJO_AGENTE} ${nombre} ${Date.now()}`,
      tipo,
      activo: true,
      sede_id: SEDE,
    })
    return id as number
  }

  async function convenio(nombre: string, asesorConvenioId: number | null) {
    const [id] = await Database.table('convenios').insert({
      sede_id: SEDE,
      tipo: 'PERSONA',
      nombre: `${PREFIJO_CONVENIO} ${nombre} ${Date.now()}`,
      activo: true,
      estado: 'ACTIVO',
      asesor_convenio_id: asesorConvenioId,
    })
    return id as number
  }

  async function comision(o: {
    asesorId: number
    convenioId?: number | null
    estado: string
    dateoId?: number | null
    monto?: number
  }) {
    const monto = o.monto ?? 1000
    const [id] = await Database.table('comisiones').insert({
      sede_id: SEDE,
      captacion_dateo_id: o.dateoId ?? null,
      asesor_id: o.asesorId,
      convenio_id: o.convenioId ?? null,
      tipo_servicio: 'RTM',
      tipo_vehiculo: 'VEHICULO',
      base: 0,
      porcentaje: 0,
      monto,
      monto_asesor: monto,
      monto_convenio: o.convenioId ? 500 : 0,
      estado: o.estado,
      es_config: false,
      fecha_calculo: `${DIA} 10:00:00`,
      created_at: `${DIA} 10:00:00`,
      updated_at: `${DIA} 10:00:00`,
    })
    return id as number
  }

  async function liquidacion() {
    const r = await fetch(
      `${base()}/reportes-admin/liquidacion-rtm?${new URLSearchParams(RANGO).toString()}`,
      { headers: auth() }
    )
    if (r.status !== 200) throw new Error(`liquidacion-rtm ${r.status}: ${await r.text()}`)
    return (await r.json()) as any
  }

  async function pagar(ids: unknown[], origen = 'MODAL_LIQUIDAR') {
    const r = await fetch(`${base()}/comisiones/pagar-masivo`, {
      method: 'POST',
      headers: { ...auth(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids, accion: 'PAGAR', origen, ...RANGO }),
    })
    return { status: r.status, body: (await r.json()) as any }
  }

  const idsDeDb = async (asesorId: number, soloPagables = false) => {
    const q = Database.from('comisiones').where('asesor_id', asesorId).orderBy('id')
    if (soloPagables) q.whereIn('estado', ['PENDIENTE', 'APROBADA'])
    const filas = await q.select('id')
    return filas.map((r: any) => Number(r.id))
  }

  group.setup(async () => {
    await limpiar()
    const rol = await Database.from('roles').where('nombre', 'CONTABILIDAD').first()
    const u = await Usuario.create({
      nombres: 'TEST',
      apellidos: 'LQIDS CONTABILIDAD',
      correo: `${MARCA}${Date.now()}@test.local`,
      password: 'Test1234!Aa',
      rolId: rol.id,
      sedeId: SEDE,
    } as any)
    usuarioId = u.id
    const accessToken = await Usuario.accessTokens.create(u)
    token = accessToken.value!.release()

    const rtm = await Database.from('servicios').where('codigo_servicio', 'RTM').first()
    asesorA = await agente('COMERCIAL A', 'ASESOR_COMERCIAL')
    asesorB = await agente('CONVENIO B', 'ASESOR_CONVENIO')
    asesorC = await agente('COMERCIAL C', 'ASESOR_COMERCIAL')
    convenioB = await convenio('B', asesorB)
    convenioCC = await convenio('CC', null)

    for (let i = 1; i <= N_A; i++) {
      const placa = placaDe(i)
      const t = await TurnoRtm.create({
        sedeId: SEDE,
        funcionarioId: usuarioId,
        servicioId: rtm.id,
        fecha: DateTime.fromISO(`${DIA}T09:00:00`, { zone: 'America/Bogota' }),
        horaIngreso: '08:00',
        horaSalida: '09:00:00',
        tieneFacturacion: true,
        turnoNumero: -(7_700_000 + i),
        turnoNumeroServicio: -(7_700_000 + i),
        turnoCodigo: `LQIDS-${placa}-${Date.now()}`,
        placa,
        tipoVehiculo: 'Liviano Particular',
        estado: 'finalizado',
      } as any)
      const [dateoId] = await Database.table('captacion_dateos').insert({
        sede_id: SEDE,
        canal: 'ASESOR_COMERCIAL',
        origen: 'UI',
        placa,
        agente_id: asesorA,
        servicio_id: rtm.id,
        resultado: 'EXITOSO',
        consumido_turno_id: t.id,
      })
      await comision({ asesorId: asesorA, estado: estadoDe(i), dateoId })
    }
    for (let i = 0; i < 6; i++) {
      await comision({ asesorId: asesorB, convenioId: convenioB, estado: 'PENDIENTE' })
    }
    for (let i = 0; i < 4; i++) {
      await comision({ asesorId: asesorC, convenioId: convenioCC, estado: 'PENDIENTE' })
    }
  })
  group.teardown(limpiar)

  test('más de 300 comisiones: comision_ids trae todas y comision_ids_pagables solo PENDIENTE/APROBADA', async ({
    assert,
  }) => {
    const data = await liquidacion()
    const filaA = data.comerciales.find((r: any) => r.asesor_id === asesorA)
    assert.exists(filaA)
    assert.equal(filaA.cantidad_vehiculos, N_A)
    assert.deepEqual(filaA.comision_ids, await idsDeDb(asesorA))
    assert.lengthOf(filaA.comision_ids, N_A)

    const pagables = await idsDeDb(asesorA, true)
    assert.isAbove(pagables.length, 205) // por encima del corte viejo
    assert.deepEqual(filaA.comision_ids_pagables, pagables)
    const estados = await Database.from('comisiones')
      .whereIn('id', filaA.comision_ids_pagables)
      .distinct('estado')
    assert.sameMembers(
      estados.map((e: any) => e.estado),
      ['PENDIENTE', 'APROBADA']
    )
  })

  test('en cada fila de las 3 secciones, ids = cantidad_vehiculos', async ({ assert }) => {
    const data = await liquidacion()
    for (const seccion of ['comerciales', 'asesores_convenio', 'convenios']) {
      for (const fila of data[seccion]) {
        assert.lengthOf(
          fila.comision_ids,
          fila.cantidad_vehiculos,
          `${seccion}: ${fila.asesor_nombre ?? fila.convenio_nombre}`
        )
        assert.equal(new Set(fila.comision_ids).size, fila.comision_ids.length)
        assert.includeMembers(fila.comision_ids, fila.comision_ids_pagables)
      }
    }
    const filaB = data.asesores_convenio.find((r: any) => r.asesor_id === asesorB)
    assert.lengthOf(filaB.comision_ids, 6)
    const filaC = data.comerciales.find((r: any) => r.asesor_id === asesorC)
    assert.lengthOf(filaC.comision_ids, 4)
    const filaCC = data.convenios.find((r: any) => r.convenio_id === convenioCC)
    assert.lengthOf(filaCC.comision_ids, 4)
    assert.deepEqual(filaCC.comision_ids, filaC.comision_ids)
  })

  test('el Excel de placas trae todas las placas del grupo', async ({ assert }) => {
    const data = await liquidacion()
    const filaA = data.comerciales.find((r: any) => r.asesor_id === asesorA)
    const r = await fetch(`${base()}/reportes-admin/liquidacion-rtm/exportar-placas`, {
      method: 'POST',
      headers: { ...auth(), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...RANGO,
        secciones: { comerciales: [{ nombre: 'GRUPO A', comision_ids: filaA.comision_ids }] },
      }),
    })
    assert.equal(r.status, 200)
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load((await r.arrayBuffer()) as any)
    const placas = new Set<string>()
    for (const ws of wb.worksheets) {
      ws.eachRow((row) => {
        const v = String(row.getCell(1).value ?? '')
        if (/^LQ\d{4}$/.test(v)) placas.add(v)
      })
    }
    assert.equal(placas.size, N_A)
    assert.isTrue(placas.has(placaDe(1)))
    assert.isTrue(placas.has(placaDe(N_A)))
  })

  test('pagarMasivo rechaza la lista cortada desde Liquidar y no paga nada', async ({ assert }) => {
    const pagables = await idsDeDb(asesorA, true)
    const cortada = pagables.slice(0, 205)
    const { status, body } = await pagar(cortada)
    assert.equal(status, 409)
    assert.equal(body.code, 'LISTA_PARCIAL_LIQUIDACION')
    const g = body.incompletos.find((i: any) => i.seccion === 'comerciales')
    assert.equal(g.recibidos, 205)
    assert.equal(g.esperados, pagables.length)
    assert.deepEqual(await idsDeDb(asesorA, true), pagables) // nada cambió de estado
  })

  test('pagarMasivo rechaza ids ya pagados o inválidos sin pagar el resto', async ({ assert }) => {
    const [pendiente] = await idsDeDb(asesorC, true)
    const filaPagada = await Database.from('comisiones')
      .where('asesor_id', asesorA)
      .where('estado', 'PAGADA')
      .first()
    const pagada = filaPagada.id
    const r1 = await pagar([pendiente, pagada], 'TABLA_GENERAL')
    assert.equal(r1.status, 409)
    assert.equal(r1.body.code, 'COMISIONES_NO_PAGABLES')
    assert.deepEqual(r1.body.ids, [Number(pagada)])

    const r2 = await pagar([pendiente, '12a', 1.5], 'TABLA_GENERAL')
    assert.equal(r2.status, 400)
    assert.equal(r2.body.code, 'IDS_INVALIDOS')

    const estado = await Database.from('comisiones').where('id', pendiente).first()
    assert.equal(estado.estado, 'PENDIENTE')
  })

  test('pagarMasivo acepta filas completas: Convenios sola y Comerciales con más de 205', async ({
    assert,
  }) => {
    const data = await liquidacion()
    const filaCC = data.convenios.find((r: any) => r.convenio_id === convenioCC)
    const r1 = await pagar(filaCC.comision_ids_pagables)
    assert.equal(r1.status, 200, JSON.stringify(r1.body))
    assert.equal(r1.body.actualizadas, 4)

    const filaA = data.comerciales.find((r: any) => r.asesor_id === asesorA)
    const r2 = await pagar(filaA.comision_ids_pagables)
    assert.equal(r2.status, 200, JSON.stringify(r2.body))
    assert.equal(r2.body.actualizadas, filaA.comision_ids_pagables.length)
    assert.lengthOf(await idsDeDb(asesorA, true), 0)
  })
})
