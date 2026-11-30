import { test } from '@japa/runner'
import { DateTime } from 'luxon'
import Database from '@adonisjs/lucid/services/db'
import Usuario from '#models/usuario'
import AgenteCaptacion from '#models/agente_captacion'
import TurnoRtm from '#models/turno_rtm'
import { __simularSinColumnaOrigenTurno, columnaOrigenTurno } from '#services/turno_tele_service'

// Turno con canal Telemercadeo creado en Crear turno, SIN dateo (2026-11-30,
// migración 1822): guarda asesor y origen (obligatorios, 400 propios), no crea
// dateo, tolera la falta de la columna (503 solo para TELE), la edición exige
// asesor/origen solo si cambia el canal a TELE o el asesor, y los reportes
// cuentan el "turno directo" sin duplicarlo con el turno por dateo; el Súper
// Informe coincide con Control. Sede PRUEBAS QA (3) por el usuario. Placas QTD1xx.

const SEDE_ID = 3
const ROL = { SUPER_ADMIN: 9, COMERCIAL: 11, OPERATIVO_TURNOS: 14 }
const ZONA = 'America/Bogota'
const P = {
  OK: 'QTD101',
  FACHADA: 'QTD102',
  SIN_COL: 'QTD103',
  SIN_COL_FACHADA: 'QTD104',
  CON_DATEO: 'QTD105',
  VIEJO: 'QTD106',
  A_TELE: 'QTD107',
}

test.group('Turno de Telemercadeo directo (sin dateo)', (group) => {
  group.each.timeout(60_000)

  const tokens: Record<string, string> = {}
  const usuarios: Usuario[] = []
  const agentes: AgenteCaptacion[] = []
  let teleA: AgenteCaptacion
  let teleInactivo: AgenteCaptacion
  let teleBogota: AgenteCaptacion
  let comercial: AgenteCaptacion
  let servicioRtm = 0
  const origen: Record<string, number> = {}
  const ids: Record<string, number> = {}
  let numero = 0

  const bearer = (k: string) => ({ Authorization: `Bearer ${tokens[k]}` })
  const hoy = () => DateTime.local().setZone(ZONA)

  async function usuario(k: string, rolId: number) {
    const u = await Usuario.create({
      nombres: 'TEST',
      apellidos: `QTD-${k}`,
      correo: `test.qtd.${k.toLowerCase()}.${Date.now()}@test.local`,
      password: 'Test1234!Aa',
      rolId,
      sedeId: SEDE_ID,
    } as any)
    usuarios.push(u)
    const tk = await Usuario.accessTokens.create(u)
    tokens[k] = tk.value!.release()
    return u
  }

  async function agente(tipo: string, nombre: string, sedeId = SEDE_ID, activo = true) {
    const a = await AgenteCaptacion.create({
      sedeId,
      tipo,
      nombre: `TEST QTD ${nombre} ${Date.now()}`,
      activo,
    } as any)
    agentes.push(a)
    return a
  }

  const crearTurno = (client: any, placa: string, extra: Record<string, unknown>, k = 'OPER') =>
    client
      .post('/api/turnos-rtm')
      .headers(bearer(k))
      .json({
        placa,
        tipoVehiculo: 'Liviano Particular',
        usuarioId: usuarios[0].id,
        fecha: hoy().toISODate(),
        horaIngreso: hoy().toFormat('HH:mm:ss'),
        servicioId: servicioRtm,
        ...extra,
      })

  const turnoBd = (id: number) => Database.from('turnos_rtms').where('id', id).first()

  const resumen = async (client: any) => {
    const dia = hoy().toISODate()
    const r = await client
      .get('/api/telemercadeo/resumen')
      .headers(bearer('ADMIN'))
      .qs({ desde: dia, hasta: dia })
    r.assertStatus(200)
    return r.body()
  }

  async function limpiar() {
    const placas = Object.values(P)
    await Database.rawQuery(
      `UPDATE turnos_rtms SET captacion_dateo_id = NULL WHERE placa IN (${placas.map(() => '?').join(',')})`,
      placas
    )
    await Database.from('captacion_dateos').whereIn('placa', placas).delete()
    await Database.from('turnos_rtms').whereIn('placa', placas).delete()
  }

  group.setup(async () => {
    if (!(await columnaOrigenTurno())) throw new Error('Falta la migración 1822 en esta BD.')
    await limpiar()
    await usuario('OPER', ROL.OPERATIVO_TURNOS)
    await usuario('ADMIN', ROL.SUPER_ADMIN)
    await usuario('COM', ROL.COMERCIAL)
    teleA = await agente('ASESOR_TELEMERCADEO', 'TELE A')
    teleInactivo = await agente('ASESOR_TELEMERCADEO', 'TELE INACTIVO', SEDE_ID, false)
    teleBogota = await agente('ASESOR_TELEMERCADEO', 'TELE BOG', 2)
    comercial = await agente('ASESOR_COMERCIAL', 'COMERCIAL')
    const rtm = await Database.from('servicios').where('codigo_servicio', 'RTM').first()
    servicioRtm = rtm.id
    for (const o of await Database.from('telemercadeo_origenes').select('id', 'codigo')) {
      origen[o.codigo] = Number(o.id)
    }
  })

  group.teardown(async () => {
    __simularSinColumnaOrigenTurno(false)
    await limpiar()
    for (const a of agentes) await a.delete()
    for (const u of usuarios) {
      await Database.from('auth_access_tokens').where('tokenable_id', u.id).delete()
      await u.delete()
    }
  })

  test('opciones: asesores de Telemercadeo activos de la sede y orígenes, solo id y nombre', async ({
    client,
    assert,
  }) => {
    const r = await client.get('/api/turnos-rtm/telemercadeo/opciones').headers(bearer('OPER'))
    r.assertStatus(200)
    const idsAsesores = r.body().asesores.map((a: any) => a.id)
    assert.include(idsAsesores, teleA.id)
    assert.notInclude(idsAsesores, teleInactivo.id)
    assert.notInclude(idsAsesores, teleBogota.id)
    assert.notInclude(idsAsesores, comercial.id)
    for (const a of r.body().asesores) assert.sameMembers(Object.keys(a), ['id', 'nombre'])
    for (const o of r.body().origenes) assert.sameMembers(Object.keys(o), ['id', 'nombre'])
    assert.include(
      r.body().origenes.map((o: any) => o.id),
      origen.GOOGLE_ADS
    )

    const com = await client.get('/api/turnos-rtm/telemercadeo/opciones').headers(bearer('COM'))
    com.assertStatus(403)
  })

  test('store TELE: asesor y origen obligatorios y válidos; guarda ambos sin crear dateo', async ({
    client,
    assert,
  }) => {
    const casos: [Record<string, unknown>, string][] = [
      [{}, 'TELE_REQUIERE_ASESOR_Y_ORIGEN'],
      [{ agenteCaptacionId: teleA.id }, 'TELE_REQUIERE_ASESOR_Y_ORIGEN'],
      [{ telemercadeoOrigenId: origen.REDES }, 'TELE_REQUIERE_ASESOR_Y_ORIGEN'],
      [
        { agenteCaptacionId: comercial.id, telemercadeoOrigenId: origen.REDES },
        'ASESOR_NO_TELEMERCADEO',
      ],
      [
        { agenteCaptacionId: teleInactivo.id, telemercadeoOrigenId: origen.REDES },
        'ASESOR_NO_TELEMERCADEO',
      ],
      [
        { agenteCaptacionId: teleBogota.id, telemercadeoOrigenId: origen.REDES },
        'ASESOR_NO_TELEMERCADEO',
      ],
      [{ agenteCaptacionId: teleA.id, telemercadeoOrigenId: 999999 }, 'ORIGEN_INVALIDO'],
    ]
    for (const [extra, code] of casos) {
      const r = await crearTurno(client, P.OK, { canal: 'TELE', ...extra })
      r.assertStatus(400)
      assert.equal(r.body().code, code)
    }
    const ok = await crearTurno(client, P.OK, {
      canal: 'TELE',
      agenteCaptacionId: teleA.id,
      telemercadeoOrigenId: origen.GOOGLE_ADS,
    })
    ok.assertStatus(201)
    ids.ok = ok.body().id
    const t = await turnoBd(ids.ok)
    assert.equal(t.canal_atribucion, 'TELE')
    assert.equal(t.medio_entero, 'Call Center')
    assert.equal(Number(t.agente_captacion_id), teleA.id)
    assert.equal(Number(t.telemercadeo_origen_id), origen.GOOGLE_ADS)
    assert.isNull(t.captacion_dateo_id)
    const dateos = await Database.from('captacion_dateos').where('placa', P.OK)
    assert.lengthOf(dateos, 0)

    // Control: Fachada sin asesor ni origen, igual que antes.
    const f = await crearTurno(client, P.FACHADA, { canal: 'FACHADA' })
    f.assertStatus(201)
    const tf = await turnoBd(f.body().id)
    assert.equal(tf.canal_atribucion, 'FACHADA')
    assert.isNull(tf.telemercadeo_origen_id)
  })

  test('sin la migración 1822: TELE responde 503 claro sin crear nada; los demás canales siguen', async ({
    client,
    assert,
  }) => {
    __simularSinColumnaOrigenTurno(true)
    try {
      const r = await crearTurno(client, P.SIN_COL, {
        canal: 'TELE',
        agenteCaptacionId: teleA.id,
        telemercadeoOrigenId: origen.REDES,
      })
      r.assertStatus(503)
      assert.equal(r.body().code, 'MIGRACION_PENDIENTE')
      assert.include(r.body().message, '1822')
      assert.notExists(await Database.from('turnos_rtms').where('placa', P.SIN_COL).first())

      const f = await crearTurno(client, P.SIN_COL_FACHADA, { canal: 'FACHADA' })
      f.assertStatus(201)
    } finally {
      __simularSinColumnaOrigenTurno(false)
    }
  })

  test('store TELE con dateo TELE: asesor y origen se completan desde el dateo; cuenta por el dateo', async ({
    client,
    assert,
  }) => {
    const d = await client.post('/api/captacion-dateos').headers(bearer('ADMIN')).json({
      origen: 'UI',
      placa: P.CON_DATEO,
      telefono: '3999006301',
      servicio_id: servicioRtm,
      canal: 'TELE',
      agente_id: teleA.id,
      telemercadeo_origen_id: origen.REDES,
    })
    d.assertStatus(201)
    ids.dateo = d.body().id
    const t = await crearTurno(client, P.CON_DATEO, { canal: 'TELE', dateoId: ids.dateo })
    t.assertStatus(201)
    ids.conDateo = t.body().id
    const tb = await turnoBd(ids.conDateo)
    assert.equal(Number(tb.captacion_dateo_id), ids.dateo)
    assert.equal(Number(tb.agente_captacion_id), teleA.id)
    assert.equal(Number(tb.telemercadeo_origen_id), origen.REDES)
  })

  test('update: turno viejo "Call Center" se edita sin asesor; cambiar asesor o canal a TELE los exige', async ({
    client,
    assert,
  }) => {
    numero++
    const viejo = await TurnoRtm.create({
      sedeId: SEDE_ID,
      funcionarioId: usuarios[0].id,
      servicioId: servicioRtm,
      fecha: hoy(),
      horaIngreso: '08:00',
      turnoNumero: -(9600 + numero),
      turnoNumeroServicio: -(9600 + numero),
      turnoCodigo: `QTD-${P.VIEJO}-${Date.now()}`,
      placa: P.VIEJO,
      tipoVehiculo: 'Liviano Particular',
      estado: 'activo',
      canalAtribucion: 'TELE',
      medioEntero: 'Call Center',
    } as any)
    ids.viejo = viejo.id
    const put = (id: number, body: Record<string, unknown>) =>
      client
        .put(`/api/turnos-rtm/${id}`)
        .headers(bearer('OPER'))
        .json({ usuarioId: usuarios[0].id, ...body })

    // Lo que manda Editar turno sin tocar Telemercadeo: canal TELE, sin asesor ni origen.
    const obs = await put(ids.viejo, { canal: 'TELE', observaciones: 'editado QTD' })
    obs.assertStatus(200)
    const editado = await turnoBd(ids.viejo)
    assert.equal(editado.observaciones, 'editado QTD')

    const sinOrigen = await put(ids.viejo, { canal: 'TELE', agenteCaptacionId: teleA.id })
    sinOrigen.assertStatus(400)
    assert.equal(sinOrigen.body().code, 'TELE_REQUIERE_ASESOR_Y_ORIGEN')

    const ok = await put(ids.viejo, {
      canal: 'TELE',
      agenteCaptacionId: teleA.id,
      telemercadeoOrigenId: origen.RECURRENCIA,
    })
    ok.assertStatus(200)
    const tv = await turnoBd(ids.viejo)
    assert.equal(Number(tv.agente_captacion_id), teleA.id)
    assert.equal(Number(tv.telemercadeo_origen_id), origen.RECURRENCIA)

    // Cambiar solo el origen: basta con que sea válido.
    const malOrigen = await put(ids.viejo, { canal: 'TELE', telemercadeoOrigenId: 999999 })
    malOrigen.assertStatus(400)
    assert.equal(malOrigen.body().code, 'ORIGEN_INVALIDO')

    // De Fachada a Telemercadeo sin datos: 400.
    const f = await crearTurno(client, P.A_TELE, { canal: 'FACHADA' })
    f.assertStatus(201)
    const aTele = await put(f.body().id, { canal: 'TELE' })
    aTele.assertStatus(400)
    assert.equal(aTele.body().code, 'TELE_REQUIERE_ASESOR_Y_ORIGEN')
  })

  test('reportes: el turno directo suma a turnos (asesor y origen del turno), nunca dos veces; Súper Informe = Control', async ({
    client,
    assert,
  }) => {
    const r1 = await resumen(client)
    const a1 = r1.por_asesor.find((x: any) => x.agente_id === teleA.id)
    // Directos: el de store (Google ADS) y el viejo editado (Recurrencia).
    // El turno con dateo cuenta por el dateo (Redes), no como directo.
    assert.equal(a1.turnos_directos, 2)
    assert.equal(a1.dateos, 1)
    assert.equal(a1.turnos, 3)
    assert.equal(a1.gestiones, 0)
    const o = (codigo: string) => r1.por_origen.find((x: any) => x.codigo === codigo)
    assert.isAtLeast(o('GOOGLE_ADS').turnos_directos, 1)
    assert.isAtLeast(o('RECURRENCIA').turnos_directos, 1)
    for (const m of r1.por_medio) assert.equal(m.turnos_directos, 0)

    // Súper Informe del mismo día y sede: mismos números.
    const dia = hoy().toISODate()
    const si = await client
      .get('/api/reportes-admin/super-informe/telemercadeo')
      .headers(bearer('ADMIN'))
      .qs({ fecha_inicio: dia, fecha_fin: dia })
    si.assertStatus(200)
    const campos = ['gestiones', 'dateos', 'exitosos', 'turnos', 'turnos_directos', 'tasa_dateo']
    const solo = (x: any) => Object.fromEntries(campos.map((k) => [k, x[k]]))
    assert.deepEqual(solo(si.body().totales), solo(r1.totales))
    const siA = si.body().por_asesor.find((x: any) => x.agente_id === teleA.id)
    assert.deepEqual(solo(siA), solo(a1))

    // Un dateo que consume el turno directo lo saca de "directos" (cuenta por el dateo).
    const ahora = hoy().toFormat('yyyy-MM-dd HH:mm:ss')
    await Database.table('captacion_dateos').insert({
      canal: 'FACHADA',
      origen: 'UI',
      placa: P.OK,
      resultado: 'EN_PROCESO',
      consumido_turno_id: ids.ok,
      sede_id: SEDE_ID,
      created_at: ahora,
      updated_at: ahora,
    })
    const r2 = await resumen(client)
    const a2 = r2.por_asesor.find((x: any) => x.agente_id === teleA.id)
    assert.equal(a2.turnos_directos, 1)
    assert.equal(r2.totales.turnos_directos, r1.totales.turnos_directos - 1)
  })
})
