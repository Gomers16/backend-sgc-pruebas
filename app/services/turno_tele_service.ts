// app/services/turno_tele_service.ts
//
// Turno con canal Telemercadeo (TELE) creado o editado en Crear/Editar turno
// (2026-11-30). No se crea dateo: el turno queda atribuido a Telemercadeo con
// su asesor (agente_captacion_id, ASESOR_TELEMERCADEO activo) y su origen
// (telemercadeo_origen_id, migración 1822). Sin comisión (canal TELE).
//
// Si el turno tiene dateo vinculado, los reportes cuentan por el dateo; si
// no, es un "turno directo" (telemercadeo_resumen_service.ts::turnosDirectosPor).

import Database from '@adonisjs/lucid/services/db'
import { aplicarSede } from '#services/sede_scope'

export const CODIGO_TELE_REQUIERE_ASESOR_Y_ORIGEN = 'TELE_REQUIERE_ASESOR_Y_ORIGEN'
export const CODIGO_ASESOR_NO_TELEMERCADEO = 'ASESOR_NO_TELEMERCADEO'
export const CODIGO_ORIGEN_INVALIDO = 'ORIGEN_INVALIDO'

/** Agente activo: activo y, si tiene usuario, usuario activo (mismo criterio que agentes_captacion). */
const AGENTE_ACTIVO_SQL = `(agentes_captacions.activo = TRUE AND (agentes_captacions.usuario_id IS NULL OR LOWER(usuarios.estado) = 'activo'))`

let columnaVista = false
/** ¿Está aplicada la migración 1822 (turnos_rtms.telemercadeo_origen_id)? Solo se recuerda el sí. */
export async function columnaOrigenTurno(): Promise<boolean> {
  if (columnaVista) return true
  const r = await Database.rawQuery(
    `SELECT COUNT(*) AS n FROM information_schema.columns
      WHERE table_schema = DATABASE() AND table_name = 'turnos_rtms'
        AND column_name = 'telemercadeo_origen_id'`
  )
  columnaVista = Number(r[0][0].n) > 0
  return columnaVista
}

/** Solo para tests: simula que la migración 1822 no está aplicada. */
let forzarSinColumna = false
export function __simularSinColumnaOrigenTurno(v: boolean) {
  forzarSinColumna = v
}

const numero = (v: unknown): number | null => {
  if (v === undefined || v === null || v === '') return null
  const n = Number(v)
  return Number.isInteger(n) && n > 0 ? n : null
}

export type ResultadoTeleTurno =
  | { ok: true; agenteId: number; origenId: number }
  | { ok: false; status: 400; body: { code: string; message: string } }

/** Solo el origen: obligatorio y activo en el catálogo. */
export async function validarOrigenTele(
  origenRaw: unknown
): Promise<
  | { ok: true; origenId: number }
  | { ok: false; status: 400; body: { code: string; message: string } }
> {
  const origenId = numero(origenRaw)
  if (origenId === null) {
    return {
      ok: false,
      status: 400,
      body: {
        code: CODIGO_TELE_REQUIERE_ASESOR_Y_ORIGEN,
        message: 'Con canal Telemercadeo, el origen es obligatorio.',
      },
    }
  }
  // sede: catálogo global (telemercadeo_origenes no tiene sede)
  const origen = await Database.from('telemercadeo_origenes')
    .where('id', origenId)
    .where('activo', true)
    .first()
  if (!origen) {
    return {
      ok: false,
      status: 400,
      body: { code: CODIGO_ORIGEN_INVALIDO, message: 'El origen no existe o está inactivo.' },
    }
  }
  return { ok: true, origenId }
}

/** true si falta la migración 1822 (o un test la simula ausente). */
export async function faltaColumnaOrigenTurno(): Promise<boolean> {
  return forzarSinColumna || !(await columnaOrigenTurno())
}

/**
 * Valida asesor y origen de un turno de Telemercadeo: ambos obligatorios, el
 * asesor ASESOR_TELEMERCADEO activo de la sede activa y el origen activo.
 */
export async function validarTeleTurno(
  agenteRaw: unknown,
  origenRaw: unknown
): Promise<ResultadoTeleTurno> {
  const agenteId = numero(agenteRaw)
  const origenId = numero(origenRaw)
  if (agenteId === null || origenId === null) {
    return {
      ok: false,
      status: 400,
      body: {
        code: CODIGO_TELE_REQUIERE_ASESOR_Y_ORIGEN,
        message: 'Con canal Telemercadeo, el asesor de Telemercadeo y el origen son obligatorios.',
      },
    }
  }
  // sede: aplicarSede abajo
  const q = Database.from('agentes_captacions')
    .leftJoin('usuarios', 'usuarios.id', 'agentes_captacions.usuario_id') // sede: join por FK del agente
    .where('agentes_captacions.id', agenteId)
    .where('agentes_captacions.tipo', 'ASESOR_TELEMERCADEO')
    .whereRaw(AGENTE_ACTIVO_SQL)
  aplicarSede(q, 'agentes_captacions.sede_id')
  const agente = await q.select('agentes_captacions.id').first()
  if (!agente) {
    return {
      ok: false,
      status: 400,
      body: {
        code: CODIGO_ASESOR_NO_TELEMERCADEO,
        message: 'El asesor elegido no es un asesor de Telemercadeo activo de esta sede.',
      },
    }
  }
  const resOrigen = await validarOrigenTele(origenId)
  if (!resOrigen.ok) return resOrigen
  return { ok: true, agenteId, origenId }
}

/**
 * Opciones del selector de Crear/Editar turno: asesores de Telemercadeo
 * activos de la sede activa y orígenes activos. Solo id y nombre.
 */
export async function opcionesTelemercadeoTurno() {
  // sede: aplicarSede abajo
  const q = Database.from('agentes_captacions')
    .leftJoin('usuarios', 'usuarios.id', 'agentes_captacions.usuario_id') // sede: join por FK del agente
    .where('agentes_captacions.tipo', 'ASESOR_TELEMERCADEO')
    .whereRaw(AGENTE_ACTIVO_SQL)
    .orderBy('agentes_captacions.nombre')
  aplicarSede(q, 'agentes_captacions.sede_id')
  const asesores = await q.select('agentes_captacions.id', 'agentes_captacions.nombre')
  // sede: catálogo global (telemercadeo_origenes no tiene sede)
  const origenes = await Database.from('telemercadeo_origenes')
    .where('activo', true)
    .orderBy('orden')
    .select('id', 'nombre')
  return {
    asesores: asesores.map((a: any) => ({ id: Number(a.id), nombre: a.nombre })),
    origenes: origenes.map((o: any) => ({ id: Number(o.id), nombre: o.nombre })),
  }
}
