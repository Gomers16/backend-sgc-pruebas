import { test } from '@japa/runner'
import fs from 'node:fs/promises'
import path from 'node:path'
import { DateTime } from 'luxon'
import app from '@adonisjs/core/services/app'
import Database from '@adonisjs/lucid/services/db'
import Usuario from '#models/usuario'
import AgenteCaptacion from '#models/agente_captacion'
import FacturacionTicket from '#models/facturacion_ticket'
import { planearRecalculoComision } from '#services/comision_ticket_service'

// Dateos de Telemercadeo con reglas protegidas y trazabilidad (2026-11-30).
// Cada regla con su caso que bloquea y su control que no cambia:
//  A1 agente de Telemercadeo → canal TELE (store, auto-dateo) y sin comisión
//     aunque un dateo viejo tenga otro canal (facturación, POST /comisiones);
//  A2 PUT: canal/agente/convenio/descuento/avance → 409 TELE_DATEO_NO_EDITABLE;
//  A3 DELETE: dateo de Telemercadeo con gestión o turno → 409;
//  A4 PATCH /comisiones/:id/editar → 409 TELE_SIN_COMISION;
//  A5 Rep General y edición de factura no recalculan un dateo de Telemercadeo;
//  A6 GET /telemercadeo/cola: COMERCIAL sin agente de Telemercadeo → 403;
//  B7 listado con canal TELE y origen; B8 detalle con origen, gestión y ciclo.
// Sede PRUEBAS QA (3) por el usuario (sin X-Sede-Id). Placas QRD1xx.

const SEDE_ID = 3
const ROL = { SUPER_ADMIN: 9, COMERCIAL: 11 }
const ZONA = 'America/Bogota'
const P = {
  TELE_API: 'QRD101',
  COM_API: 'QRD102',
  LEGADO: 'QRD103',
  COM_FACT: 'QRD104',
  AUTO_TELE: 'QRD105',
  AUTO_COM: 'QRD106',
  CON_GESTION: 'QRD107',
  SUELTO: 'QRD108',
  COM_BORRAR: 'QRD109',
}
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64'
)

test.group('Telemercadeo · reglas y trazabilidad del dateo', (group) => {
  group.each.timeout(90_000)

  const tokens: Record<string, string> = {}
  const usuarios: Usuario[] = []
  const agentes: AgenteCaptacion[] = []
  let imagenPath = ''
  let tele: AgenteCaptacion
  let comercial: AgenteCaptacion
  let servicioRtm = 0
  let origenId = 0
  let total = 410000
  let seq = 0
  let telSeq = 0
  const ids: Record<string, number> = {}

  const bearer = (k: string) => ({ Authorization: `Bearer ${tokens[k]}` })
  const hoy = () => DateTime.local().setZone(ZONA)
  const tel = () => `39990062${String(++telSeq).padStart(2, '0')}`

  async function usuario(k: string, rolId: number) {
    const u = await Usuario.create({
      nombres: 'TEST',
      apellidos: `QRD-${k}`,
      correo: `test.qrd.${k.toLowerCase()}.${Date.now()}@test.local`,
      password: 'Test1234!Aa',
      rolId,
      sedeId: SEDE_ID,
    } as any)
    usuarios.push(u)
    const tk = await Usuario.accessTokens.create(u)
    tokens[k] = tk.value!.release()
    return u
  }

  const datear = (client: any, body: Record<string, unknown>) =>
    client
      .post('/api/captacion-dateos')
      .headers(bearer('ADMIN'))
      .json({ origen: 'UI', telefono: tel(), servicio_id: servicioRtm, ...body })

  /** Dateo insertado directo (p. ej. uno viejo con agente de Telemercadeo y canal comercial). */
  async function dateoBd(placa: string, o: { canal: string; agenteId: number | null }) {
    const ahora = hoy().toFormat('yyyy-MM-dd HH:mm:ss')
    const [id] = await Database.table('captacion_dateos').insert({
      canal: o.canal,
      origen: 'UI',
      agente_id: o.agenteId,
      placa,
      servicio_id: servicioRtm,
      resultado: 'PENDIENTE',
      sede_id: SEDE_ID,
      created_at: ahora,
      updated_at: ahora,
    })
    return Number(id)
  }

  /** Gestión DATEADO (con su ciclo cerrado) vinculada al dateo. */
  async function gestionBd(placa: string, dateoId: number) {
    const ahora = hoy().toFormat('yyyy-MM-dd HH:mm:ss')
    const [cicloId] = await Database.table('telemercadeo_ciclos').insert({
      placa,
      servicio_id: servicioRtm,
      numero_gestiones: 2,
      abierto_key: null,
      cerrado_motivo: 'DATEADO',
      cerrado_at: ahora,
      ultima_gestion_at: ahora,
      sede_id: SEDE_ID,
      created_at: ahora,
      updated_at: ahora,
    })
    const [gestionId] = await Database.table('telemercadeo_gestiones').insert({
      ciclo_id: cicloId,
      numero_en_ciclo: 2,
      agente_id: tele.id,
      usuario_id: usuarios.find((u) => u.apellidos === 'QRD-TELE')!.id,
      placa,
      servicio_id: servicioRtm,
      medio: 'WHATSAPP',
      origen_id: origenId,
      resultado: 'DATEADO',
      evidencia_ruta: 'telemercadeo/2026/11/qrd.png',
      captacion_dateo_id: dateoId,
      idempotency_key: `qrd-${Date.now()}-${++seq}`,
      sede_id: SEDE_ID,
      created_at: ahora,
      updated_at: ahora,
    })
    return Number(gestionId)
  }

  /** Turno RTM de hoy por la API (vincula el dateo), certificado APROBADA y facturado. */
  async function cerrarConFactura(client: any, placa: string, dateoId: number) {
    const t = await client
      .post('/api/turnos-rtm')
      .headers(bearer('ADMIN'))
      .json({
        placa,
        tipoVehiculo: 'Liviano Particular',
        usuarioId: usuarios[0].id,
        fecha: hoy().toISODate(),
        horaIngreso: hoy().toFormat('HH:mm:ss'),
        servicioId: servicioRtm,
        dateoId,
      })
    t.assertStatus(201)
    const turnoId = t.body().id
    const cert = await client
      .post('/api/certificaciones')
      .header('Authorization', `Bearer ${tokens.ADMIN}`)
      .field('turno_id', String(turnoId))
      .field('resultado', 'APROBADA')
      .file('imagen', imagenPath)
    cert.assertStatus(201)
    total += 1000
    const ticket = await FacturacionTicket.create({
      hash: `test-hash-qrd-${placa}-${Date.now()}-${++seq}`,
      filePath: 'test/fixture.jpg',
      estado: 'BORRADOR',
      placa,
      total,
      totalFactura: total,
      fechaPago: DateTime.now(),
      sedeId: SEDE_ID,
      turnoId,
      servicioCodigo: 'RTM',
      servicioNombre: 'RTM',
      tipoVehiculoSnapshot: 'Liviano Particular',
    } as any)
    const conf = await client
      .post(`/api/facturacion/tickets/${ticket.id}/confirmar`)
      .headers(bearer('ADMIN'))
      .json({ forzar: true })
    conf.assertStatus(200)
    return { turnoId: turnoId as number, ticketId: ticket.id }
  }

  const comisionesDe = (dateoId: number) =>
    Database.from('comisiones').where('captacion_dateo_id', dateoId).where('es_config', 0)
  const dateo = (id: number) => Database.from('captacion_dateos').where('id', id).first()

  async function limpiar() {
    const placas = Object.values(P)
    const ph = placas.map(() => '?').join(',')
    const filasTurnos = await Database.from('turnos_rtms').whereIn('placa', placas).select('id')
    const turnos = filasTurnos.map((r: any) => r.id)
    const certs = turnos.length
      ? await Database.from('certificaciones').whereIn('turno_id', turnos).select('imagen_path')
      : []
    for (const c of certs) {
      await fs.unlink(app.makePath(String(c.imagen_path).replace(/\\/g, '/'))).catch(() => {})
    }
    await Database.rawQuery(
      `DELETE FROM comisiones WHERE captacion_dateo_id IN (SELECT id FROM captacion_dateos WHERE placa IN (${ph}))`,
      placas
    )
    await Database.rawQuery(`DELETE FROM facturacion_tickets WHERE placa IN (${ph})`, placas)
    await Database.from('telemercadeo_gestiones').whereIn('placa', placas).delete()
    await Database.from('telemercadeo_ciclos').whereIn('placa', placas).delete()
    await Database.rawQuery(
      `UPDATE turnos_rtms SET captacion_dateo_id = NULL WHERE placa IN (${ph})`,
      placas
    )
    await Database.from('captacion_dateos').whereIn('placa', placas).delete()
    await Database.from('turnos_rtms').whereIn('placa', placas).delete()
    await Database.from('clientes').where('telefono', 'like', '39990062%').delete()
  }

  group.setup(async () => {
    await limpiar()
    await usuario('ADMIN', ROL.SUPER_ADMIN)
    const uT = await usuario('TELE', ROL.COMERCIAL)
    const uC = await usuario('COMERCIAL', ROL.COMERCIAL)
    const s = Date.now()
    tele = await AgenteCaptacion.create({
      sedeId: SEDE_ID,
      tipo: 'ASESOR_TELEMERCADEO',
      nombre: `TEST QRD TELE ${s}`,
      usuarioId: uT.id,
      activo: true,
    } as any)
    comercial = await AgenteCaptacion.create({
      sedeId: SEDE_ID,
      tipo: 'ASESOR_COMERCIAL',
      nombre: `TEST QRD COMERCIAL ${s}`,
      usuarioId: uC.id,
      activo: true,
    } as any)
    agentes.push(tele, comercial)
    const rtm = await Database.from('servicios').where('codigo_servicio', 'RTM').first()
    servicioRtm = rtm.id
    const origen = await Database.from('telemercadeo_origenes')
      .where('codigo', 'GOOGLE_ADS')
      .first()
    origenId = origen.id
    imagenPath = app.tmpPath(`tst_qrd_${Date.now()}.png`)
    await fs.mkdir(path.dirname(imagenPath), { recursive: true })
    await fs.writeFile(imagenPath, PNG_1X1)
  })

  group.teardown(async () => {
    await limpiar()
    if (imagenPath) await fs.unlink(imagenPath).catch(() => {})
    for (const a of agentes) await a.delete()
    for (const u of usuarios) {
      await Database.from('auth_access_tokens').where('tokenable_id', u.id).delete()
      await u.delete()
    }
  })

  /* ───────────── A1 ───────────── */

  test('A1 store: gerencia con agente de Telemercadeo y canal ASESOR → TELE con origen obligatorio', async ({
    client,
    assert,
  }) => {
    const sinOrigen = await datear(client, {
      placa: P.TELE_API,
      canal: 'ASESOR',
      agente_id: tele.id,
    })
    sinOrigen.assertStatus(400)
    assert.equal(sinOrigen.body().code, 'ORIGEN_REQUERIDO')

    const ok = await datear(client, {
      placa: P.TELE_API,
      canal: 'ASESOR',
      agente_id: tele.id,
      telemercadeo_origen_id: origenId,
    })
    ok.assertStatus(201)
    ids.teleApi = ok.body().id
    const d = await dateo(ids.teleApi)
    assert.equal(d.canal, 'TELE')
    assert.equal(Number(d.telemercadeo_origen_id), origenId)

    // Control: un comercial sigue saliendo ASESOR_COMERCIAL, sin origen.
    const com = await datear(client, { placa: P.COM_API, canal: 'ASESOR', agente_id: comercial.id })
    com.assertStatus(201)
    ids.comApi = com.body().id
    const dc = await dateo(ids.comApi)
    assert.equal(dc.canal, 'ASESOR_COMERCIAL')
    assert.isNull(dc.telemercadeo_origen_id)
  })

  test('A1 facturación: dateo viejo con agente de Telemercadeo y canal comercial no genera comisión; el comercial sí', async ({
    client,
    assert,
  }) => {
    ids.legado = await dateoBd(P.LEGADO, { canal: 'ASESOR_COMERCIAL', agenteId: tele.id })
    const r = await cerrarConFactura(client, P.LEGADO, ids.legado)
    ids.legadoTicket = r.ticketId
    ids.legadoTurno = r.turnoId
    assert.lengthOf(await comisionesDe(ids.legado), 0)
    const legadoFinal = await dateo(ids.legado)
    assert.equal(legadoFinal.resultado, 'EXITOSO')

    const com = await datear(client, {
      placa: P.COM_FACT,
      canal: 'ASESOR',
      agente_id: comercial.id,
    })
    com.assertStatus(201)
    ids.comFact = com.body().id
    const rc = await cerrarConFactura(client, P.COM_FACT, ids.comFact)
    ids.comFactTicket = rc.ticketId
    const comisiones = await comisionesDe(ids.comFact)
    assert.lengthOf(comisiones, 1)
    ids.comFactComision = Number(comisiones[0].id)

    // POST /comisiones sobre el turno del dateo viejo: 409 (dateo con agente de Telemercadeo).
    const manual = await client
      .post('/api/comisiones')
      .headers(bearer('ADMIN'))
      .json({ turno_id: ids.legadoTurno, monto_asesor: 5000 })
    manual.assertStatus(409)
    assert.equal(manual.body().code, 'TELE_SIN_COMISION')
  })

  test('A1 auto-dateo por teléfono: asesor de Telemercadeo → TELE sin origen; comercial igual que antes', async ({
    client,
    assert,
  }) => {
    const turno = (placa: string, asesorDetectadoId: number) =>
      client
        .post('/api/turnos-rtm')
        .headers(bearer('ADMIN'))
        .json({
          placa,
          tipoVehiculo: 'Liviano Particular',
          usuarioId: usuarios[0].id,
          fecha: hoy().toISODate(),
          horaIngreso: hoy().toFormat('HH:mm:ss'),
          servicioId: servicioRtm,
          asesorDetectadoId,
        })
    const t1 = await turno(P.AUTO_TELE, tele.id)
    t1.assertStatus(201)
    const d1 = await Database.from('captacion_dateos').where('placa', P.AUTO_TELE).first()
    assert.equal(d1.canal, 'TELE')
    assert.equal(Number(d1.agente_id), tele.id)
    assert.isNull(d1.telemercadeo_origen_id)
    ids.autoTele = Number(d1.id)

    const t2 = await turno(P.AUTO_COM, comercial.id)
    t2.assertStatus(201)
    const d2 = await Database.from('captacion_dateos').where('placa', P.AUTO_COM).first()
    assert.equal(d2.canal, 'ASESOR_COMERCIAL')
  })

  /* ───────────── A2 ───────────── */

  test('A2 PUT: un dateo de Telemercadeo no cambia canal, agente, convenio, descuento ni avance', async ({
    client,
    assert,
  }) => {
    const put = (id: number, body: Record<string, unknown>) =>
      client.put(`/api/captacion-dateos/${id}`).headers(bearer('ADMIN')).json(body)
    const convenio = await Database.from('convenios')
      .where('sede_id', SEDE_ID)
      .where('activo', 1)
      .first()
    const descuento = await Database.from('descuentos').where('activo', 1).first()

    const casos: [Record<string, unknown>, string][] = [
      [{ canal: 'ASESOR' }, 'canal'],
      [{ agente_id: comercial.id }, 'agente_id'],
      [{ descuento_id: descuento.id }, 'descuento_id'],
      [{ es_avance: true }, 'es_avance'],
    ]
    if (convenio) casos.push([{ convenio_id: convenio.id }, 'convenio_id'])
    for (const [body, campo] of casos) {
      const r = await put(ids.teleApi, body)
      r.assertStatus(409)
      assert.equal(r.body().code, 'TELE_DATEO_NO_EDITABLE')
      assert.include(r.body().campos, campo)
    }
    const d = await dateo(ids.teleApi)
    assert.equal(d.canal, 'TELE')
    assert.equal(Number(d.agente_id), tele.id)

    // Lo que manda el front al guardar (mismos valores) + observación: se acepta.
    const ok = await put(ids.teleApi, {
      canal: 'TELE',
      agente_id: tele.id,
      convenio_id: null,
      descuento_id: null,
      es_avance: false,
      observacion: 'nota de prueba QRD',
    })
    ok.assertStatus(200)
    const teleEditado = await dateo(ids.teleApi)
    assert.equal(teleEditado.observacion, 'nota de prueba QRD')

    // El dateo viejo (agente de Telemercadeo, canal comercial) también está protegido.
    const legado = await put(ids.legado, { agente_id: comercial.id })
    legado.assertStatus(409)

    // Control: el dateo comercial sigue editable (descuento y observación).
    const com = await put(ids.comApi, { descuento_id: descuento.id, observacion: 'comercial QRD' })
    com.assertStatus(200)
    const comEditado = await dateo(ids.comApi)
    assert.equal(Number(comEditado.descuento_id), descuento.id)
  })

  test('A2 PUT: marcar EXITOSO un dateo con agente de Telemercadeo no crea comisión', async ({
    client,
    assert,
  }) => {
    // El auto-dateo TELE ya tiene turno RTM: resultado EXITOSO por PUT.
    const r = await client
      .put(`/api/captacion-dateos/${ids.autoTele}`)
      .headers(bearer('ADMIN'))
      .json({ resultado: 'EXITOSO' })
    r.assertStatus(200)
    assert.lengthOf(await comisionesDe(ids.autoTele), 0)
  })

  /* ───────────── A3 ───────────── */

  test('A3 DELETE: dateo de Telemercadeo con gestión o turno → 409; sin ellos o comercial con turno, se borra', async ({
    client,
    assert,
  }) => {
    const del = (id: number) =>
      client.delete(`/api/captacion-dateos/${id}`).headers(bearer('ADMIN'))

    ids.conGestion = await dateoBd(P.CON_GESTION, { canal: 'TELE', agenteId: tele.id })
    ids.gestion = await gestionBd(P.CON_GESTION, ids.conGestion)
    const g = await del(ids.conGestion)
    g.assertStatus(409)
    assert.equal(g.body().code, 'DATEO_TELE_NO_BORRABLE')
    assert.equal(g.body().gestion_id, ids.gestion)

    const t = await del(ids.autoTele) // TELE con turno
    t.assertStatus(409)
    assert.exists(await dateo(ids.autoTele))

    const suelto = await dateoBd(P.SUELTO, { canal: 'TELE', agenteId: tele.id })
    const delSuelto = await del(suelto)
    delSuelto.assertStatus(204)

    // Control: un dateo comercial con turno se sigue borrando como hoy.
    const com = await datear(client, {
      placa: P.COM_BORRAR,
      canal: 'ASESOR',
      agente_id: comercial.id,
    })
    com.assertStatus(201)
    const tc = await client
      .post('/api/turnos-rtm')
      .headers(bearer('ADMIN'))
      .json({
        placa: P.COM_BORRAR,
        tipoVehiculo: 'Liviano Particular',
        usuarioId: usuarios[0].id,
        fecha: hoy().toISODate(),
        horaIngreso: hoy().toFormat('HH:mm:ss'),
        servicioId: servicioRtm,
        dateoId: com.body().id,
      })
    tc.assertStatus(201)
    const comConTurno = await dateo(com.body().id)
    assert.isNotNull(comConTurno.consumido_turno_id)
    const delCom = await del(com.body().id)
    delCom.assertStatus(204)
    assert.notExists(await dateo(com.body().id))
  })

  /* ───────────── A4 ───────────── */

  test('A4 PATCH /comisiones/:id/editar: 409 si el destino es de Telemercadeo o el dateo lo es', async ({
    client,
    assert,
  }) => {
    const editar = (id: number, body: Record<string, unknown>) =>
      client.patch(`/api/comisiones/${id}/editar`).headers(bearer('ADMIN')).json(body)

    const aTele = await editar(ids.comFactComision, { asesor_id: tele.id })
    aTele.assertStatus(409)
    assert.equal(aTele.body().code, 'TELE_SIN_COMISION')

    // Comisión vieja (anterior a la regla) de un dateo con agente de Telemercadeo.
    const [idVieja] = await Database.table('comisiones').insert({
      captacion_dateo_id: ids.legado,
      asesor_id: tele.id,
      tipo_servicio: 'RTM',
      base: 0,
      porcentaje: 0,
      monto: 0,
      monto_asesor: 0,
      monto_convenio: 0,
      estado: 'PENDIENTE',
      es_config: 0,
      fecha_calculo: hoy().toFormat('yyyy-MM-dd HH:mm:ss'),
      sede_id: SEDE_ID,
    })
    ids.comisionVieja = Number(idVieja)
    const vieja = await editar(ids.comisionVieja, { monto_asesor: 9000 })
    vieja.assertStatus(409)

    // Control: la comisión comercial se sigue editando.
    const ok = await editar(ids.comFactComision, { monto_asesor: 7777 })
    ok.assertStatus(200)
    const c = await Database.from('comisiones').where('id', ids.comFactComision).first()
    assert.equal(Number(c.monto_asesor), 7777)
  })

  /* ───────────── A5 ───────────── */

  test('A5 Rep General y edición de factura no recalculan un dateo de Telemercadeo', async ({
    assert,
  }) => {
    const { default: Ctrl } = await import('#controllers/rep_general_imports_controller')
    const ctrl = new Ctrl() as any
    const rec = {
      esRecurrente: true,
      esRecuperacion: false,
      mesesDesdeUltimaVisita: 12,
      ultimoTurnoId: null,
      fechaUltimaVisita: null,
      estadoContinuidad: null,
    }
    await ctrl.recalcularComisionSiExiste(ids.legado, rec, 'Liviano Particular')
    const vieja = await Database.from('comisiones').where('id', ids.comisionVieja).first()
    assert.equal(Number(vieja.monto), 0)
    assert.equal(Number(vieja.monto_asesor), 0)

    // Control: la comisión comercial PENDIENTE sí se reclasifica.
    await Database.from('comisiones').where('id', ids.comFactComision).update({ monto: 1 })
    await ctrl.recalcularComisionSiExiste(ids.comFact, rec, 'Liviano Particular')
    const com = await Database.from('comisiones').where('id', ids.comFactComision).first()
    assert.notEqual(Number(com.monto), 1)

    // Edición de factura: plan SIN_COMISION para el dateo de Telemercadeo.
    const ticketTele = await FacturacionTicket.findOrFail(ids.legadoTicket)
    const plan = await planearRecalculoComision(ticketTele)
    assert.equal(plan.accion, 'SIN_COMISION')
    assert.equal(plan.dateoId, ids.legado)
    const ticketCom = await FacturacionTicket.findOrFail(ids.comFactTicket)
    const planCom = await planearRecalculoComision(ticketCom)
    assert.notEqual(planCom.accion, 'SIN_COMISION')
  })

  /* ───────────── A6 ───────────── */

  test('A6 cola: COMERCIAL sin agente de Telemercadeo → 403; asesor de Telemercadeo y SUPER_ADMIN entran', async ({
    client,
    assert,
  }) => {
    const cola = (k: string) =>
      client.get('/api/telemercadeo/cola').headers(bearer(k)).qs({ per_page: 1 })
    const com = await cola('COMERCIAL')
    com.assertStatus(403)
    assert.equal(com.body().code, 'NO_ES_ASESOR_TELEMERCADEO')
    const colaTele = await cola('TELE')
    colaTele.assertStatus(200)
    const colaAdmin = await cola('ADMIN')
    colaAdmin.assertStatus(200)
  })

  /* ───────────── B7 / B8 ───────────── */

  test('B7 listado: canal TELE y origen; ASESOR (default del front) igual que antes', async ({
    client,
    assert,
  }) => {
    const listar = (qs: Record<string, unknown>) =>
      client
        .get('/api/captacion-dateos')
        .headers(bearer('ADMIN'))
        .qs({ perPage: 200, ...qs })
    const teleRes = await listar({ canal: 'TELE' })
    teleRes.assertStatus(200)
    const filaTele = teleRes.body().data.find((d: any) => d.id === ids.teleApi)
    assert.exists(filaTele)
    assert.equal(filaTele.canal, 'TELE')
    assert.isTrue(filaTele.es_telemercadeo)
    assert.equal(filaTele.telemercadeo_origen.codigo, 'GOOGLE_ADS')
    const filaGestion = teleRes.body().data.find((d: any) => d.id === ids.conGestion)
    assert.equal(filaGestion.gestion_id, ids.gestion)
    assert.isUndefined(teleRes.body().data.find((d: any) => d.id === ids.comApi))

    const porOrigen = await listar({ canal: 'TELE', telemercadeo_origen_id: origenId })
    const idsOrigen = porOrigen.body().data.map((d: any) => d.id)
    assert.include(idsOrigen, ids.teleApi)
    assert.notInclude(idsOrigen, ids.autoTele) // TELE sin origen

    const asesor = await listar({ canal: 'ASESOR' })
    const idsAsesor = asesor.body().data.map((d: any) => d.id)
    assert.include(idsAsesor, ids.comApi)
    assert.notInclude(idsAsesor, ids.teleApi)
    // El dateo viejo (canal comercial, agente de Telemercadeo) sigue en ASESOR, marcado.
    const legado = asesor.body().data.find((d: any) => d.id === ids.legado)
    assert.isTrue(legado.es_telemercadeo)
    const comFila = asesor.body().data.find((d: any) => d.id === ids.comApi)
    assert.isFalse(comFila.es_telemercadeo)
    assert.isNull(comFila.gestion_id)
  })

  test('B7 listado: los dateos TELE viejos de Ibagué (26, 27, 28) aparecen al filtrar por Telemercadeo', async ({
    client,
    assert,
  }) => {
    const viejos = await Database.from('captacion_dateos')
      .whereIn('id', [26, 27, 28])
      .where('canal', 'TELE')
      .where('sede_id', 1)
      .select('id')
    const r = await client
      .get('/api/captacion-dateos')
      .headers({ ...bearer('ADMIN'), 'X-Sede-Id': '1' })
      .qs({ canal: 'TELE', perPage: 200 })
    r.assertStatus(200)
    const idsTele = r.body().data.map((d: any) => d.id)
    for (const v of viejos) assert.include(idsTele, Number(v.id))
    for (const d of r.body().data) assert.equal(d.canal, 'TELE')
  })

  test('B8 detalle: origen con nombre, gestión (usuario, medio, número) y ciclo; comercial sin bloque', async ({
    client,
    assert,
  }) => {
    const r = await client.get(`/api/captacion-dateos/${ids.conGestion}`).headers(bearer('ADMIN'))
    r.assertStatus(200)
    const b = r.body()
    assert.isTrue(b.es_telemercadeo)
    assert.equal(b.gestion.id, ids.gestion)
    assert.equal(b.gestion.medio, 'WHATSAPP')
    assert.equal(b.gestion.numero_en_ciclo, 2)
    assert.equal(b.gestion.usuario_nombre, 'TEST QRD-TELE')
    assert.equal(b.gestion.ciclo.cerrado_motivo, 'DATEADO')
    assert.isFalse(b.gestion.ciclo.abierto)

    const rOrigen = await client
      .get(`/api/captacion-dateos/${ids.teleApi}`)
      .headers(bearer('ADMIN'))
    const conOrigen = rOrigen.body()
    assert.equal(conOrigen.telemercadeo_origen.nombre, 'Google ADS')
    assert.isNull(conOrigen.gestion)

    const rCom = await client.get(`/api/captacion-dateos/${ids.comApi}`).headers(bearer('ADMIN'))
    const com = rCom.body()
    assert.isFalse(com.es_telemercadeo)
    assert.isNull(com.gestion)
    assert.isNull(com.telemercadeo_origen)
  })
})
