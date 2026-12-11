import { test } from '@japa/runner'
import Database from '@adonisjs/lucid/services/db'
import { DateTime } from 'luxon'
import Usuario from '#models/usuario'
import LiquidacionConvenioListado from '#models/liquidacion_convenio_listado'
import { filasListadoConvenios } from '#services/listado_convenio_service'
import {
  formatearPesos,
  generarPdfListadoConvenio,
  textoRuta,
  textoCedula,
  columnasDe,
} from '#services/listado_convenio_pdf'
import { conSede } from '#services/sede_scope'
import { invalidarCacheSedes } from '#middleware/sede_activa_middleware'

// Listado PDF de convenios (Liquidación RTM → sección Convenios).
//
// Dos sedes TEMPORALES creadas aquí (no Ibagué/Bogotá): así las pruebas no
// gastan consecutivos de sedes reales aunque se corran sobre una copia de
// producción. Datos de marzo de 2033. Todo se borra en el teardown.
// Las descargas van con fetch (cuerpo binario), como en
// facturacion_historial_filtros_e2e.spec.ts.

const MARCA = 'TLCP'
const R = { fecha_inicio: '2033-03-01', fecha_fin: '2033-03-31' }
const BASE = '/api/reportes-admin/liquidacion-rtm/convenios-listado'

let sedeA = 0
let sedeB = 0
let rtmServicioId = 0
let seq = 0
const asesores = { ana: 0, beto: 0 }
const ids = {
  usuarios: [] as number[],
  convenios: {} as Record<string, number>,
}

type Cabeceras = Record<string, string>

interface Respuesta {
  status: number
  header: (nombre: string) => string | null
  pdf: Buffer
  json: () => any
}

async function pedir(
  metodo: 'GET' | 'POST',
  ruta: string,
  headers: Cabeceras,
  body?: Record<string, unknown>
): Promise<Respuesta> {
  const r = await fetch(`http://${process.env.HOST}:${process.env.PORT}${ruta}`, {
    method: metodo,
    headers: { ...headers, 'Content-Type': 'application/json', 'Accept': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  })
  const crudo = Buffer.from(await r.arrayBuffer())
  return {
    status: r.status,
    header: (n) => r.headers.get(n),
    pdf: crudo,
    json: () => JSON.parse(crudo.toString('utf8')),
  }
}

async function crearSede(nombre: string) {
  const ciudad = await Database.from('ciudades').select('id').first()
  const [id] = await Database.table('sedes').insert({
    nombre,
    ciudad_id: ciudad.id,
    timezone: 'America/Bogota',
    activo: true,
    created_at: '2033-01-01 00:00:00',
    updated_at: '2033-01-01 00:00:00',
  })
  return Number(id)
}

async function actor(rol: string, sedeId: number) {
  const r = await Database.from('roles').where('nombre', rol).first()
  const u = await Usuario.create({
    nombres: 'TEST',
    apellidos: `${MARCA} ${rol}`,
    correo: `test.${MARCA.toLowerCase()}.${rol.toLowerCase()}.${sedeId}.${Date.now()}@test.local`,
    password: 'Test1234!Aa',
    rolId: r.id,
    sedeId,
  } as any)
  ids.usuarios.push(u.id)
  const token = await Usuario.accessTokens.create(u)
  return { id: u.id, h: { Authorization: `Bearer ${token.value!.release()}` } as Cabeceras }
}

async function crearAsesor(nombre: string, sedeId: number) {
  // sede: fixture en sede temporal del spec
  const [id] = await Database.table('agentes_captacions').insert({
    tipo: 'ASESOR_COMERCIAL',
    nombre: `${MARCA} ${nombre}`,
    activo: true,
    sede_id: sedeId,
  })
  return Number(id)
}

async function crearConvenio(
  clave: string,
  sedeId: number,
  extra: {
    metodo_pago?: string | null
    numero_metodo_pago?: string | null
    doc_numero?: string | null
  } = {}
) {
  // sede: fixture en sede temporal del spec
  const [id] = await Database.table('convenios').insert({
    tipo: 'TALLER',
    nombre: `${MARCA} ${clave}`,
    direccion: `CL ${clave} # 1-2`,
    ruta: '2',
    sub_ruta: '2 . 1',
    activo: true,
    sede_id: sedeId,
    metodo_pago: extra.metodo_pago === undefined ? 'EFECTIVO' : extra.metodo_pago,
    numero_metodo_pago: extra.numero_metodo_pago ?? null,
    doc_tipo: extra.doc_numero ? 'CC' : null,
    doc_numero: extra.doc_numero ?? null,
  })
  ids.convenios[clave] = Number(id)
  return Number(id)
}

/** Comisión RTM de un asesor comercial con convenio, con su dateo y turno (placa). */
async function crearComision(o: {
  sedeId: number
  funcionarioId: number
  asesorId: number
  convenioId: number
  placa: string
  fecha: string
  montoConvenio: number
  estado?: string
}) {
  seq++
  // sede: fixture en sede temporal del spec
  const [turnoId] = await Database.table('turnos_rtms').insert({
    sede_id: o.sedeId,
    funcionario_id: o.funcionarioId,
    servicio_id: rtmServicioId,
    fecha: o.fecha,
    hora_ingreso: '08:00:00',
    turno_numero: -97000 - seq,
    turno_numero_servicio: -97000 - seq,
    turno_codigo: `${MARCA}-${o.sedeId}-${seq}-${Date.now()}`,
    placa: o.placa,
    tipo_vehiculo: 'Liviano Particular',
    estado: 'finalizado',
  })
  // sede: fixture en sede temporal del spec
  const [dateoId] = await Database.table('captacion_dateos').insert({
    canal: 'ASESOR_COMERCIAL',
    origen: 'UI',
    agente_id: o.asesorId,
    convenio_id: o.convenioId,
    placa: o.placa,
    consumido_turno_id: turnoId,
    resultado: 'EXITOSO',
    detectado_por_convenio: false,
    limite_alcanzado: false,
    sede_id: o.sedeId,
  })
  // sede: fixture en sede temporal del spec
  await Database.table('comisiones').insert({
    captacion_dateo_id: dateoId,
    asesor_id: o.asesorId,
    convenio_id: o.convenioId,
    tipo_servicio: 'RTM',
    tipo_vehiculo: 'VEHICULO',
    base: 0,
    porcentaje: 0,
    monto: o.montoConvenio + 15000,
    monto_asesor: 15000,
    monto_convenio: o.montoConvenio,
    valor_nuevo_directo: 0,
    valor_rtm_moto: 0,
    valor_rtm_vehiculo: 0,
    porcentaje_comision_meta: 0,
    estado: o.estado ?? 'PENDIENTE',
    es_config: false,
    fecha_calculo: `${o.fecha} 10:00:00`,
    sede_id: o.sedeId,
  })
}

async function limpiar() {
  const sedes = [sedeA, sedeB].filter(Boolean)
  if (sedes.length) {
    // sede: todo lo de las sedes temporales del spec
    await Database.from('comisiones').whereIn('sede_id', sedes).delete()
    // sede: todo lo de las sedes temporales del spec
    await Database.from('captacion_dateos').whereIn('sede_id', sedes).delete()
    // sede: todo lo de las sedes temporales del spec
    await Database.from('turnos_rtms').whereIn('sede_id', sedes).delete()
    // sede: todo lo de las sedes temporales del spec
    await Database.from('convenios').whereIn('sede_id', sedes).delete()
    // sede: todo lo de las sedes temporales del spec
    await Database.from('agentes_captacions').whereIn('sede_id', sedes).delete()
    // sede: todo lo de las sedes temporales del spec
    await Database.from('liquidacion_convenio_listados').whereIn('sede_id', sedes).delete()
    // sede: todo lo de las sedes temporales del spec
    await Database.from('liquidacion_convenio_numeros').whereIn('sede_id', sedes).delete()
    // sede: todo lo de las sedes temporales del spec
    await Database.from('liquidacion_convenio_consecutivos').whereIn('sede_id', sedes).delete()
  }
  if (ids.usuarios.length) {
    await Database.from('auth_access_tokens').whereIn('tokenable_id', ids.usuarios).delete()
    // sede: usuarios creados por este spec
    await Database.from('usuarios').whereIn('id', ids.usuarios).delete()
  }
  if (sedes.length) await Database.from('sedes').whereIn('id', sedes).delete()
  invalidarCacheSedes()
}

/** Año de la serie de un PDF generado hoy (fecha de generación en Bogotá). */
const ANIO = DateTime.now().setZone('America/Bogota').year
const HOY = DateTime.now().setZone('America/Bogota').toISODate()

/** Último número de la serie única (sede, año) de este año; 0 si nunca generó. */
async function ultimo(sedeId: number): Promise<number> {
  // sede: contador de la sede temporal del spec
  const r = await Database.from('liquidacion_convenio_consecutivos')
    .where({ sede_id: sedeId, anio: ANIO })
    .first()
  return r ? Number(r.ultimo) : 0
}

/** [convenio_id, consecutivo] de cada fila, en el orden del PDF. */
function numerosDe(l: LiquidacionConvenioListado): [number, number][] {
  return l.convenios.map((f) => [f.convenio_id, f.consecutivo])
}

async function listadoDe(res: Respuesta) {
  return LiquidacionConvenioListado.querySinSede()
    .where('id', Number(res.header('x-listado-id')))
    .firstOrFail()
}

/** Número de páginas de un PDF de pdfkit (los diccionarios de objeto no van comprimidos). */
function paginas(pdf: Buffer): number {
  return (pdf.toString('latin1').match(/\/Type \/Page\b/g) ?? []).length
}

test.group('Listado PDF de convenios', (group) => {
  group.each.timeout(60_000)
  let admin: Awaited<ReturnType<typeof actor>>
  let gerB: Awaited<ReturnType<typeof actor>>

  group.setup(async () => {
    sedeA = await crearSede(`${MARCA} Sede A`)
    sedeB = await crearSede(`${MARCA} Sede B`)
    invalidarCacheSedes()
    const rtm = await Database.from('servicios').where('codigo_servicio', 'RTM').first()
    rtmServicioId = Number(rtm.id)
    admin = await actor('SUPER_ADMIN', sedeA)
    gerB = await actor('GERENCIA', sedeB)

    const ana = await crearAsesor('ANA', sedeA)
    const beto = await crearAsesor('BETO', sedeA)
    asesores.ana = ana
    asesores.beto = beto
    const carla = await crearAsesor('CARLA', sedeB)

    const ef1 = await crearConvenio('EF1', sedeA)
    const ef2 = await crearConvenio('EF2', sedeA)
    const tr1 = await crearConvenio('TR1', sedeA, {
      metodo_pago: 'TRANSFERENCIA',
      numero_metodo_pago: 'NEQUI 3001234567',
      doc_numero: '1098765432',
    })
    const ot1 = await crearConvenio('OT1', sedeA, { metodo_pago: null })
    const ot2 = await crearConvenio('OT2', sedeA, {
      metodo_pago: 'TARJETA',
      numero_metodo_pago: '4111',
    })
    const efb = await crearConvenio('EFB', sedeB)

    const a = { sedeId: sedeA, funcionarioId: admin.id }
    const c = (
      asesorId: number,
      convenioId: number,
      placa: string,
      fecha: string,
      montoConvenio: number,
      estado?: string
    ) => crearComision({ ...a, asesorId, convenioId, placa, fecha, montoConvenio, estado })

    // EF1: 2 asesores, 3 turnos, 2 placas distintas (TLC001 dos veces), 30.000.
    await c(ana, ef1, 'TLC001', '2033-03-02', 10000)
    await c(ana, ef1, 'TLC002', '2033-03-02', 10000)
    await c(beto, ef1, 'TLC001', '2033-03-05', 10000)
    // ANULADA y fuera del período: no cuentan.
    await c(ana, ef1, 'TLC003', '2033-03-06', 99999, 'ANULADA')
    await c(beto, ef2, 'TLC009', '2033-04-02', 77777)
    // EF2: 5.000 (PAGADA también cuenta).
    await c(beto, ef2, 'TLC004', '2033-03-07', 5000, 'PAGADA')
    // TR1: 2 placas, 16.000.
    await c(ana, tr1, 'TLC005', '2033-03-08', 8000)
    await c(ana, tr1, 'TLC006', '2033-03-08', 8000)
    // OTROS: sin método y TARJETA.
    await c(ana, ot1, 'TLC007', '2033-03-09', 7000)
    await c(beto, ot2, 'TLC008', '2033-03-09', 6000)
    // Sede B.
    await crearComision({
      sedeId: sedeB,
      funcionarioId: gerB.id,
      asesorId: carla,
      convenioId: efb,
      placa: 'TLC010',
      fecha: '2033-03-10',
      montoConvenio: 4000,
    })
  })
  group.teardown(limpiar)

  function generar(body: Record<string, unknown>, h: Cabeceras = admin.h) {
    return pedir('POST', `${BASE}/pdf`, h, { ...R, ...body })
  }

  test('filas: una por convenio, suma monto_convenio sin ANULADA, placas distintas y lista por método', async ({
    assert,
  }) => {
    const filas = await conSede([sedeA], async () =>
      filasListadoConvenios(R.fecha_inicio, R.fecha_fin)
    )
    const por = (clave: string) => filas.find((f) => f.convenio_id === ids.convenios[clave])!
    assert.lengthOf(filas, 5) // EF1, EF2, TR1, OT1, OT2 (EFB es de la sede B)

    const ef1 = por('EF1')
    assert.equal(ef1.tipo, 'EFECTIVO')
    assert.equal(ef1.turnos, 3)
    assert.equal(ef1.placas, 2)
    assert.equal(ef1.valor, 30000)
    assert.deepEqual(ef1.asesores, [`${MARCA} ANA`, `${MARCA} BETO`])
    assert.equal(ef1.direccion, 'CL EF1 # 1-2')
    assert.equal(ef1.sub_ruta, '2 . 1')

    assert.equal(por('EF2').valor, 5000)
    assert.equal(por('TR1').tipo, 'TRANSFERENCIA')
    assert.equal(por('TR1').numero_cuenta, 'NEQUI 3001234567')
    assert.equal(por('TR1').valor, 16000)
    assert.equal(por('OT1').tipo, 'OTROS')
    assert.isNull(por('OT1').metodo_pago)
    assert.equal(por('OT2').tipo, 'OTROS')
    assert.equal(por('OT2').metodo_pago, 'TARJETA')
  })

  test('genera el PDF de efectivo: numera el período entero (efectivo, transferencia, otros) y guarda la foto', async ({
    assert,
  }) => {
    const res = await generar({ tipo: 'EFECTIVO' })
    assert.equal(res.status, 200)
    assert.equal(res.header('content-type'), 'application/pdf')
    assert.include(res.header('content-disposition') ?? '', `Listado_convenios_efectivo_${HOY}.pdf`)
    assert.equal(res.header('x-consecutivo-desde'), '001')
    assert.equal(res.header('x-consecutivo-hasta'), '002')
    assert.equal(res.pdf.subarray(0, 5).toString(), '%PDF-')

    const l = await listadoDe(res)
    assert.equal(l.sedeId, sedeA)
    assert.equal(l.tipo, 'EFECTIVO')
    assert.equal(l.usuarioId, admin.id)
    // EF1 va con ANA (su asesor de más turnos) y EF2 con BETO → 001, 002.
    assert.deepEqual(numerosDe(l), [
      [ids.convenios.EF1, 1],
      [ids.convenios.EF2, 2],
    ])
    assert.isTrue(l.convenios.every((f) => f.anio === ANIO))
    assert.equal(l.total, 35000)
    assert.equal(l.totalPlacas, 3)
    assert.equal(l.periodoInicio.toISODate(), R.fecha_inicio)
    // Serie única: TR1 → 003, OT1 y OT2 → 004 y 005 ya quedaron numerados.
    assert.equal(await ultimo(sedeA), 5)
    assert.isNull(res.header('x-periodo-cerrado'))
    assert.isNull(res.header('x-consecutivos-liberados'))

    // Otro PDF del mismo rango y lista: mismos números, no gasta nada.
    const otro = await generar({ tipo: 'EFECTIVO' })
    assert.equal(otro.status, 200)
    assert.deepEqual(numerosDe(await listadoDe(otro)), numerosDe(l))
    assert.equal(await ultimo(sedeA), 5)

    // Solo uno de ellos: conserva el suyo.
    const solo = await generar({ tipo: 'EFECTIVO', convenio_ids: [ids.convenios.EF2] })
    assert.equal(solo.header('x-consecutivo-desde'), '002')
    assert.equal(solo.header('x-consecutivo-hasta'), '002')
    assert.equal(await ultimo(sedeA), 5)
  })

  test('otro rango de fechas continúa la serie; un rango que se cruza → 409 sin tocar nada', async ({
    assert,
  }) => {
    const antes = await ultimo(sedeA)
    const abril = { fecha_inicio: '2033-04-01', fecha_fin: '2033-04-30' }
    const res = await generar({ tipo: 'EFECTIVO', ...abril })
    assert.equal(res.status, 200)
    assert.deepEqual(numerosDe(await listadoDe(res)), [[ids.convenios.EF2, antes + 1]])
    // Regenerar exactamente ese rango conserva los números.
    const deNuevo = await generar({ tipo: 'EFECTIVO', ...abril })
    assert.deepEqual(numerosDe(await listadoDe(deNuevo)), numerosDe(await listadoDe(res)))
    assert.equal(await ultimo(sedeA), antes + 1)

    // La quincena 01–15 de marzo se cruza con marzo completo.
    const quincena = await generar({
      tipo: 'EFECTIVO',
      fecha_inicio: '2033-03-01',
      fecha_fin: '2033-03-15',
    })
    assert.equal(quincena.status, 409)
    assert.equal(quincena.json().code, 'PERIODO_SE_CRUZA')
    assert.include(quincena.json().message, '2033-03-01 a 2033-03-31')
    assert.equal(await ultimo(sedeA), antes + 1)
  })

  test('selección: solo los convenios pedidos; uno de otra lista → 422 sin gastar número', async ({
    assert,
  }) => {
    const antes = await ultimo(sedeA)
    const mezcla = await generar({
      tipo: 'TRANSFERENCIA',
      convenio_ids: [ids.convenios.TR1, ids.convenios.EF1],
    })
    assert.equal(mezcla.status, 422)
    assert.equal(mezcla.json().code, 'CONVENIOS_FUERA_DE_LA_LISTA')
    assert.equal(await ultimo(sedeA), antes)

    const ok = await generar({ tipo: 'TRANSFERENCIA', convenio_ids: [ids.convenios.TR1] })
    assert.equal(ok.status, 200)
    // Marzo ya no es el último período (está abril): cerrado, conserva sus números.
    assert.equal(ok.header('x-periodo-cerrado'), '1')
    assert.include(
      ok.header('content-disposition') ?? '',
      `Listado_convenios_transferencia_${HOY}.pdf`
    )
    const l = await listadoDe(ok)
    assert.deepEqual(numerosDe(l), [[ids.convenios.TR1, 3]])
    // La foto guarda la cédula del titular (convenios.doc_numero).
    assert.equal(l.convenios[0].cedula, '1098765432')
    assert.equal(l.total, 16000)

    const otros = await generar({ tipo: 'OTROS' })
    assert.equal(otros.status, 200)
    const lo = await listadoDe(otros)
    // Misma serie: OT1 y OT2 (por nombre) → 004, 005, después de transferencia.
    assert.deepEqual(numerosDe(lo), [
      [ids.convenios.OT1, 4],
      [ids.convenios.OT2, 5],
    ])
    assert.equal(await ultimo(sedeA), antes)
    assert.equal(lo.total, 13000)
  })

  test('lista vacía o datos inválidos → 422/400 sin gastar número', async ({ assert }) => {
    const antes = await ultimo(sedeA)
    const vacio = await generar({
      tipo: 'EFECTIVO',
      fecha_inicio: '2033-06-01',
      fecha_fin: '2033-06-30',
    })
    assert.equal(vacio.status, 422)
    assert.equal(vacio.json().code, 'LISTADO_VACIO')
    const invalidos = await Promise.all([
      generar({ tipo: 'NEQUI' }),
      generar({ tipo: 'EFECTIVO', convenio_ids: ['x'] }),
      generar({ tipo: 'EFECTIVO', fecha_inicio: '2033-04-01' }),
    ])
    assert.deepEqual(
      invalidos.map((r) => r.status),
      [400, 400, 400]
    )
    assert.equal(await ultimo(sedeA), antes)
  })

  test('"todas" las sedes → 400 al generar y al reimprimir por número, sin gastar números', async ({
    assert,
  }) => {
    const antes = await ultimo(sedeA)
    const todas = { ...admin.h, 'X-Sede-Id': 'todas' }
    const res = await generar({ tipo: 'EFECTIVO' }, todas)
    assert.equal(res.status, 400)
    const re = await pedir('GET', `${BASE}/reimprimir?tipo=EFECTIVO&consecutivo=1`, todas)
    assert.equal(re.status, 400)
    assert.equal(await ultimo(sedeA), antes)
  })

  test('reimprimir por id y por número de fila: mismo PDF byte a byte, mismos números, sin gastar', async ({
    assert,
  }) => {
    const original = await generar({ tipo: 'EFECTIVO' })
    assert.equal(original.status, 200)
    const id = Number(original.header('x-listado-id'))
    const gastados = await ultimo(sedeA)

    const porId = await pedir('GET', `${BASE}/${id}/pdf`, admin.h)
    assert.equal(porId.status, 200)
    assert.equal(porId.header('x-consecutivo-desde'), original.header('x-consecutivo-desde'))
    assert.equal(porId.header('x-consecutivo-hasta'), original.header('x-consecutivo-hasta'))
    assert.isTrue(porId.pdf.equals(original.pdf), 'por id: PDF distinto')

    // Por el número de cualquiera de sus filas → el PDF más reciente que la contiene.
    for (const n of [1, 2]) {
      const porNumero = await pedir(
        'GET',
        `${BASE}/reimprimir?tipo=EFECTIVO&consecutivo=${n}&anio=${ANIO}`,
        admin.h
      )
      assert.equal(porNumero.status, 200)
      assert.isTrue(porNumero.pdf.equals(original.pdf), `por número ${n}: PDF distinto`)
    }
    // Sin anio: el del año actual.
    const sinAnio = await pedir('GET', `${BASE}/reimprimir?tipo=EFECTIVO&consecutivo=1`, admin.h)
    assert.isTrue(sinAnio.pdf.equals(original.pdf))
    // Sin tipo: el número es único en la sede y el año.
    const sinTipo = await pedir('GET', `${BASE}/reimprimir?consecutivo=2&anio=${ANIO}`, admin.h)
    assert.isTrue(sinTipo.pdf.equals(original.pdf))

    // "todas" puede reimprimir por id (es lectura).
    const todas = await pedir('GET', `${BASE}/${id}/pdf`, { ...admin.h, 'X-Sede-Id': 'todas' })
    assert.equal(todas.status, 200)
    assert.isTrue(todas.pdf.equals(original.pdf))

    assert.equal(await ultimo(sedeA), gastados)

    const inexistente = await pedir(
      'GET',
      `${BASE}/reimprimir?tipo=EFECTIVO&consecutivo=9999`,
      admin.h
    )
    assert.equal(inexistente.status, 404)
    const otroAnio = await pedir(
      'GET',
      `${BASE}/reimprimir?tipo=EFECTIVO&consecutivo=1&anio=${ANIO - 1}`,
      admin.h
    )
    assert.equal(otroAnio.status, 404)
  })

  test('renumerar el período abierto no cambia los PDF guardados: por id, mismo PDF byte a byte', async ({
    assert,
  }) => {
    const mayo = { fecha_inicio: '2033-05-01', fecha_fin: '2033-05-31' }
    const a = { sedeId: sedeA, funcionarioId: admin.id }
    await crearComision({
      ...a,
      asesorId: asesores.ana,
      convenioId: ids.convenios.EF1,
      placa: 'TLC011',
      fecha: '2033-05-03',
      montoConvenio: 9000,
    })
    await crearComision({
      ...a,
      asesorId: asesores.beto,
      convenioId: ids.convenios.EF2,
      placa: 'TLC012',
      fecha: '2033-05-04',
      montoConvenio: 8000,
    })
    const base = await ultimo(sedeA)

    const original = await generar({ tipo: 'EFECTIVO', ...mayo })
    assert.equal(original.status, 200)
    const id = Number(original.header('x-listado-id'))
    assert.deepEqual(numerosDe(await listadoDe(original)), [
      [ids.convenios.EF1, base + 1],
      [ids.convenios.EF2, base + 2],
    ])

    // Se anula la comisión de EF1 en mayo: sale del período (abierto).
    // sede: fixture en sede temporal del spec
    await Database.from('comisiones')
      .where({ sede_id: sedeA, convenio_id: ids.convenios.EF1 })
      .whereRaw('DATE(fecha_calculo) BETWEEN ? AND ?', [mayo.fecha_inicio, mayo.fecha_fin])
      .update({ estado: 'ANULADA' })
    const renumerado = await generar({ tipo: 'EFECTIVO', ...mayo })
    assert.equal(renumerado.status, 200)
    assert.equal(renumerado.header('x-consecutivos-liberados'), '1')
    assert.equal(renumerado.header('x-consecutivos-corridos'), '1')
    assert.deepEqual(numerosDe(await listadoDe(renumerado)), [[ids.convenios.EF2, base + 1]])
    assert.equal(await ultimo(sedeA), base + 1)

    // El PDF guardado antes no cambia: mismos bytes y mismos números.
    const porId = await pedir('GET', `${BASE}/${id}/pdf`, admin.h)
    assert.isTrue(porId.pdf.equals(original.pdf), 'por id: PDF distinto tras renumerar')
    assert.equal(porId.header('x-consecutivo-desde'), original.header('x-consecutivo-desde'))
    assert.equal(porId.header('x-consecutivo-hasta'), original.header('x-consecutivo-hasta'))
    // Por número: el número vigente da el PDF nuevo; el que ya no existe, el guardado.
    const vigente = await pedir(
      'GET',
      `${BASE}/reimprimir?consecutivo=${base + 1}&anio=${ANIO}`,
      admin.h
    )
    assert.isTrue(vigente.pdf.equals(renumerado.pdf))
    const liberado = await pedir(
      'GET',
      `${BASE}/reimprimir?consecutivo=${base + 2}&anio=${ANIO}`,
      admin.h
    )
    assert.isTrue(liberado.pdf.equals(original.pdf))
  })

  test('aislamiento por sede: la sede B numera aparte, solo ve lo suyo y no reimprime lo de A', async ({
    assert,
  }) => {
    const deA = await generar({ tipo: 'TRANSFERENCIA' })
    assert.equal(deA.status, 200)

    const b = await generar({ tipo: 'EFECTIVO' }, gerB.h)
    assert.equal(b.status, 200)
    assert.equal(b.header('x-consecutivo-desde'), '001')
    const lb = await listadoDe(b)
    assert.equal(lb.sedeId, sedeB)
    assert.deepEqual(numerosDe(lb), [[ids.convenios.EFB, 1]])

    // Un convenio de la sede A no está en la lista de B.
    const ajeno = await generar({ tipo: 'EFECTIVO', convenio_ids: [ids.convenios.EF1] }, gerB.h)
    assert.equal(ajeno.status, 422)

    const reA = await pedir('GET', `${BASE}/${deA.header('x-listado-id')}/pdf`, gerB.h)
    assert.equal(reA.status, 404)
  })

  test('PDF: una página si cabe; si no, sigue en más páginas; determinista', async ({ assert }) => {
    const fila = (i: number, nombreAsesor: string) => ({
      consecutivo: i,
      anio: 2033,
      convenio_id: i,
      convenio_nombre: `CONVENIO ${String(i).padStart(3, '0')}`,
      asesores: [nombreAsesor],
      direccion: 'CARRERA 5 # 10-20 BARRIO CENTRO',
      ruta: '3',
      sub_ruta: '3 . 12',
      numero_cuenta: 'NEQUI 3000000000',
      metodo_pago: 'EFECTIVO',
      turnos: 2,
      placas: 2,
      valor: 20000,
    })
    const base = {
      fecha: DateTime.fromISO('2033-03-31T15:30:00'),
      periodoInicio: DateTime.fromISO('2033-03-01'),
      periodoFin: DateTime.fromISO('2033-03-31'),
      sedeNombre: 'Sede de prueba',
    }
    const corto = await generarPdfListadoConvenio({
      ...base,
      tipo: 'EFECTIVO',
      convenios: [fila(1, 'ANA'), fila(2, 'BETO')],
    })
    assert.equal(paginas(corto), 1)

    const largo = await generarPdfListadoConvenio({
      ...base,
      tipo: 'EFECTIVO',
      convenios: Array.from({ length: 90 }, (_, i) => fila(i + 1, i < 60 ? 'ANA' : 'BETO')),
    })
    assert.isAtLeast(paginas(largo), 3)

    const transf = await generarPdfListadoConvenio({
      ...base,
      tipo: 'TRANSFERENCIA',
      convenios: Array.from({ length: 90 }, (_, i) => fila(i + 1, 'ANA')),
    })
    assert.isAtLeast(paginas(transf), 2)

    // Mismos datos → mismo archivo.
    const otraVez = await generarPdfListadoConvenio({
      ...base,
      tipo: 'EFECTIVO',
      convenios: [fila(1, 'ANA'), fila(2, 'BETO')],
    })
    assert.isTrue(corto.equals(otraVez))
  })

  test('ruta: con sub_ruta si existe, sin repetir la ruta', ({ assert }) => {
    assert.equal(textoRuta({ ruta: '1', sub_ruta: '1 . 2' }), '1 . 2')
    assert.equal(textoRuta({ ruta: '1', sub_ruta: '1.15' }), '1.15')
    assert.equal(textoRuta({ ruta: '1', sub_ruta: '12 . 3' }), '1 · 12 . 3')
    assert.equal(textoRuta({ ruta: '5', sub_ruta: 'IBAGUE' }), '5 · IBAGUE')
    assert.equal(textoRuta({ ruta: 'INT', sub_ruta: null }), 'INT')
    assert.equal(textoRuta({ ruta: null, sub_ruta: null }), '—')
  })

  test('columna Cédula solo en TRANSFERENCIA, entre Convenio y Número de cuenta; anchos de la hoja', ({
    assert,
  }) => {
    const titulos = (t: 'EFECTIVO' | 'TRANSFERENCIA' | 'OTROS') =>
      columnasDe(t).map((c) => c.titulo)
    assert.deepEqual(titulos('TRANSFERENCIA'), [
      'N.º',
      'Convenio',
      'Cédula',
      'Número de cuenta',
      'Ruta',
      'Placas',
      'Valor a cancelar',
    ])
    assert.deepEqual(titulos('EFECTIVO'), [
      'N.º',
      'Convenio',
      'Dirección',
      'Ruta',
      'Placas',
      'Valor a cancelar',
    ])
    assert.deepEqual(titulos('OTROS'), [
      'N.º',
      'Convenio',
      'Método',
      'Número de cuenta',
      'Ruta',
      'Placas',
      'Valor a cancelar',
    ])
    for (const t of ['EFECTIVO', 'TRANSFERENCIA', 'OTROS'] as const) {
      assert.equal(
        columnasDe(t).reduce((acc, c) => acc + c.ancho, 0),
        532,
        `anchos de ${t}`
      )
    }
  })

  test('cédula: valor del titular, "—" si falta (fotos viejas) y "Pendiente" si es inventada', ({
    assert,
  }) => {
    assert.equal(textoCedula({ cedula: '1098765432' }), '1098765432')
    assert.equal(textoCedula({ cedula: ' 900123456 ' }), '900123456')
    assert.equal(textoCedula({ cedula: null }), '—')
    assert.equal(textoCedula({ cedula: '' }), '—')
    assert.equal(textoCedula({}), '—') // foto guardada antes de existir el campo
    assert.equal(textoCedula({ cedula: '9999000001' }), 'Pendiente')
  })

  test('foto vieja sin cédula: el PDF de transferencia se dibuja sin fallar', async ({
    assert,
  }) => {
    // Fila tal como quedaba en la foto antes del 2026-12-10 (sin "cedula").
    const filaVieja = {
      consecutivo: 1,
      anio: 2026,
      convenio_id: 1,
      convenio_nombre: 'CONVENIO VIEJO',
      asesores: ['ANA'],
      direccion: null,
      ruta: '2',
      sub_ruta: null,
      numero_cuenta: 'NEQUI 3000000000',
      metodo_pago: 'TRANSFERENCIA',
      turnos: 1,
      placas: 1,
      valor: 10000,
    }
    const datos = {
      tipo: 'TRANSFERENCIA' as const,
      fecha: DateTime.fromISO('2026-12-10T09:34:19'),
      periodoInicio: DateTime.fromISO('2026-12-01'),
      periodoFin: DateTime.fromISO('2026-12-07'),
      sedeNombre: 'Sede de prueba',
      convenios: [filaVieja],
    }
    const pdf = await generarPdfListadoConvenio(datos)
    assert.equal(pdf.subarray(0, 5).toString(), '%PDF-')
    assert.equal(paginas(pdf), 1)
    // Y sigue siendo determinista.
    assert.isTrue(pdf.equals(await generarPdfListadoConvenio(datos)))
  })

  test('formato de pesos con punto de miles', ({ assert }) => {
    assert.equal(formatearPesos(80000), '$ 80.000')
    assert.equal(formatearPesos(1234567), '$ 1.234.567')
    assert.equal(formatearPesos(500), '$ 500')
    assert.equal(formatearPesos(0), '$ 0')
  })
})
