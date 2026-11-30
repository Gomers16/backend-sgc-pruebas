// app/services/dateo_tele_service.ts
//
// Dateos de Telemercadeo (2026-11-30): qué dateo cuenta como de Telemercadeo,
// su gestión y ciclo (trazabilidad) y qué campos no se pueden cambiar.
//
// Un dateo es de Telemercadeo si es canal TELE, si su agente es
// ASESOR_TELEMERCADEO (dateoSinComision) o si salió de una gestión
// (telemercadeo_gestiones.captacion_dateo_id). Esos dateos no generan
// comisión, no se re-datean, no cambian canal/agente/convenio/descuento/avance
// por PUT (409 TELE_DATEO_NO_EDITABLE) y no se borran si tienen gestión o
// turno (409 DATEO_TELE_NO_BORRABLE). Los dateos comerciales no cambian.

import Database from '@adonisjs/lucid/services/db'
import type { TransactionClientContract } from '@adonisjs/lucid/types/database'
import type CaptacionDateo from '#models/captacion_dateo'
import { dateoSinComision } from '#services/comision_tele_service'

export const CODIGO_TELE_DATEO_NO_EDITABLE = 'TELE_DATEO_NO_EDITABLE'
export const CODIGO_DATEO_TELE_NO_BORRABLE = 'DATEO_TELE_NO_BORRABLE'

const CANALES = ['FACHADA', 'ASESOR_COMERCIAL', 'ASESOR_CONVENIO', 'TELE', 'REDES']

/** Carga el agente del dateo si no viene precargado (lo necesita dateoSinComision). */
export async function cargarAgenteSiFalta(dateo: CaptacionDateo): Promise<CaptacionDateo> {
  if (dateo.agenteId && !(dateo.$preloaded as any)?.agente) await dateo.load('agente')
  return dateo
}

/** Id de la gestión de Telemercadeo vinculada al dateo (o null). */
export async function gestionIdDelDateo(
  dateoId: number,
  client?: TransactionClientContract
): Promise<number | null> {
  // sede: gestión ligada por FK al dateo ya leído en la sede activa
  const q = (client ?? Database).from('telemercadeo_gestiones').where('captacion_dateo_id', dateoId)
  const fila = await q.select('id').first()
  return fila ? Number(fila.id) : null
}

/** Gestión por dateo, en lote (listado). */
export async function gestionesPorDateo(dateoIds: number[]): Promise<Map<number, number>> {
  if (!dateoIds.length) return new Map()
  // sede: gestiones ligadas por FK a dateos ya filtrados por sede
  const filas = await Database.from('telemercadeo_gestiones')
    .whereIn('captacion_dateo_id', dateoIds)
    .select('id', 'captacion_dateo_id')
  return new Map(filas.map((f: any) => [Number(f.captacion_dateo_id), Number(f.id)]))
}

export interface OrigenTeleResumen {
  id: number
  codigo: string
  nombre: string
}

/** Orígenes de Telemercadeo por id (catálogo global, sin sede), en lote. */
export async function origenesTelePorId(ids: unknown[]): Promise<Map<number, OrigenTeleResumen>> {
  const uniq = [...new Set(ids.map(Number).filter((n) => Number.isInteger(n) && n > 0))]
  if (!uniq.length) return new Map()
  // sede: catálogo global (telemercadeo_origenes no tiene sede)
  const filas = await Database.from('telemercadeo_origenes')
    .whereIn('id', uniq)
    .select('id', 'codigo', 'nombre')
  return new Map(
    filas.map((f: any) => [Number(f.id), { id: Number(f.id), codigo: f.codigo, nombre: f.nombre }])
  )
}

export interface GestionDelDateo {
  id: number
  created_at: string | null
  usuario_id: number
  usuario_nombre: string | null
  agente_id: number
  medio: string
  resultado: string
  numero_en_ciclo: number
  placa: string
  ciclo: {
    id: number
    numero_gestiones: number
    abierto: boolean
    cerrado_motivo: string | null
    cerrado_at: string | null
  } | null
}

const fechaSql = (v: unknown): string | null => {
  if (v === null || v === undefined) return null
  if (v instanceof Date) return v.toISOString()
  return String(v)
}

/** Resumen de la gestión (y su ciclo) que originó el dateo, para el detalle. */
export async function gestionDelDateo(dateoId: number): Promise<GestionDelDateo | null> {
  // sede: gestión ligada por FK al dateo ya leído en la sede activa
  const g = await Database.from('telemercadeo_gestiones as g')
    .leftJoin('usuarios as u', 'u.id', 'g.usuario_id')
    .leftJoin('telemercadeo_ciclos as c', 'c.id', 'g.ciclo_id') // sede: join por FK de la gestión
    .where('g.captacion_dateo_id', dateoId)
    .select(
      'g.id',
      'g.created_at',
      'g.usuario_id',
      'g.agente_id',
      'g.medio',
      'g.resultado',
      'g.numero_en_ciclo',
      'g.placa',
      'u.nombres as u_nombres',
      'u.apellidos as u_apellidos',
      'c.id as c_id',
      'c.numero_gestiones as c_numero_gestiones',
      'c.abierto_key as c_abierto_key',
      'c.cerrado_motivo as c_cerrado_motivo',
      'c.cerrado_at as c_cerrado_at'
    )
    .first()
  if (!g) return null
  const nombre = [g.u_nombres, g.u_apellidos].filter(Boolean).join(' ').trim()
  return {
    id: Number(g.id),
    created_at: fechaSql(g.created_at),
    usuario_id: Number(g.usuario_id),
    usuario_nombre: nombre || null,
    agente_id: Number(g.agente_id),
    medio: g.medio,
    resultado: g.resultado,
    numero_en_ciclo: Number(g.numero_en_ciclo),
    placa: g.placa,
    ciclo: g.c_id
      ? {
          id: Number(g.c_id),
          numero_gestiones: Number(g.c_numero_gestiones),
          abierto: g.c_abierto_key !== null && Boolean(g.c_abierto_key),
          cerrado_motivo: g.c_cerrado_motivo ?? null,
          cerrado_at: fechaSql(g.c_cerrado_at),
        }
      : null,
  }
}

/** ¿El dateo es de Telemercadeo? (canal TELE, agente de Telemercadeo o con gestión). */
export async function esDateoTelemercadeo(dateo: CaptacionDateo): Promise<boolean> {
  await cargarAgenteSiFalta(dateo)
  if (dateoSinComision(dateo)) return true
  return (await gestionIdDelDateo(dateo.id)) !== null
}

const numeroOpcional = (v: unknown): number | null => {
  if (v === undefined || v === null || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

export interface EntradaCamposProtegidos {
  canal?: unknown
  agente_id?: unknown
  convenio_id?: unknown
  descuento_id?: unknown
  es_avance?: unknown
}

/**
 * Campos protegidos que la petición CAMBIA respecto al dateo (no basta con
 * que vengan: el front manda todos los campos al guardar). Misma lectura de
 * cada campo que update().
 */
export function cambiosProtegidosTele(
  actual: {
    canal: string
    agenteId: number | null
    convenioId: number | null
    descuentoId: number | null
    esAvance: boolean | null
  },
  e: EntradaCamposProtegidos
): string[] {
  const cambios: string[] = []

  if (e.canal !== undefined && e.canal !== null && e.canal !== '') {
    const up = String(e.canal).toUpperCase()
    let destino = actual.canal
    if (up === 'ASESOR') {
      if (actual.canal !== 'ASESOR_COMERCIAL' && actual.canal !== 'ASESOR_CONVENIO') {
        destino = 'ASESOR_COMERCIAL'
      }
    } else if (CANALES.includes(up)) {
      destino = up
    }
    if (destino !== actual.canal) cambios.push('canal')
  }

  const agente = numeroOpcional(e.agente_id)
  if (agente !== null && agente !== actual.agenteId) cambios.push('agente_id')

  const nulable = (raw: unknown, actualValor: number | null, nombre: string) => {
    if (raw === undefined) return
    if (raw === null || raw === '') {
      if (actualValor !== null) cambios.push(nombre)
      return
    }
    const n = numeroOpcional(raw)
    if (n !== null && n !== actualValor) cambios.push(nombre)
  }
  nulable(e.convenio_id, actual.convenioId, 'convenio_id')
  nulable(e.descuento_id, actual.descuentoId, 'descuento_id')

  if (e.es_avance !== undefined) {
    const nuevo = e.es_avance === true || e.es_avance === 'true' || e.es_avance === 1
    if (nuevo !== Boolean(actual.esAvance)) cambios.push('es_avance')
  }
  return cambios
}
