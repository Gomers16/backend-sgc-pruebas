// app/services/agente_usuario_service.ts
//
// El agente de captación (agentes_captacions) de un usuario y su sede.
//
// agentes_captacions.usuario_id es único: un usuario tiene a lo sumo un
// agente. Telemercadeo (resumen "Por asesor", selector de asesores) filtra por
// agentes_captacions.sede_id, así que esa sede tiene que seguir a la del
// usuario cuando cambia (edición del usuario o de su contrato).
//
// Ninguna de las dos funciones depende de la sede de la sesión: el modelo
// AgenteCaptacion filtra por sede activa, y si el agente quedó en otra sede la
// búsqueda normal no lo encontraba, updateOrCreate intentaba crear otro y el
// índice único lo rechazaba (error tragado por el try/catch del controlador).

import db from '@adonisjs/lucid/services/db'
import AgenteCaptacion from '#models/agente_captacion'

/** El agente del usuario, en cualquier sede. */
export function agenteDeUsuario(usuarioId: number) {
  return AgenteCaptacion.querySinSede().where('usuario_id', usuarioId).first()
}

/**
 * Pone en el agente del usuario la sede del usuario. Solo escribe si es
 * distinta. Usuario sin sede → no toca nada.
 */
export async function alinearSedeDeAgente(usuarioId: number, sedeId: number | null | undefined) {
  if (!sedeId) return
  // sede: UPDATE por usuario_id (identidad), a propósito sin la sede de la sesión
  await db
    .from('agentes_captacions')
    .where('usuario_id', usuarioId)
    .where((q) => q.whereNull('sede_id').orWhereNot('sede_id', sedeId))
    .update({ sede_id: sedeId, updated_at: new Date() })
}
