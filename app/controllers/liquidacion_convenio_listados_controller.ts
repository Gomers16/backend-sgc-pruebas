// app/controllers/liquidacion_convenio_listados_controller.ts
//
// "Listado PDF" de la sección Convenios del modal Liquidación RTM.
//
//   POST /api/reportes-admin/liquidacion-rtm/convenios-listado/pdf
//        { fecha_inicio, fecha_fin, tipo, convenio_ids? }
//        Genera un PDF NUEVO. Antes numera el período entero (las tres
//        listas) en la serie única (sede, año): ver
//        consecutivo_listado_convenio_service.ts (período abierto se
//        compacta y agrega al final; cerrado conserva sus números).
//        Sin convenio_ids → toda la lista de ese tipo en el período.
//        Respuesta: X-Listado-Id, X-Consecutivo-Desde/Hasta (mínimo y máximo
//        del PDF) y, cuando aplica: X-Convenios-Omitidos (pedidos de la lista
//        sin nada que cancelar), X-Consecutivos-Liberados y
//        X-Consecutivos-Corridos (renumeración del período), X-Periodo-Cerrado
//        y X-Convenios-Sin-Numero (nuevos en un período cerrado: no se
//        imprimen). Un id de otra lista, sin comisiones o de otra sede → 422
//        con nombre y causa; rango que se cruza con otro ya numerado → 409.
//   GET  /api/reportes-admin/liquidacion-rtm/convenios-listado/:id/pdf
//   GET  /api/reportes-admin/liquidacion-rtm/convenios-listado/reimprimir?consecutivo=&anio=&tipo=
//        Reimprimen desde la foto guardada: mismo PDF, mismos números, no
//        tocan la numeración. Por número: el PDF más reciente que imprimió
//        ese número (anio por defecto: el actual; tipo opcional, filtra la
//        lista). Prefiere el del convenio que hoy tiene ese número.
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
  ListadoConvenioError,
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

    let creado
    try {
      creado = await registrarListadoConvenio({
        tipo,
        periodoInicio: fechaInicio,
        periodoFin: fechaFin,
        // El período entero (las tres listas) decide la numeración.
        universo: filas,
        convenios: elegidas.map(({ tipo: _tipo, ...fila }) => fila),
        usuarioId: auth.user?.id ?? null,
      })
    } catch (e) {
      if (e instanceof ListadoConvenioError) {
        return response.status(e.status).send({ code: e.code, message: e.message, ...e.extra })
      }
      throw e
    }
    // Se imprime desde lo guardado: el mismo camino que la reimpresión.
    const guardado = await LiquidacionConvenioListado.findOrFail(creado.listado.id)
    // Expuestos al front por config/cors.ts (exposeHeaders).
    if (omitidos.length) {
      response.header('X-Convenios-Omitidos', omitidos.map((e) => e.convenio_id).join(','))
    }
    if (creado.liberados) response.header('X-Consecutivos-Liberados', String(creado.liberados))
    if (creado.corridos) response.header('X-Consecutivos-Corridos', String(creado.corridos))
    if (creado.estado === 'CERRADO') response.header('X-Periodo-Cerrado', '1')
    if (creado.sinNumero.length) {
      response.header('X-Convenios-Sin-Numero', creado.sinNumero.join(','))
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
    // (año, consecutivo) solo identifican una fila dentro de UNA sede.
    const sedeId = sedeParaEscritura()
    const tipoRaw = request.input('tipo')
    const tipo = tipoRaw === undefined || tipoRaw === null || tipoRaw === '' ? null : tipoRaw
    const consecutivo = Number(request.input('consecutivo'))
    const anioRaw = request.input('anio')
    const anio =
      anioRaw === undefined || anioRaw === null || anioRaw === ''
        ? anioDeSerie(DateTime.now())
        : Number(anioRaw)
    if (tipo !== null && !esTipoListadoConvenio(tipo)) {
      return response.badRequest({ message: 'tipo debe ser EFECTIVO, TRANSFERENCIA u OTROS' })
    }
    if (!Number.isInteger(consecutivo) || consecutivo <= 0) {
      return response.badRequest({ message: 'consecutivo inválido' })
    }
    if (!Number.isInteger(anio) || anio < 2000 || anio > 9999) {
      return response.badRequest({ message: 'anio inválido' })
    }

    // Convenio que HOY tiene ese número (puede no tenerlo nadie: liberado).
    // sede: la sede de escritura del request (sedeParaEscritura)
    const q = Database.from('liquidacion_convenio_numeros')
      .where({ anio, consecutivo })
      .select('convenio_id')
    if (sedeId) q.where('sede_id', sedeId)
    const asignacion = await q.first()

    // PDF más reciente de la sede que imprimió ese número: primero con el
    // convenio que hoy lo tiene; si no, cualquiera (un número que se corrió
    // o se liberó sigue impreso en los PDF guardados).
    const buscar = async (convenioId: number | null) => {
      const fila: Record<string, number> = { consecutivo, anio }
      if (convenioId !== null) fila.convenio_id = convenioId
      const lq = LiquidacionConvenioListado.query()
        .whereRaw('JSON_CONTAINS(convenios, ?)', [JSON.stringify(fila)])
        .orderBy('id', 'desc')
      if (sedeId) lq.where('sede_id', sedeId)
      if (tipo) lq.where('tipo', tipo)
      return lq.first()
    }
    const listado =
      (asignacion ? await buscar(Number(asignacion.convenio_id)) : null) ?? (await buscar(null))
    if (!listado) return response.notFound({ message: 'Consecutivo no encontrado' })
    return enviarPdf(response, listado)
  }
}
