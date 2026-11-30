import { test } from '@japa/runner'
import { DateTime } from 'luxon'
import Database from '@adonisjs/lucid/services/db'
import Usuario from '#models/usuario'
import AgenteCaptacion from '#models/agente_captacion'
import TurnoRtm from '#models/turno_rtm'
import { columnaOrigenDateo } from '#services/telemercadeo_origen_service'

// Súper Informe → sección 9 "Telemercadeo". Siembra gestiones, dateos y
// turnos en junio 2033 (rango sin datos reales) en las sedes Ibagué (1) y
// Bogotá (2) (la sede PRUEBAS QA está inactiva: no se elige por cabecera ni entra en "todas"), y comprueba por HTTP: conteos y tasas, sede activa y "todas",
// rango vacío ("sin datos", tasas null), rango > 2 años (no disponible),
// roles del Súper Informe y PDF. El caso clave: la sección coincide
// exactamente con GET /api/telemercadeo/resumen para el mismo rango y sede.
// Placas QSI1xx (fuera de TST900–999), usuarios "TEST QSI". Limpieza completa.

const IBAGUE = 1
const BOGOTA = 2
const ROL = { SUPER_ADMIN: 9, GERENCIA: 10, COMERCIAL: 11, CONTABILIDAD: 12 }
const ORIGEN = { RECURRENCIA: 1, GOOGLE_ADS: 2, REDES: 3 }
const SERVICIO_RTM = 1
const DESDE = '2033-06-10'
const HASTA = '2033-06-12'

async function limpiar() {
  await Database.from('telemercadeo_gestiones').where('placa', 'like', 'QSI1%').delete()
  await Database.from('telemercadeo_ciclos').where('placa', 'like', 'QSI1%').delete()
  await Database.from('captacion_dateos').where('placa', 'like', 'QSI1%').delete()
  await Database.from('turnos_rtms').where('placa', 'like', 'QSI1%').delete()
}

test.group('Súper Informe · sección 9 Telemercadeo', (group) => {
  group.each.timeout(60_000)

  const usuarios: Usuario[] = []
  const agentes: AgenteCaptacion[] = []
  const tokens: Record<string, string> = {}
  let teleA: AgenteCaptacion
  let teleB: AgenteCaptacion
  let teleBog: AgenteCaptacion
  let numero = 0
  let seq = 0

  const h = (k: string, sede?: number | 'todas') => ({
    Authorization: `Bearer ${tokens[k]}`,
    ...(sede !== undefined ? { 'X-Sede-Id': String(sede) } : {}),
  })

  async function usuario(k: string, rolId: number, sedeId = IBAGUE) {
    const u = await Usuario.create({
      nombres: 'TEST',
      apellidos: `QSI-${k}`,
      correo: `test.qsi.${k.toLowerCase()}.${Date.now()}@test.local`,
      password: 'Test1234!Aa',
      rolId,
      sedeId,
    } as any)
    usuarios.push(u)
    const token = await Usuario.accessTokens.create(u)
    tokens[k] = token.value!.release()
    return u
  }

  async function agente(nombre: string, sedeId: number, activo = true) {
    const a = await AgenteCaptacion.create({
      sedeId,
      tipo: 'ASESOR_TELEMERCADEO',
      nombre: `TEST QSI ${nombre} ${Date.now()}`,
      activo,
    } as any)
    agentes.push(a)
    return a
  }

  async function turno(placa: string, fecha: string, sedeId = IBAGUE) {
    numero++
    const t = await TurnoRtm.create({
      sedeId,
      funcionarioId: usuarios[0].id,
      servicioId: SERVICIO_RTM,
      fecha: DateTime.fromISO(`${fecha}T09:00:00`, { zone: 'America/Bogota' }),
      horaIngreso: '08:00',
      turnoNumero: -(9400 + numero),
      turnoNumeroServicio: -(9400 + numero),
      turnoCodigo: `QSI-${placa}-${numero}-${Date.now()}`,
      placa,
      tipoVehiculo: 'Liviano Particular',
      estado: 'finalizado',
    } as any)
    return t.id
  }

  async function dateo(o: {
    placa: string
    agenteId: number
    creado: string
    resultado: string
    origenId: number
    turnoId?: number | null
    sedeId?: number
  }) {
    const [id] = await Database.table('captacion_dateos').insert({
      canal: 'TELE',
      origen: 'UI',
      agente_id: o.agenteId,
      placa: o.placa,
      servicio_id: SERVICIO_RTM,
      resultado: o.resultado,
      telemercadeo_origen_id: o.origenId,
      consumido_turno_id: o.turnoId ?? null,
      sede_id: o.sedeId ?? IBAGUE,
      created_at: o.creado,
      updated_at: o.creado,
    })
    return Number(id)
  }

  async function gestion(o: {
    placa: string
    agente: AgenteCaptacion
    creado: string
    medio: string
    origenId: number
    resultado: string
    dateoId?: number | null
    sedeId?: number
  }) {
    const sedeId = o.sedeId ?? IBAGUE
    const [cicloId] = await Database.table('telemercadeo_ciclos').insert({
      placa: o.placa,
      servicio_id: SERVICIO_RTM,
      numero_gestiones: 1,
      abierto_key: o.dateoId ? null : 1,
      cerrado_motivo: o.dateoId ? 'DATEADO' : null,
      ultima_gestion_at: o.creado,
      sede_id: sedeId,
      created_at: o.creado,
      updated_at: o.creado,
    })
    await Database.table('telemercadeo_gestiones').insert({
      ciclo_id: cicloId,
      numero_en_ciclo: 1,
      agente_id: o.agente.id,
      usuario_id: usuarios[0].id,
      placa: o.placa,
      servicio_id: SERVICIO_RTM,
      medio: o.medio,
      origen_id: o.origenId,
      resultado: o.resultado,
      evidencia_ruta: 'telemercadeo/2033/06/qsi.png',
      captacion_dateo_id: o.dateoId ?? null,
      idempotency_key: `qsi-${Date.now()}-${++seq}`,
      sede_id: sedeId,
      created_at: o.creado,
      updated_at: o.creado,
    })
  }

  group.setup(async () => {
    if (!(await columnaOrigenDateo())) throw new Error('Falta la migración 1820 en esta BD.')
    const previas = await Database.from('telemercadeo_gestiones')
      .where('created_at', '>=', '2033-01-01')
      .count('* as n')
    if (Number(previas[0].n) > 0) throw new Error('Ya hay gestiones en 2033: no se siembra.')
    await limpiar()

    await usuario('ADMIN', ROL.SUPER_ADMIN)
    await usuario('GER', ROL.GERENCIA)
    await usuario('CONTA', ROL.CONTABILIDAD)
    await usuario('COM', ROL.COMERCIAL)
    teleA = await agente('A', IBAGUE)
    teleB = await agente('B', IBAGUE, false)
    teleBog = await agente('BOG', BOGOTA)

    // Ibagué, dentro del rango:
    //  - A: llamada sin respuesta (Recurrencia).
    await gestion({
      placa: 'QSI101',
      agente: teleA,
      creado: '2033-06-10 09:00:00',
      medio: 'LLAMADA',
      origenId: ORIGEN.RECURRENCIA,
      resultado: 'SIN_RESPUESTA',
    })
    //  - A: WhatsApp dateado (Google ADS) → dateo EXITOSO que vino (turno).
    const t1 = await turno('QSI102', '2033-06-11')
    const d1 = await dateo({
      placa: 'QSI102',
      agenteId: teleA.id,
      creado: '2033-06-10 10:00:00',
      resultado: 'EXITOSO',
      origenId: ORIGEN.GOOGLE_ADS,
      turnoId: t1,
    })
    await gestion({
      placa: 'QSI102',
      agente: teleA,
      creado: '2033-06-10 09:30:00',
      medio: 'WHATSAPP',
      origenId: ORIGEN.GOOGLE_ADS,
      resultado: 'DATEADO',
      dateoId: d1,
    })
    //  - B (inactivo): SMS de Redes dateado; el dateo cambió el origen a Recurrencia, pendiente.
    const d2 = await dateo({
      placa: 'QSI103',
      agenteId: teleB.id,
      creado: '2033-06-11 11:00:00',
      resultado: 'PENDIENTE',
      origenId: ORIGEN.RECURRENCIA,
    })
    await gestion({
      placa: 'QSI103',
      agente: teleB,
      creado: '2033-06-11 10:30:00',
      medio: 'SMS',
      origenId: ORIGEN.REDES,
      resultado: 'DATEADO',
      dateoId: d2,
    })
    //  - Dateo directo de A (sin gestión, con origen Google ADS), en proceso con turno.
    const t2 = await turno('QSI104', '2033-06-12')
    await dateo({
      placa: 'QSI104',
      agenteId: teleA.id,
      creado: '2033-06-12 08:00:00',
      resultado: 'EN_PROCESO',
      origenId: ORIGEN.GOOGLE_ADS,
      turnoId: t2,
    })
    // Ibagué, fuera del rango.
    await gestion({
      placa: 'QSI105',
      agente: teleA,
      creado: '2033-06-20 09:00:00',
      medio: 'LLAMADA',
      origenId: ORIGEN.RECURRENCIA,
      resultado: 'INTERESADO',
    })
    // Bogotá, dentro del rango: correo sin dateo.
    await gestion({
      placa: 'QSI106',
      agente: teleBog,
      creado: '2033-06-11 15:00:00',
      medio: 'CORREO',
      origenId: ORIGEN.RECURRENCIA,
      resultado: 'NO_INTERESADO',
      sedeId: BOGOTA,
    })
  })

  group.teardown(async () => {
    await limpiar()
    for (const a of agentes) await a.delete()
    for (const u of usuarios) await u.delete()
  })

  const seccion = async (
    client: any,
    k: string,
    sede?: number | 'todas',
    d = DESDE,
    hh = HASTA
  ) => {
    const r = await client
      .get('/api/reportes-admin/super-informe/telemercadeo')
      .headers(h(k, sede))
      .qs({ fecha_inicio: d, fecha_fin: hh })
    r.assertStatus(200)
    return r.body()
  }

  const control = async (client: any, sede?: number | 'todas', d = DESDE, hh = HASTA) => {
    const r = await client
      .get('/api/telemercadeo/resumen')
      .headers(h('ADMIN', sede))
      .qs({ desde: d, hasta: hh })
    r.assertStatus(200)
    return r.body()
  }

  const CAMPOS = [
    'gestiones',
    'dateos',
    'exitosos',
    'turnos',
    'turnos_directos',
    'tasa_dateo',
    'tasa_exito_sobre_dateos',
    'tasa_exito_sobre_gestiones',
    'tasa_turno_sobre_gestiones',
  ]
  const solo = (o: any, extra: string[] = []) =>
    Object.fromEntries([...extra, ...CAMPOS].map((k) => [k, o[k]]))

  /** Toda la sección es igual al resumen de Control (conteos y tasas, fila a fila). */
  function assertCoincide(assert: any, si: any, ctl: any) {
    assert.deepEqual(si.totales, solo(ctl.totales))
    assert.deepEqual(
      si.por_asesor.map((a: any) => solo(a, ['agente_id', 'nombre', 'activo'])),
      ctl.por_asesor.map((a: any) => solo(a, ['agente_id', 'nombre', 'activo']))
    )
    assert.deepEqual(
      si.por_origen.map((o: any) => solo(o, ['origen_id', 'codigo', 'nombre'])),
      ctl.por_origen.map((o: any) => solo(o, ['origen_id', 'codigo', 'nombre']))
    )
    assert.deepEqual(
      si.por_medio.map((m: any) => solo(m, ['medio'])),
      ctl.por_medio.map((m: any) => solo(m, ['medio']))
    )
  }

  test('sede Ibagué: embudo, asesores, orígenes y medios con los números esperados', async ({
    client,
    assert,
  }) => {
    const s = await seccion(client, 'ADMIN', IBAGUE)
    assert.isTrue(s.disponible)
    assert.isFalse(s.sin_datos)
    // 3 gestiones; dateos 2 de gestión + 1 directo; 1 exitoso; 2 vinieron.
    assert.deepEqual(s.totales, {
      gestiones: 3,
      dateos: 3,
      exitosos: 1,
      turnos: 2,
      turnos_directos: 0,
      tasa_dateo: 100,
      tasa_exito_sobre_dateos: 33.3,
      tasa_exito_sobre_gestiones: 33.3,
      tasa_turno_sobre_gestiones: 66.7,
    })
    const a = s.por_asesor.find((x: any) => x.agente_id === teleA.id)
    const b = s.por_asesor.find((x: any) => x.agente_id === teleB.id)
    assert.deepInclude(a, { gestiones: 2, dateos: 2, exitosos: 1, turnos: 2, activo: true })
    assert.deepInclude(b, { gestiones: 1, dateos: 1, exitosos: 0, turnos: 0, activo: false })
    assert.isUndefined(s.por_asesor.find((x: any) => x.agente_id === teleBog.id))
    assert.notProperty(a, 'metas')

    const o = (codigo: string) => s.por_origen.find((x: any) => x.codigo === codigo)
    // Contactos por el origen de la gestión; dateos por el del dateo.
    assert.deepInclude(o('RECURRENCIA'), { gestiones: 1, dateos: 1, exitosos: 0, turnos: 0 })
    assert.deepInclude(o('GOOGLE_ADS'), { gestiones: 1, dateos: 2, exitosos: 1, turnos: 2 })
    assert.deepInclude(o('REDES'), { gestiones: 1, dateos: 0, exitosos: 0, turnos: 0 })

    const m = (medio: string) => s.por_medio.find((x: any) => x.medio === medio)
    assert.deepInclude(m('LLAMADA'), { gestiones: 1, dateos: 0 })
    assert.deepInclude(m('WHATSAPP'), { gestiones: 1, dateos: 1, exitosos: 1, turnos: 1 })
    assert.deepInclude(m('SMS'), { gestiones: 1, dateos: 1, exitosos: 0 })
    assert.isUndefined(m('CORREO'))
    assert.notMatch(JSON.stringify(s), /monto|comision|pesos/i)
  })

  test('coincide exactamente con Control de Telemercadeo → Resumen (Ibagué, Bogotá y todas)', async ({
    client,
    assert,
  }) => {
    for (const sede of [IBAGUE, BOGOTA, 'todas'] as const) {
      assertCoincide(assert, await seccion(client, 'ADMIN', sede), await control(client, sede))
    }
    const todas = await seccion(client, 'ADMIN', 'todas')
    assert.equal(todas.totales.gestiones, 4)
    const bog = await seccion(client, 'ADMIN', BOGOTA)
    assert.deepInclude(bog.totales, { gestiones: 1, dateos: 0, exitosos: 0, turnos: 0 })
    // Fuera del rango (QSI105) solo entra si se amplía el rango.
    const amplio = await seccion(client, 'ADMIN', IBAGUE, DESDE, '2033-06-30')
    assert.equal(amplio.totales.gestiones, 4)
    assertCoincide(assert, amplio, await control(client, IBAGUE, DESDE, '2033-06-30'))
  })

  test('rango sin gestiones: sin_datos y tasas null, igual que Control', async ({
    client,
    assert,
  }) => {
    const s = await seccion(client, 'ADMIN', IBAGUE, '2033-07-01', '2033-07-31')
    assert.isTrue(s.sin_datos)
    assert.deepEqual(s.por_medio, [])
    assert.isNull(s.totales.tasa_dateo)
    assert.notMatch(JSON.stringify(s), /NaN/)
    assertCoincide(assert, s, await control(client, IBAGUE, '2033-07-01', '2033-07-31'))
  })

  test('rango de más de 2 años: no disponible (mismo tope que Control), sin romper el informe', async ({
    client,
    assert,
  }) => {
    const s = await seccion(client, 'ADMIN', IBAGUE, '2030-01-01', '2033-06-30')
    assert.isFalse(s.disponible)
    assert.isNull(s.totales)
    assert.match(s.motivo, /2 años/)
  })

  test('roles: mismo gate que el Súper Informe; fechas obligatorias', async ({ client }) => {
    await seccion(client, 'GER', IBAGUE)
    await seccion(client, 'CONTA')
    const com = await client
      .get('/api/reportes-admin/super-informe/telemercadeo')
      .headers(h('COM'))
      .qs({ fecha_inicio: DESDE, fecha_fin: HASTA })
    com.assertStatus(403)
    const sinFechas = await client
      .get('/api/reportes-admin/super-informe/telemercadeo')
      .headers(h('ADMIN', IBAGUE))
    sinFechas.assertStatus(400)
  })

  test('CONTABILIDAD ve su sede: mismos números que gerencia en Ibagué', async ({
    client,
    assert,
  }) => {
    const conta = await seccion(client, 'CONTA')
    const admin = await seccion(client, 'ADMIN', IBAGUE)
    assert.deepEqual(conta.totales, admin.totales)
  })

  test('el PDF del Súper Informe se genera con la sección 9', async ({ client, assert }) => {
    for (const [d, hh] of [
      [DESDE, HASTA],
      ['2033-07-01', '2033-07-31'],
    ]) {
      const r = await client
        .get('/api/reportes-admin/super-informe/pdf')
        .headers(h('ADMIN', IBAGUE))
        .qs({ fecha_inicio: d, fecha_fin: hh })
      r.assertStatus(200)
      assert.include(String(r.header('content-type')), 'application/pdf')
    }
  })
})
