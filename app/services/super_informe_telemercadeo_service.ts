// app/services/super_informe_telemercadeo_service.ts
//
// Súper Informe → sección 9 "Telemercadeo". No calcula nada propio: llama a
// resumenTelemercadeo() (la misma función de GET /api/telemercadeo/resumen,
// "Control de Telemercadeo → Resumen") con el rango del informe y la sede
// activa (aplicarSede dentro del servicio; "todas" incluido), y proyecta
// solo los conteos y tasas. Sin metas, comisiones ni dinero: Telemercadeo no
// genera comisión.
//
// Turnos: con dateo cuentan por el dateo; sin dateo, los "turnos directos" de
// Telemercadeo (asesor y origen del turno, migración 1822) suman a turnos.
// Los turnos viejos "Call Center" sin asesor ni origen no entran.

import { parseRango, resumenTelemercadeo } from '#services/telemercadeo_resumen_service'

export interface ConteosTele {
  gestiones: number
  dateos: number
  exitosos: number
  turnos: number
  /** De `turnos`, los turnos directos (canal TELE sin dateo, con asesor y origen). */
  turnos_directos: number
  tasa_dateo: number | null
  tasa_exito_sobre_dateos: number | null
  tasa_exito_sobre_gestiones: number | null
  tasa_turno_sobre_gestiones: number | null
}

export interface SeccionTelemercadeo {
  fecha_inicio: string
  fecha_fin: string
  /** false si el rango no se puede calcular (mismo tope que Control: 2 años). */
  disponible: boolean
  motivo: string | null
  /** true si gestiones, dateos, exitosos y turnos son 0 en el período. */
  sin_datos: boolean
  totales: ConteosTele | null
  por_asesor: (ConteosTele & { agente_id: number; nombre: string; activo: boolean })[]
  por_origen: (ConteosTele & { origen_id: number; codigo: string; nombre: string })[]
  por_medio: (ConteosTele & { medio: string })[]
}

type Resumen = Awaited<ReturnType<typeof resumenTelemercadeo>>

const conteos = (c: any): ConteosTele => ({
  gestiones: Number(c?.gestiones ?? 0),
  dateos: Number(c?.dateos ?? 0),
  exitosos: Number(c?.exitosos ?? 0),
  turnos: Number(c?.turnos ?? 0),
  turnos_directos: Number(c?.turnos_directos ?? 0),
  tasa_dateo: c?.tasa_dateo ?? null,
  tasa_exito_sobre_dateos: c?.tasa_exito_sobre_dateos ?? null,
  tasa_exito_sobre_gestiones: c?.tasa_exito_sobre_gestiones ?? null,
  tasa_turno_sobre_gestiones: c?.tasa_turno_sobre_gestiones ?? null,
})

const vacio = (c: ConteosTele) =>
  c.gestiones === 0 && c.dateos === 0 && c.exitosos === 0 && c.turnos === 0

/** Proyección pura del resumen de Control a la sección del Súper Informe. */
export function proyectarSeccionTelemercadeo(
  fechaInicio: string,
  fechaFin: string,
  r: Pick<Resumen, 'totales' | 'por_asesor' | 'por_origen' | 'por_medio'>
): SeccionTelemercadeo {
  const totales = conteos(r.totales)
  return {
    fecha_inicio: fechaInicio,
    fecha_fin: fechaFin,
    disponible: true,
    motivo: null,
    sin_datos: vacio(totales),
    totales,
    por_asesor: r.por_asesor.map((a: any) => ({
      agente_id: Number(a.agente_id),
      nombre: a.nombre,
      activo: Boolean(a.activo),
      ...conteos(a),
    })),
    por_origen: r.por_origen.map((o: any) => ({
      origen_id: Number(o.origen_id),
      codigo: o.codigo,
      nombre: o.nombre,
      ...conteos(o),
    })),
    por_medio: r.por_medio.map((m: any) => ({ medio: String(m.medio), ...conteos(m) })),
  }
}

/** Sección 9 del Súper Informe para el rango (fechas AAAA-MM-DD ya validadas). */
export async function obtenerTelemercadeoSuperInforme(
  fechaInicio: string,
  fechaFin: string
): Promise<SeccionTelemercadeo> {
  const rango = parseRango(fechaInicio, fechaFin)
  if ('error' in rango) {
    return {
      fecha_inicio: fechaInicio,
      fecha_fin: fechaFin,
      disponible: false,
      motivo: `No disponible para este rango: ${rango.error}.`,
      sin_datos: true,
      totales: null,
      por_asesor: [],
      por_origen: [],
      por_medio: [],
    }
  }
  return proyectarSeccionTelemercadeo(fechaInicio, fechaFin, await resumenTelemercadeo(rango, null))
}
