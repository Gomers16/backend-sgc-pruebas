// app/controllers/liquidacion_convenio_listados_controller.ts
//
// "Listado PDF" de la sección Convenios del modal Liquidación RTM.
//
//   POST /api/reportes-admin/liquidacion-rtm/convenios-listado/pdf
//        { fecha_inicio, fecha_fin, tipo, convenio_ids? }
//        Genera un PDF NUEVO. Cada fila (convenio) lleva su consecutivo: se
//        reutiliza el que ya tenga en ese rango exacto y lista; los demás
//        toman los siguientes de la serie (sede, tipo, año).
//        Sin convenio_ids → toda la lista de ese tipo en el período.
//        Respuesta: X-Listado-Id, X-Consecutivo-Desde, X-Consecutivo-Hasta y,
//        si se pidieron convenios de la lista sin nada que cancelar (todas
//        sus comisiones ANULADAS o $0), X-Convenios-Omitidos (ids). Un id de
//        otra lista, sin comisiones o de otra sede → 422 con nombre y causa.
//   GET  /api/reportes-admin/liquidacion-rtm/convenios-listado/:id/pdf
//   GET  /api/reportes-admin/liquidacion-rtm/convenios-listado/reimprimir?tipo=&consecutivo=&anio=
//        Reimprimen desde la foto guardada: mismo PDF, mismos números, no
//        gastan. Por número: el PDF más reciente que contiene esa fila
//        (anio por defecto: el actual).
//
// Generar y reimprimir por número exigen una sede concreta: con "todas" →
// 400 antes de consultar o de tomar números.

import type { HttpContext } from '@adonisjs/core/http'
import Database from '@adonisjs/lucid/services/db'
import { DateTime } from 'luxon'
import LiquidacionConvenioListado from '#models/liquidacion_convenio_listado'
import {
  anioDeSerie,
  esTipoListadoConvenio,
  formatearConsecutivo,
  registrarListadoConvenio,
  ZONA_LISTADO,
} from '#services/consecutivo_listado_convenio_service'
import {
  explicarConveniosFueraDeLista,
  filasListadoConvenios,
  textoExplicaciones,
  type Explicacion,
} from '#services/listado_convenio_service'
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
    fecha: listado.fecha,
    periodoInicio: listado.periodoInicio,
    periodoFin: listado.periodoFin,
    sedeNombre: await nombreSede(listado.sedeId),
    convenios: listado.convenios,
  })
  const dia = listado.fecha.setZone(ZONA_LISTADO).toISODate()
  const nombre = `Listado_convenios_${listado.tipo.toLowerCase()}_${dia}.pdf`
  response.header('Content-Type', 'application/pdf')
  response.header('Content-Disposition', `attachment; filename="${nombre}"`)
  // Expuestos al front por config/cors.ts (exposeHeaders).
  response.header('X-Listado-Id', String(listado.id))
  const rango = listado.rangoConsecutivos
  if (rango) {
    response.header('X-Consecutivo-Desde', formatearConsecutivo(rango.desde))
    response.header('X-Consecutivo-Hasta', formatearConsecutivo(rango.hasta))
  }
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
    let omitidos: Explicacion[] = []
    if (ids.length) {
      const disponibles = new Set(deLaLista.map((f) => f.convenio_id))
      const noEstan = ids.filter((id) => !disponibles.has(id))
      const { sinNadaPorPagar, fuera } = await explicarConveniosFueraDeLista(
        noEstan,
        tipo,
        fechaInicio,
        fechaFin
      )
      if (fuera.length) {
        // No se mezclan listas ni se imprime algo distinto a lo elegido.
        return response.unprocessableEntity({
          code: 'CONVENIOS_FUERA_DE_LA_LISTA',
          message: `Hay convenios que no están en la lista ${tipo} del período: ${textoExplicaciones(fuera)}`,
          convenio_ids: fuera.map((e) => e.convenio_id),
          convenios: fuera,
        })
      }
      // De la misma lista pero sin nada que cancelar (todas ANULADAS, $0):
      // no son una fila del listado; se omiten sin error y se avisa.
      omitidos = sinNadaPorPagar
      const set = new Set(ids)
      elegidas = deLaLista.filter((f) => set.has(f.convenio_id))
    }
    if (!elegidas.length) {
      const detalle = omitidos.length ? `: ${textoExplicaciones(omitidos)}` : ''
      return response.unprocessableEntity({
        code: 'LISTADO_VACIO',
        message: `No hay convenios con valor a cancelar en la lista ${tipo} para el período${detalle}`,
        convenios: omitidos,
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
    // Expuesto al front por config/cors.ts (exposeHeaders).
    if (omitidos.length) {
      response.header('X-Convenios-Omitidos', omitidos.map((e) => e.convenio_id).join(','))
    }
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
    // (tipo, año, consecutivo) solo identifican una fila dentro de UNA sede.
    const sedeId = sedeParaEscritura()
    const tipo = request.input('tipo')
    const consecutivo = Number(request.input('consecutivo'))
    const anioRaw = request.input('anio')
    const anio =
      anioRaw === undefined || anioRaw === null || anioRaw === ''
        ? anioDeSerie(DateTime.now())
        : Number(anioRaw)
    if (!esTipoListadoConvenio(tipo)) {
      return response.badRequest({ message: 'tipo debe ser EFECTIVO, TRANSFERENCIA u OTROS' })
    }
    if (!Number.isInteger(consecutivo) || consecutivo <= 0) {
      return response.badRequest({ message: 'consecutivo inválido' })
    }
    if (!Number.isInteger(anio) || anio < 2000 || anio > 9999) {
      return response.badRequest({ message: 'anio inválido' })
    }

    // sede: la sede de escritura del request (sedeParaEscritura)
    const q = Database.from('liquidacion_convenio_numeros')
      .where({ tipo, anio, consecutivo })
      .select('sede_id', 'convenio_id')
      .select(Database.raw(`DATE_FORMAT(periodo_inicio, '%Y-%m-%d') as periodo_inicio`))
      .select(Database.raw(`DATE_FORMAT(periodo_fin, '%Y-%m-%d') as periodo_fin`))
    if (sedeId) q.where('sede_id', sedeId)
    const asignacion = await q.first()
    if (!asignacion) return response.notFound({ message: 'Consecutivo no encontrado' })

    // PDF más reciente de ese rango y lista que contiene la fila.
    const listados = await LiquidacionConvenioListado.query()
      .where('sede_id', asignacion.sede_id)
      .where('tipo', tipo)
      .where('periodo_inicio', asignacion.periodo_inicio)
      .where('periodo_fin', asignacion.periodo_fin)
      .orderBy('id', 'desc')
    const listado = listados.find((l) =>
      l.convenios.some(
        (f) =>
          f.convenio_id === Number(asignacion.convenio_id) &&
          f.consecutivo === consecutivo &&
          f.anio === anio
      )
    )
    if (!listado) return response.notFound({ message: 'Listado no encontrado' })
    return enviarPdf(response, listado)
  }
}
