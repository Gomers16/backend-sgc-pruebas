import { test } from '@japa/runner'
import Database from '@adonisjs/lucid/services/db'
import Usuario from '#models/usuario'
import LiquidacionConvenioListado from '#models/liquidacion_convenio_listado'
import { filasListadoConvenios } from '#services/listado_convenio_service'
import { conSede } from '#services/sede_scope'
import { invalidarCacheSedes } from '#middleware/sede_activa_middleware'

// La sección Convenios del modal Liquidación RTM (tabla, chips y contador
// "Listado PDF (n)") y el listado PDF deben contar los mismos convenios.
//
// Caso real (producción, 2026-12-10): "Hay convenios que no están en la lista
// TRANSFERENCIA del período: 773". La tabla agrupa comisiones de cualquier
// estado; el listado no cuenta las ANULADA. Un convenio con todas sus
// comisiones del período ANULADAS salía en la tabla, con su chip y su casilla,
// y el backend lo rechazaba. Tampoco entra uno cuyo valor a cancelar es $0.
//
// Sede TEMPORAL creada aquí; datos de abril de 2033; todo se borra al final.

const MARCA = 'TLCU'
const R = { fecha_inicio: '2033-04-01', fecha_fin: '2033-04-30' }
const BASE = '/api/reportes-admin'

let sede = 0
let rtmServicioId = 0
let seq = 0
const usuarios: number[] = []
const conv: Record<string, number> = {}
let h: Record<string, string> = {}

async function pedir(metodo: 'GET' | 'POST', ruta: string, body?: Record<string, unknown>) {
  const r = await fetch(`http://${process.env.HOST}:${process.env.PORT}${ruta}`, {
    method: metodo,
    headers: { ...h, 'Content-Type': 'application/json', 'Accept': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  })
  const crudo = Buffer.from(await r.arrayBuffer())
  return {
    status: r.status,
    header: (n: string) => r.headers.get(n),
    json: () => JSON.parse(crudo.toString('utf8')),
  }
}

async function crearConvenio(
  clave: string,
  metodo_pago: string | null,
  numero_metodo_pago: string | null = null
) {
  // sede: fixture en sede temporal del spec
  const [id] = await Database.table('convenios').insert({
    tipo: 'TALLER',
    nombre: `${MARCA} ${clave}`,
    direccion: `CL ${clave}`,
    activo: true,
    sede_id: sede,
    metodo_pago,
    numero_metodo_pago,
  })
  conv[clave] = Number(id)
}

async function crearComision(
  funcionarioId: number,
  asesorId: number,
  clave: string,
  placa: string,
  montoConvenio: number,
  estado = 'PENDIENTE'
) {
  seq++
  const fecha = '2033-04-10'
  // sede: fixture en sede temporal del spec
  const [turnoId] = await Database.table('turnos_rtms').insert({
    sede_id: sede,
    funcionario_id: funcionarioId,
    servicio_id: rtmServicioId,
    fecha,
    hora_ingreso: '08:00:00',
    turno_numero: -96000 - seq,
    turno_numero_servicio: -96000 - seq,
    turno_codigo: `${MARCA}-${sede}-${seq}-${Date.now()}`,
    placa,
    tipo_vehiculo: 'Liviano Particular',
    estado: 'finalizado',
  })
  // sede: fixture en sede temporal del spec
  const [dateoId] = await Database.table('captacion_dateos').insert({
    canal: 'ASESOR_COMERCIAL',
    origen: 'UI',
    agente_id: asesorId,
    convenio_id: conv[clave],
    placa,
    consumido_turno_id: turnoId,
    resultado: 'EXITOSO',
    detectado_por_convenio: false,
    limite_alcanzado: false,
    sede_id: sede,
  })
  // sede: fixture en sede temporal del spec
  await Database.table('comisiones').insert({
    captacion_dateo_id: dateoId,
    asesor_id: asesorId,
    convenio_id: conv[clave],
    tipo_servicio: 'RTM',
    tipo_vehiculo: 'VEHICULO',
    base: 0,
    porcentaje: 0,
    monto: montoConvenio + 15000,
    monto_asesor: 15000,
    monto_convenio: montoConvenio,
    valor_nuevo_directo: 0,
    valor_rtm_moto: 0,
    valor_rtm_vehiculo: 0,
    porcentaje_comision_meta: 0,
    estado,
    es_config: false,
    fecha_calculo: `${fecha} 10:00:00`,
    sede_id: sede,
  })
}

async function limpiar() {
  if (sede) {
    for (const tabla of [
      'comisiones',
      'captacion_dateos',
      'turnos_rtms',
      'convenios',
      'agentes_captacions',
      'liquidacion_convenio_listados',
      'liquidacion_convenio_numeros',
      'liquidacion_convenio_consecutivos',
    ]) {
      // sede: todo lo de la sede temporal del spec
      await Database.from(tabla).where('sede_id', sede).delete()
    }
  }
  if (usuarios.length) {
    await Database.from('auth_access_tokens').whereIn('tokenable_id', usuarios).delete()
    // sede: usuarios creados por este spec
    await Database.from('usuarios').whereIn('id', usuarios).delete()
  }
  if (sede) await Database.from('sedes').where('id', sede).delete()
  invalidarCacheSedes()
}

test.group('Listado PDF de convenios: mismo universo que la tabla', (group) => {
  group.each.timeout(60_000)

  group.setup(async () => {
    const ciudad = await Database.from('ciudades').select('id').first()
    const [sedeId] = await Database.table('sedes').insert({
      nombre: `${MARCA} Sede`,
      ciudad_id: ciudad.id,
      timezone: 'America/Bogota',
      activo: true,
      created_at: '2033-01-01 00:00:00',
      updated_at: '2033-01-01 00:00:00',
    })
    sede = Number(sedeId)
    invalidarCacheSedes()
    const rtm = await Database.from('servicios').where('codigo_servicio', 'RTM').first()
    rtmServicioId = Number(rtm.id)

    const rol = await Database.from('roles').where('nombre', 'SUPER_ADMIN').first()
    const u = await Usuario.create({
      nombres: 'TEST',
      apellidos: `${MARCA} SUPER_ADMIN`,
      correo: `test.${MARCA.toLowerCase()}.${sede}.${Date.now()}@test.local`,
      password: 'Test1234!Aa',
      rolId: rol.id,
      sedeId: sede,
    } as any)
    usuarios.push(u.id)
    const token = await Usuario.accessTokens.create(u)
    h = { Authorization: `Bearer ${token.value!.release()}` }

    // sede: fixture en sede temporal del spec
    const [asesor] = await Database.table('agentes_captacions').insert({
      tipo: 'ASESOR_COMERCIAL',
      nombre: `${MARCA} ANA`,
      activo: true,
      sede_id: sede,
    })
    const c = (clave: string, placa: string, monto: number, estado?: string) =>
      crearComision(u.id, Number(asesor), clave, placa, monto, estado)

    // Transferencia con todas sus comisiones ANULADAS (el caso del 773).
    await crearConvenio('ANULADO', 'TRANSFERENCIA', 'NEQUI 3001112233')
    await c('ANULADO', 'TLU001', 10000, 'ANULADA')
    await c('ANULADO', 'TLU002', 10000, 'ANULADA')
    // Transferencia con un número de cuenta "raro" como el del 773.
    await crearConvenio('RARO', 'TRANSFERENCIA', 'NEQUI 3144668813 - EFECTIVO')
    await c('RARO', 'TLU003', 9000)
    await c('RARO', 'TLU004', 7000, 'ANULADA')
    // Transferencia con valor a cancelar $0.
    await crearConvenio('CERO', 'TRANSFERENCIA')
    await c('CERO', 'TLU005', 0)
    // Transferencia ya PAGADA: sí entra (el listado es del período).
    await crearConvenio('PAGADO', 'TRANSFERENCIA', 'BANCOLOMBIA 123')
    await c('PAGADO', 'TLU006', 4000, 'PAGADA')
    // Efectivo.
    await crearConvenio('EFECTIVO', 'EFECTIVO')
    await c('EFECTIVO', 'TLU007', 5000)
    // Transferencia sin comisiones en el período.
    await crearConvenio('SIN_COMISIONES', 'TRANSFERENCIA')
  })
  group.teardown(limpiar)

  test('tabla y listado: cada convenio de la tabla dice si entra al listado, y coinciden', async ({
    assert,
  }) => {
    const res = await pedir(
      'GET',
      `${BASE}/liquidacion-rtm?fecha_inicio=${R.fecha_inicio}&fecha_fin=${R.fecha_fin}`
    )
    assert.equal(res.status, 200)
    const filasTabla = res.json().convenios as any[]
    const de = (clave: string) => filasTabla.find((r) => r.convenio_id === conv[clave])

    // La tabla sigue mostrando el convenio anulado (historia del período)…
    assert.exists(de('ANULADO'))
    assert.equal(de('ANULADO').tipo_listado, 'TRANSFERENCIA')
    // …pero dice que no entra al listado, y por qué.
    assert.isFalse(de('ANULADO').en_listado)
    assert.equal(de('ANULADO').causa_fuera_listado, 'ANULADAS')
    assert.isFalse(de('CERO').en_listado)
    assert.equal(de('CERO').causa_fuera_listado, 'VALOR_CERO')
    assert.isTrue(de('RARO').en_listado)
    assert.equal(de('RARO').tipo_listado, 'TRANSFERENCIA')
    assert.isNull(de('RARO').causa_fuera_listado)
    assert.isTrue(de('PAGADO').en_listado)
    assert.isTrue(de('EFECTIVO').en_listado)

    // Mismo conjunto por lista: lo que la tabla marca como "en listado" es
    // exactamente lo que filasListadoConvenios() devuelve.
    const listado = await conSede([sede], () => filasListadoConvenios(R.fecha_inicio, R.fecha_fin))
    for (const tipo of ['EFECTIVO', 'TRANSFERENCIA', 'OTROS']) {
      const tabla = new Set(
        filasTabla.filter((r) => r.en_listado && r.tipo_listado === tipo).map((r) => r.convenio_id)
      )
      const pdf = new Set(listado.filter((f) => f.tipo === tipo).map((f) => f.convenio_id))
      assert.deepEqual([...tabla].sort(), [...pdf].sort(), tipo)
    }
    const raro = listado.find((f) => f.convenio_id === conv.RARO)!
    assert.equal(raro.numero_cuenta, 'NEQUI 3144668813 - EFECTIVO')
    assert.equal(raro.valor, 9000) // la ANULADA no suma
  })

  test('convenio de la lista sin nada por pagar: se omite sin error y se avisa', async ({
    assert,
  }) => {
    const res = await pedir('POST', `${BASE}/liquidacion-rtm/convenios-listado/pdf`, {
      ...R,
      tipo: 'TRANSFERENCIA',
      convenio_ids: [conv.RARO, conv.ANULADO, conv.CERO],
    })
    assert.equal(res.status, 200)
    assert.equal(res.header('x-convenios-omitidos'), `${conv.ANULADO},${conv.CERO}`)
    const l = await LiquidacionConvenioListado.querySinSede()
      .where('id', Number(res.header('x-listado-id')))
      .firstOrFail()
    assert.deepEqual(
      l.convenios.map((f) => f.convenio_id),
      [conv.RARO]
    )
    assert.equal(l.total, 9000)
  })

  test('solo convenios sin nada por pagar: 422 con nombre y causa, sin gastar número', async ({
    assert,
  }) => {
    // sede: contador de la sede temporal del spec
    const contador = async () => {
      const r = await Database.from('liquidacion_convenio_consecutivos')
        .where({ sede_id: sede, tipo: 'TRANSFERENCIA' })
        .sum('ultimo as u')
        .first()
      return Number(r?.u) || 0
    }
    const antes = await contador()
    const res = await pedir('POST', `${BASE}/liquidacion-rtm/convenios-listado/pdf`, {
      ...R,
      tipo: 'TRANSFERENCIA',
      convenio_ids: [conv.ANULADO, conv.CERO],
    })
    assert.equal(res.status, 422)
    const body = res.json()
    assert.equal(body.code, 'LISTADO_VACIO')
    assert.include(
      body.message,
      `${MARCA} ANULADO (todas sus comisiones del período están ANULADAS)`
    )
    assert.include(body.message, `${MARCA} CERO (valor a cancelar $ 0)`)
    assert.notInclude(body.message, String(conv.ANULADO) + ',')
    assert.equal(await contador(), antes)
  })

  test('convenio de otra lista o sin comisiones: 422 con nombre y causa (no solo el id)', async ({
    assert,
  }) => {
    const res = await pedir('POST', `${BASE}/liquidacion-rtm/convenios-listado/pdf`, {
      ...R,
      tipo: 'TRANSFERENCIA',
      convenio_ids: [conv.RARO, conv.EFECTIVO, conv.SIN_COMISIONES, 999999999],
    })
    assert.equal(res.status, 422)
    const body = res.json()
    assert.equal(body.code, 'CONVENIOS_FUERA_DE_LA_LISTA')
    assert.deepEqual(body.convenio_ids, [conv.EFECTIVO, conv.SIN_COMISIONES, 999999999])
    assert.include(body.message, `${MARCA} EFECTIVO (es de la lista EFECTIVO)`)
    assert.include(
      body.message,
      `${MARCA} SIN_COMISIONES (no tiene comisiones RTM de asesor comercial en el período)`
    )
    assert.include(body.message, 'convenio 999999999 (no existe en esta sede)')
  })
})
