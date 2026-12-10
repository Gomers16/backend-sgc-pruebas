// app/controllers/liquidacion_convenio_listados_controller.ts
//
// "Listado PDF" de la sección Convenios del modal Liquidación RTM.
//
//   POST /api/reportes-admin/liquidacion-rtm/convenios-listado/pdf
//        { fecha_inicio, fecha_fin, tipo, convenio_ids? }
//        Genera un PDF NUEVO (gasta un consecutivo de la sede y el tipo).
//        Sin convenio_ids → toda la lista de ese tipo en el período.
//   GET  /api/reportes-admin/liquidacion-rtm/convenios-listado/:id/pdf
//   GET  /api/reportes-admin/liquidacion-rtm/convenios-listado/reimprimir?tipo=&consecutivo=
//        Reimprimen desde la foto guardada: mismo PDF, mismo número, no gastan.
//
// Generar y reimprimir por (tipo, consecutivo) exigen una sede concreta:
// con "todas" → 400 antes de consultar o de tomar número.

import type { HttpContext } from '@adonisjs/core/http'
import Database from '@adonisjs/lucid/services/db'
import { DateTime } from 'luxon'
import LiquidacionConvenioListado from '#models/liquidacion_convenio_listado'
import {
  esTipoListadoConvenio,
  formatearConsecutivo,
  registrarListadoConvenio,
} from '#services/consecutivo_listado_convenio_service'
import { filasListadoConvenios } from '#services/listado_convenio_service'
import { generarPdfListadoConvenio } from '#services/listado_convenio_pdf'
import { sedeParaEscritura } from '#services/sede_scope'

const FECHA_RE = /^\d{4}-\d{2}-\d{2}$/

function fechaValida(v: unknown): v is string {
  return typeof v === 'string' && FECHA_RE.test(v) && DateTime.fromISO(v).isValid
}

async function nombreSede(sedeId: number): Promise<string> {
  // sedes es el catálogo de sedes (no es dato por sede)
  const s = await Database.from('sedes').where('id', sedeId).select('nombre').first()
  return s?.nombre ? String(s.nombre) : `Sede ${sedeId}`
}

async function enviarPdf(response: HttpContext['response'], listado: LiquidacionConvenioListado) {
  const buffer = await generarPdfListadoConvenio({
    tipo: listado.tipo,
    consecutivo: listado.consecutivo,
    fecha: listado.fecha,
    periodoInicio: listado.periodoInicio,
    periodoFin: listado.periodoFin,
    sedeNombre: await nombreSede(listado.sedeId),
    convenios: listado.convenios,
  })
  const nombre = `Listado_convenios_${listado.tipo.toLowerCase()}_${formatearConsecutivo(listado.consecutivo)}.pdf`
  response.header('Content-Type', 'application/pdf')
  response.header('Content-Disposition', `attachment; filename="${nombre}"`)
  response.header('X-Listado-Id', String(listado.id))
  // Expuestos al front por config/cors.ts (exposeHeaders).
  response.header('X-Consecutivo', formatearConsecutivo(listado.consecutivo))
  return response.send(buffer)
}

export default class LiquidacionConvenioListadosController {
  public async generar({ request, response, auth }: HttpContext) {
    // Antes de todo: con "todas" no se consulta ni se toma número (400).
    sedeParaEscritura()

    const fechaInicio = request.input('fecha_inicio')
    const fechaFin = request.input('fecha_fin')
    const tipo = request.input('tipo')
    const idsRaw = request.input('convenio_ids')

    if (!fechaValida(fechaInicio) || !fechaValida(fechaFin)) {
      return response.badRequest({
        message: 'fecha_inicio y fecha_fin son requeridos (YYYY-MM-DD)',
      })
    }
    if (fechaInicio > fechaFin) {
      return response.badRequest({ message: 'fecha_inicio no puede ser mayor que fecha_fin' })
    }
    if (!esTipoListadoConvenio(tipo)) {
      return response.badRequest({ message: 'tipo debe ser EFECTIVO, TRANSFERENCIA u OTROS' })
    }
    if (idsRaw !== undefined && idsRaw !== null && !Array.isArray(idsRaw)) {
      return response.badRequest({ message: 'convenio_ids debe ser una lista' })
    }
    const numeros: number[] = Array.isArray(idsRaw) ? idsRaw.map((v) => Number(v)) : []
    if (numeros.some((n) => !Number.isInteger(n) || n <= 0)) {
      return response.badRequest({ message: 'convenio_ids tiene valores inválidos' })
    }
    const ids = [...new Set(numeros)]

    const filas = await filasListadoConvenios(fechaInicio, fechaFin)
    const deLaLista = filas.filter((f) => f.tipo === tipo)
    let elegidas = deLaLista
    if (ids.length) {
      const disponibles = new Set(deLaLista.map((f) => f.convenio_id))
      const fuera = ids.filter((id) => !disponibles.has(id))
      if (fuera.length) {
        // No se mezclan listas ni se imprime algo distinto a lo elegido.
        return response.unprocessableEntity({
          code: 'CONVENIOS_FUERA_DE_LA_LISTA',
          message: `Hay convenios que no están en la lista ${tipo} del período: ${fuera.join(', ')}`,
          convenio_ids: fuera,
        })
      }
      const set = new Set(ids)
      elegidas = deLaLista.filter((f) => set.has(f.convenio_id))
    }
    if (!elegidas.length) {
      return response.unprocessableEntity({
        code: 'LISTADO_VACIO',
        message: `No hay convenios en la lista ${tipo} para el período`,
      })
    }

    const creado = await registrarListadoConvenio({
      tipo,
      periodoInicio: fechaInicio,
      periodoFin: fechaFin,
      convenios: elegidas.map(({ tipo: _tipo, ...fila }) => fila),
      usuarioId: auth.user?.id ?? null,
    })
    // Se imprime desde lo guardado: el mismo camino que la reimpresión.
    const guardado = await LiquidacionConvenioListado.findOrFail(creado.id)
    return enviarPdf(response, guardado)
  }

  public async pdfPorId({ params, response }: HttpContext) {
    const id = Number(params.id)
    if (!Number.isInteger(id) || id <= 0) return response.badRequest({ message: 'id inválido' })
    // El mixin de sede filtra: otra sede → 404.
    const listado = await LiquidacionConvenioListado.find(id)
    if (!listado) return response.notFound({ message: 'Listado no encontrado' })
    return enviarPdf(response, listado)
  }

  public async reimprimir({ request, response }: HttpContext) {
    // (tipo, consecutivo) solo identifican un listado dentro de UNA sede.
    const sedeId = sedeParaEscritura()
    const tipo = request.input('tipo')
    const consecutivo = Number(request.input('consecutivo'))
    if (!esTipoListadoConvenio(tipo)) {
      return response.badRequest({ message: 'tipo debe ser EFECTIVO, TRANSFERENCIA u OTROS' })
    }
    if (!Number.isInteger(consecutivo) || consecutivo <= 0) {
      return response.badRequest({ message: 'consecutivo inválido' })
    }
    const q = LiquidacionConvenioListado.query().where({ tipo, consecutivo })
    if (sedeId) q.where('sede_id', sedeId)
    const listado = await q.first()
    if (!listado) return response.notFound({ message: 'Listado no encontrado' })
    return enviarPdf(response, listado)
  }
}
