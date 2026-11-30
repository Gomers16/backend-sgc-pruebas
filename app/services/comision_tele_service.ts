// app/services/comision_tele_service.ts
//
// Decisión de negocio (2026-11-23): un dateo de Telemercadeo (canal TELE) NO
// genera comisión para el asesor. Ninguna ruta crea la fila en `comisiones`
// para él (hook de facturación, edición del dateo, alta manual de comisión,
// aprobación de ticket de Excepción de Dateo, cierre de turno). El dateo sigue
// quedando EXITOSO y cuenta en las metas de Telemercadeo y en la ficha.

/** Canal de captación cuyos dateos no generan comisión. */
export const CANAL_SIN_COMISION = 'TELE'

/** Código de error cuando alguien intenta crear a mano una comisión de un dateo TELE. */
export const CODIGO_TELE_SIN_COMISION = 'TELE_SIN_COMISION'

/** Tipo de agente de Telemercadeo (mismo valor que TIPO_AGENTE_TELE). */
const TIPO_AGENTE_SIN_COMISION = 'ASESOR_TELEMERCADEO'

type DateoParaComision = { canal?: string | null; agente?: { tipo?: string | null } | null }

/**
 * ¿El dateo es de Telemercadeo? Canal TELE o (🆕 2026-11-30) agente
 * ASESOR_TELEMERCADEO aunque el canal sea otro. Esos dateos no generan
 * comisión. El agente solo cuenta si viene cargado (`dateo.agente`); los
 * callers que no lo precargan usan cargarAgenteSiFalta() (dateo_tele_service).
 */
export function dateoSinComision(dateo: DateoParaComision | null | undefined): boolean {
  if ((dateo?.canal ?? '').toUpperCase() === CANAL_SIN_COMISION) return true
  return (dateo?.agente?.tipo ?? '').toUpperCase() === TIPO_AGENTE_SIN_COMISION
}

/** Log único para auditar cada comisión que se omite por ser de Telemercadeo. */
export function logComisionTeleOmitida(origen: string, dateoId: number, extra: string = '') {
  console.log(
    `📵 [COMISION-TELE-OMITIDA] ${origen}: dateo ${dateoId} es de Telemercadeo (canal TELE); no se crea comisión${extra ? ` (${extra})` : ''}.`
  )
}
