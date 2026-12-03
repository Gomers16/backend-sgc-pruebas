import { test } from '@japa/runner'
import Database from '@adonisjs/lucid/services/db'
import Usuario from '#models/usuario'

// Multi-sede — el agente de captación sigue la sede de su usuario.
//
// Telemercadeo (resumen "Por asesor", selector de asesores) filtra por
// agentes_captacions.sede_id. Al cambiar la sede del usuario, su agente tiene
// que cambiar con él, sin crear otro agente, aunque la sesión desde la que se
// edita no vea al agente (el modelo AgenteCaptacion filtra por sede activa).

const IBAGUE = 1
const BOGOTA = 2
const MARCA = 'test.agsede.'

async function crearUsuario(rol: string, sedeId: number, etiqueta: string) {
  const r = await Database.from('roles').where('nombre', rol).first()
  return Usuario.create({
    nombres: 'TEST',
    apellidos: `AGSEDE ${etiqueta}`,
    correo: `${MARCA}${etiqueta.toLowerCase()}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}@test.local`,
    password: 'Test1234!Aa',
    rolId: r.id,
    sedeId,
  } as any)
}

/** Agente insertado directo en una sede dada (como quedó el de producción). */
async function crearAgente(usuarioId: number, tipo: string, sedeId: number) {
  const [id] = await Database.table('agentes_captacions').insert({
    tipo,
    usuario_id: usuarioId,
    nombre: `TEST AGSEDE agente ${usuarioId}`,
    activo: true,
    sede_id: sedeId,
    created_at: new Date(),
    updated_at: new Date(),
  })
  return Number(id)
}

const agentesDe = (usuarioId: number) =>
  Database.from('agentes_captacions')
    .where('usuario_id', usuarioId)
    .select('id', 'sede_id', 'tipo', 'nombre')

async function limpiar() {
  const us = await Database.from('usuarios').where('correo', 'like', `${MARCA}%`).select('id')
  const ids = us.map((u: any) => u.id)
  if (!ids.length) return
  await Database.from('usuarios').whereIn('id', ids).update({ agente_id: null })
  await Database.from('agentes_captacions').whereIn('usuario_id', ids).delete()
  await Database.from('auth_access_tokens').whereIn('tokenable_id', ids).delete()
  await Database.from('usuarios').whereIn('id', ids).delete()
}

test.group('Multi-sede · el agente sigue la sede del usuario', (group) => {
  group.each.timeout(120_000)
  let h: Record<string, string> = {}

  group.setup(async () => {
    await limpiar()
    const gerencia = await crearUsuario('GERENCIA', IBAGUE, 'gerencia')
    const acceso = await Usuario.accessTokens.create(gerencia)
    h = { Authorization: `Bearer ${acceso.value!.release()}` }
  })
  group.teardown(limpiar)

  test('cambiar la sede del usuario cambia la de su agente, sin crear otro', async ({
    client,
    assert,
  }) => {
    // Como Stephany: rol COMERCIAL, agente de Telemercadeo en Bogotá.
    const u = await crearUsuario('COMERCIAL', BOGOTA, 'traslado')
    const agenteId = await crearAgente(u.id, 'ASESOR_TELEMERCADEO', BOGOTA)

    const res = await client
      .put(`/api/usuarios/${u.id}`)
      .headers({ ...h, 'X-Sede-Id': String(BOGOTA) })
      .json({ sedeId: IBAGUE })
    assert.equal(res.status(), 200, JSON.stringify(res.body()))

    const usuario = await Database.from('usuarios').where('id', u.id).first()
    assert.equal(Number(usuario.sede_id), IBAGUE)
    const agentes = await agentesDe(u.id)
    assert.lengthOf(agentes, 1, 'no se crea un agente nuevo')
    assert.equal(Number(agentes[0].id), agenteId)
    assert.equal(Number(agentes[0].sede_id), IBAGUE)
    assert.equal(agentes[0].tipo, 'ASESOR_TELEMERCADEO')

    // El selector de asesores de Telemercadeo lo muestra en Ibagué y no en Bogotá.
    const enIbague = await client
      .get('/api/telemercadeo/asesores')
      .headers({ ...h, 'X-Sede-Id': String(IBAGUE) })
    const enBogota = await client
      .get('/api/telemercadeo/asesores')
      .headers({ ...h, 'X-Sede-Id': String(BOGOTA) })
    assert.equal(enIbague.status(), 200)
    assert.include(
      enIbague.body().data.map((a: any) => a.id),
      agenteId
    )
    assert.notInclude(
      enBogota.body().data.map((a: any) => a.id),
      agenteId
    )
  })

  test('editar desde una sesión que no ve al agente lo encuentra y lo alinea, sin duplicar', async ({
    client,
    assert,
  }) => {
    // Usuario en Bogotá con su agente desalineado en Ibagué: desde la sesión
    // de Bogotá el modelo AgenteCaptacion no lo ve.
    const u = await crearUsuario('COMERCIAL', BOGOTA, 'sesion')
    const agenteId = await crearAgente(u.id, 'ASESOR_COMERCIAL', IBAGUE)

    const res = await client
      .put(`/api/usuarios/${u.id}`)
      .headers({ ...h, 'X-Sede-Id': String(BOGOTA) })
      .json({ apellidos: 'AGSEDE sesion editado' })
    assert.equal(res.status(), 200, JSON.stringify(res.body()))

    const agentes = await agentesDe(u.id)
    assert.lengthOf(agentes, 1, 'no se crea un agente nuevo')
    assert.equal(Number(agentes[0].id), agenteId)
    assert.equal(agentes[0].nombre, 'TEST AGSEDE sesion editado', 'el agente se actualizó')
    assert.equal(Number(agentes[0].sede_id), BOGOTA)
    const usuario = await Database.from('usuarios').where('id', u.id).first()
    assert.equal(Number(usuario.agente_id), agenteId)
  })
})
