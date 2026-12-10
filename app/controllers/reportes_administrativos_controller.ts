// app/controllers/reportes_administrativos_controller.ts
import type { HttpContext } from '@adonisjs/core/http'
import Database from '@adonisjs/lucid/services/db'
import {
  aplicarSede,
  preferirConfigDeSede,
  scopeActual,
  sedeParaEscritura,
  sedeSql,
} from '#services/sede_scope'
import { sqlAsesorDeLaSede } from '#services/visibilidad_sede'
import { DateTime } from 'luxon'
import ExcelJS from 'exceljs'
import PdfkitTable from 'pdfkit-table'

const PDFDocument = PdfkitTable as any

import Usuario from '#models/usuario'
import AgenteCaptacion from '#models/agente_captacion'
import Convenio from '#models/convenio'
import ConfiguracionMetaMensual from '#models/configuracion_meta_mensual'
import Liquidacion from '#models/liquidacion'
import Comision from '#models/comision'
import InformeDiscrepanciaRtm from '#models/informe_discrepancia_rtm'
import {
  contarUnidadesRtmPorAsesor,
  contarUnidadesRtmPorAsesorPorDia,
  contarUnidadesRtmPorAsesorConDesgloseConvenio,
  contarUnidadesRtmPorConvenio,
} from '#services/meta_comercial_rtm_service'
import { excluirSegundaVez, excluirSegundaVezSql } from '#services/segunda_vez_service'
import { sqlConsecutivoDescuentoDelTurno } from '#services/consecutivo_descuento_service'
import { tipoListadoDeMetodo } from '#services/consecutivo_listado_convenio_service'
import { filasListadoConvenios, marcarEnListado } from '#services/listado_convenio_service'
import { calcularPct, calcularSemaforo } from '#services/semaforo_service'
import {
  COMERCIAL_POR_CONVENIO,
  armarFilasCanal,
  avisoCanal,
  subgrupoCanalSql,
  joinCanalReporte,
  nombreCanalReporte,
  sumarMetricas,
  whereCanalReporte,
} from '#services/canal_reporte_service'
import {
  ESTADOS_REPORTE,
  calcularReporteSegundaVez,
  construirExcelReporteSegundaVez,
  type FiltrosReporteSegundaVez,
} from '#services/reporte_segunda_vez_service'
import { obtenerResumenContable, textoRechazo, type ResumenContableRango } from '#services/resumen_contable_service'
import {
  obtenerTelemercadeoSuperInforme,
  type ConteosTele,
  type SeccionTelemercadeo,
} from '#services/super_informe_telemercadeo_service'
import { MEDIO_LABEL } from '#services/telemercadeo_resumen_service'
import {
  mesesEnRango,
  resolverMetaAsesoresPeriodo,
  resolverMetasAsesores,
} from '#services/meta_asesor_service'

/**
 * `facturacion_tickets` no tiene columna `fecha`; el filtro de rango se
 * aplica sobre DATE(created_at), que es el campo siempre poblado.
 */
function parseRangoFechas(request: HttpContext['request']): {
  fechaInicio: string
  fechaFin: string
  error?: string
} {
  const fechaInicio = request.input('fecha_inicio') as string | undefined
  const fechaFin = request.input('fecha_fin') as string | undefined

  if (!fechaInicio || !fechaFin) {
    return {
      fechaInicio: '',
      fechaFin: '',
      error: 'fecha_inicio y fecha_fin son requeridos (formato YYYY-MM-DD)',
    }
  }

  const di = DateTime.fromISO(fechaInicio)
  const df = DateTime.fromISO(fechaFin)
  if (!di.isValid || !df.isValid) {
    return { fechaInicio: '', fechaFin: '', error: 'fecha_inicio o fecha_fin inválida' }
  }
  if (di > df) {
    return { fechaInicio: '', fechaFin: '', error: 'fecha_inicio no puede ser mayor que fecha_fin' }
  }

  return { fechaInicio, fechaFin }
}

/** Convierte un GROUP_CONCAT(...) de MySQL ("1,2,3" | null | "") en number[]. */
/** Clasificación de Retención (resumen y detalle) sobre turnos_rtms `t`. */
const RETENCION_CLASIFICACION_SQL = `
  (CASE
    WHEN t.meses_desde_ultima_visita IS NULL THEN 'NUEVO'
    WHEN t.es_recurrente = 1 THEN 'RECURRENTE'
    WHEN t.es_recuperacion = 1 THEN 'RECUPERACION'
    ELSE 'NUEVO'
  END)
`

function parseIdList(raw: unknown): number[] {
  if (!raw) return []
  return String(raw)
    .split(',')
    .filter((s) => s.length > 0)
    .map(Number)
}

/**
 * Cédula del convenio (convenios.doc_numero) para los Excel de liquidación.
 * "Pendiente" si está vacía o es una de las cédulas inventadas por
 * convenios_excel_seeder.ts (9999 + 6 dígitos, asignadas cuando la CC del
 * Excel de origen faltaba o estaba repetida). Las reales van tal cual, como
 * texto (string con numFmt '@', nunca número) para no perder ceros ni pasar
 * a notación científica.
 */
export function formatearCedulaConvenio(docNumero: string | null | undefined): string {
  const doc = String(docNumero ?? '').trim()
  if (!doc || /^9999\d{6}$/.test(doc)) return 'Pendiente'
  return doc
}

/* ======================== META MENSUAL — HELPERS ======================== */

/**
 * Clasifica turnos_rtms.tipo_vehiculo en las 2 categorías del reporte
 * Meta Mensual. Catálogo actual: 'Liviano Particular' | 'Liviano Taxi' |
 * 'Liviano Público' → LIVIANO; 'Motocicleta' → MOTO. Cualquier otro valor
 * no cuenta hacia ninguna meta.
 *
 * Los fragmentos SQL usados en las consultas agregadas (SQL_CASE_LIVIANOS /
 * SQL_CASE_MOTOS) deben reflejar exactamente esta misma regla.
 */
function bucketTipoVehiculo(tipoVehiculo: string | null | undefined): 'LIVIANO' | 'MOTO' | null {
  if (!tipoVehiculo) return null
  const t = tipoVehiculo.trim().toUpperCase()
  if (t.startsWith('LIVIANO')) return 'LIVIANO'
  if (t === 'MOTOCICLETA') return 'MOTO'
  return null
}

/**
 * Misma clasificación que bucketTipoVehiculo() pero con las etiquetas
 * CARRO/MOTO que usa el reporte de Ingreso Real por Dateo (facturacion_tickets
 * es un snapshot de texto libre, no un enum).
 */
function tipoVehiculoCarroMoto(tipoVehiculo: string | null | undefined): 'CARRO' | 'MOTO' | null {
  if (!tipoVehiculo) return null
  const t = tipoVehiculo.trim().toUpperCase()
  if (t.startsWith('LIVIANO')) return 'CARRO'
  if (t === 'MOTOCICLETA') return 'MOTO'
  return null
}

/**
 * Dado un día cualquiera, retorna el inicio (sábado) y fin (viernes
 * siguiente) de su semana comercial sábado→viernes (NO es semana ISO).
 */
function semanaSabadoViernes(fecha: DateTime): { inicio: DateTime; fin: DateTime } {
  // Luxon: weekday 1=lunes...7=domingo. Offset en días desde el sábado
  // anterior (0 si `fecha` ya es sábado).
  const offsetDesdeSabado = (((fecha.weekday - 6) % 7) + 7) % 7
  const inicio = fecha.startOf('day').minus({ days: offsetDesdeSabado })
  const fin = inicio.plus({ days: 6 })
  return { inicio, fin }
}

interface ConteoDiarioMeta {
  fecha: string // YYYY-MM-DD
  livianos: number
  motos: number
  total: number
}

/**
 * Conteo diario (zero-filled, un registro por cada día del mes, sin huecos)
 * de turnos RTM finalizados para un mes/año, separado en livianos/motos.
 *
 * Regla de fuente — CORTE POR FECHA FIJO (ya no por disponibilidad de datos):
 *   1. Meses ANTERIORES a junio 2026 (2025 completo + 2026 ene-may) →
 *      SIEMPRE historico_meta_diario. Si ese mes no tiene filas cargadas
 *      (ej. mayo/2025), se retorna `dias: []` y `fuente: 'sin_datos'`.
 *   2. Meses junio 2026 en adelante → SIEMPRE turnos_rtms (excluyendo
 *      placas de prueba TST%), incluso si no tiene ningún
 *      registro ese mes — nunca cae a historico_meta_diario.
 */
const FUENTE_CORTE_MES = 6
const FUENTE_CORTE_ANIO = 2026
// Solo TST% corresponde a datos de prueba reales (seeders); FIX% y NEW%
// se eliminaron porque coincidían con placas reales de producción (ej.
// NEW11A), excluyendo turnos válidos del conteo de Meta Mensual.
const FILTRO_PLACAS_PRUEBA = "placa NOT LIKE 'TST%'"

function esFuenteReal(mes: number, anio: number): boolean {
  return anio > FUENTE_CORTE_ANIO || (anio === FUENTE_CORTE_ANIO && mes >= FUENTE_CORTE_MES)
}

/**
 * Corte de Meta Comercial por Asesor — mismo mes/año que el corte de Meta
 * Mensual RTM (FUENTE_CORTE_MES/ANIO arriba), aunque se mantiene como
 * constante independiente por si en el futuro necesitan desacoplarse de
 * nuevo.
 */
const META_COMERCIAL_CORTE_MES = 6
const META_COMERCIAL_CORTE_ANIO = 2026

/**
 * Tarifa PLANA usada solo para convertir cantidad histórica → pesos
 * ESTIMADOS en este reporte (comparación contra meta, no cálculo de nómina).
 * NO tiene relación con comisiones.es_config ni con el motor real de
 * comisiones — ese sigue funcionando exactamente igual.
 */
const VALOR_ESTIMADO_ASESOR_COMERCIAL = 17280
const VALOR_ESTIMADO_ASESOR_CONVENIO = 8640

function esFuenteRealComercial(mes: number, anio: number): boolean {
  return (
    anio > META_COMERCIAL_CORTE_ANIO ||
    (anio === META_COMERCIAL_CORTE_ANIO && mes >= META_COMERCIAL_CORTE_MES)
  )
}

async function obtenerConteoDiarioConFallback(
  mes: number,
  anio: number
): Promise<{ dias: ConteoDiarioMeta[]; fuente: 'real' | 'historico' | 'sin_datos' }> {
  let rowsRaw: any[] = []
  let fuente: 'real' | 'historico' | 'sin_datos' = 'sin_datos'

  if (esFuenteReal(mes, anio)) {
    fuente = 'real'
    // Join a servicios + filtro codigo_servicio='RTM': turnos_rtms mezcla RTM
    // con SOAT/PREV/PERI (mismo motivo que en computeProduccionPorLider /
    // computeReporteServicios — SOAT/PREV/PERI no generan ticket en este
    // entorno, pero sí generan fila en turnos_rtms, así que sin este filtro
    // la Meta Mensual cuenta de más).
    // Una segunda vez (reinspección gratuita) no es unidad ni meta.
    const rows = (await excluirSegundaVez(
      Database.from('turnos_rtms as t')
        .join('servicios as s', 's.id', 't.servicio_id')
        .where((q) => aplicarSede(q, 't.sede_id'))
        .where('t.estado', 'finalizado')
        .where('s.codigo_servicio', 'RTM')
        .whereRaw(FILTRO_PLACAS_PRUEBA)
        .whereRaw('MONTH(t.fecha) = ? AND YEAR(t.fecha) = ?', [mes, anio]),
      't'
    ).select(Database.raw("DATE_FORMAT(t.fecha, '%Y-%m-%d') as fecha"), 't.tipo_vehiculo')) as any[]

    const agregados = new Map<string, ConteoDiarioMeta>()
    for (const r of rows) {
      const bucket = bucketTipoVehiculo(r.tipo_vehiculo)
      if (!bucket) continue // valor de tipo_vehiculo fuera del catálogo esperado, no cuenta
      const entry = agregados.get(r.fecha) ?? {
        fecha: r.fecha,
        livianos: 0,
        motos: 0,
        total: 0,
      }
      if (bucket === 'LIVIANO') entry.livianos += 1
      else entry.motos += 1
      entry.total += 1
      agregados.set(r.fecha, entry)
    }
    rowsRaw = Array.from(agregados.values())
  } else {
    // Multi-sede: histórico de la(s) sede(s) activa(s), sumado por día ("todas"
    // suma las sedes; una sola sede = su fila de cada día, igual que antes).
    const rowsHistorico = (await Database.from('historico_meta_diario')
      .where((q) => aplicarSede(q, 'historico_meta_diario.sede_id'))
      .whereRaw('MONTH(fecha) = ? AND YEAR(fecha) = ?', [mes, anio])
      .groupBy('fecha')
      .select(
        Database.raw("DATE_FORMAT(fecha, '%Y-%m-%d') as fecha"),
        Database.raw('SUM(livianos) as livianos'),
        Database.raw('SUM(motos) as motos'),
        Database.raw('SUM(total) as total')
      )) as any[]
    if (rowsHistorico.length > 0) {
      fuente = 'historico'
      rowsRaw = rowsHistorico
    }
  }

  if (fuente === 'sin_datos') {
    return { dias: [], fuente }
  }

  const mapa = new Map<string, ConteoDiarioMeta>()
  for (const r of rowsRaw) {
    mapa.set(r.fecha, {
      fecha: r.fecha,
      livianos: Number(r.livianos) || 0,
      motos: Number(r.motos) || 0,
      total: Number(r.total) || 0,
    })
  }

  const diasDelMes = DateTime.fromObject({ year: anio, month: mes }).daysInMonth as number
  const dias: ConteoDiarioMeta[] = []
  for (let d = 1; d <= diasDelMes; d++) {
    const fechaStr = DateTime.fromObject({ year: anio, month: mes, day: d }).toISODate() as string
    dias.push(mapa.get(fechaStr) ?? { fecha: fechaStr, livianos: 0, motos: 0, total: 0 })
  }

  return { dias, fuente }
}

// Semáforo (>=100% verde, >=90% amarillo, resto rojo; null = SIN_META) y %:
// movidos sin cambios a semaforo_service.ts (los comparte Telemercadeo).
export { calcularPct }

/**
 * Obtiene la fila de configuración de un mes/año, creándola con metas en 0
 * si no existe. Usa INSERT ... ON DUPLICATE KEY UPDATE (atómico a nivel de
 * fila en MySQL) en vez de "SELECT, si no existe INSERT", porque el
 * frontend dispara resumen/diario/semanal/proyectado en paralelo para el
 * mismo mes/año — un "buscar y crear" ingenuo pierde la carrera: dos
 * peticiones concurrentes pueden ver ambas "no existe" y chocar contra el
 * índice único (mes, anio) con "Duplicate entry".
 */
/** Meta del mes tal como la usan los reportes (de una sede, o sumada en "todas"). */
type ConfigMetaMes = Pick<
  ConfiguracionMetaMensual,
  'mes' | 'anio' | 'metaLivianos' | 'metaMotos' | 'pctCrecimientoReferencia'
>

/**
 * Multi-sede: la meta mensual es POR SEDE. Con una sede concreta lee la
 * suya (creándola en 0 si `crear` y no existe, como antes). En "todas" no
 * crea nada: suma las metas de las sedes permitidas y promedia el % de
 * crecimiento de referencia; sin filas → null (o ceros si `crear`).
 */
async function configMetaMes(
  mes: number,
  anio: number,
  crear: boolean
): Promise<ConfigMetaMes | null> {
  const s = scopeActual()
  const sede = s && s !== 'sin_filtro' && !s.todas ? s.sedeEscritura : null
  if (sede) {
    if (crear) {
      await Database.rawQuery(
        `INSERT INTO configuracion_meta_mensual
           (sede_id, mes, anio, meta_livianos, meta_motos, pct_crecimiento_referencia, created_at, updated_at)
         VALUES (?, ?, ?, 0, 0, 0, NOW(), NOW())
         ON DUPLICATE KEY UPDATE id = id`,
        [sede, mes, anio]
      )
    }
    return await ConfiguracionMetaMensual.query().where('mes', mes).where('anio', anio).first()
  }
  const filas = await ConfiguracionMetaMensual.query().where('mes', mes).where('anio', anio)
  if (!filas.length) {
    return crear ? { mes, anio, metaLivianos: 0, metaMotos: 0, pctCrecimientoReferencia: 0 } : null
  }
  return {
    mes,
    anio,
    metaLivianos: filas.reduce((a, f) => a + Number(f.metaLivianos), 0),
    metaMotos: filas.reduce((a, f) => a + Number(f.metaMotos), 0),
    pctCrecimientoReferencia:
      filas.reduce((a, f) => a + Number(f.pctCrecimientoReferencia), 0) / filas.length,
  }
}

async function obtenerOCrearConfigMensual(mes: number, anio: number): Promise<ConfigMetaMes> {
  const config = await configMetaMes(mes, anio, true)
  if (!config) {
    throw new Error(`No se pudo obtener/crear configuracion_meta_mensual para ${mes}/${anio}`)
  }
  return config
}

interface MetaMensualVentanaResultado {
  mes: number
  anio: number
  fecha_inicio: string
  fecha_fin: string
  dias_del_rango: number
  dias_del_rango_transcurridos: number
  fuente_datos: 'real' | 'historico' | 'sin_datos'
  real: { livianos: number; motos: number; total: number }
  meta_mes: { livianos: number; motos: number; total: number }
  pct_real_sobre_meta_mes: number | null
  proyeccion: { livianos: number; motos: number; total: number }
  pct_proyeccion_sobre_meta_mes: number | null
}

/**
 * Cálculo compartido por metaMensualRango() (endpoint standalone, un solo
 * mes) y metaMensualSuperInforme() (para el tramo del mes en curso cuando
 * el rango del Súper Informe cruza meses). `fechaInicio`/`fechaFin` DEBEN
 * caer dentro de `mes`/`anio` — el caller es responsable de esa validación
 * (o de pasar ya el sub-rango recortado al mes correspondiente).
 *
 * Real generado en el rango, comparado contra la meta del mes completo, más
 * una proyección de cierre basada en el ritmo diario observado en ESE rango
 * (capando a hoy si `fechaFin` cae en el futuro, para no diluir el
 * promedio con días que aún no han ocurrido).
 */
async function calcularMetaMensualVentana(
  fechaInicio: string,
  fechaFin: string,
  mes: number,
  anio: number
): Promise<MetaMensualVentanaResultado> {
  const di = DateTime.fromISO(fechaInicio)

  const config = await obtenerOCrearConfigMensual(mes, anio)
  const metaLivianos = config.metaLivianos
  const metaMotos = config.metaMotos
  const metaTotal = metaLivianos + metaMotos

  const { dias, fuente } = await obtenerConteoDiarioConFallback(mes, anio)
  const diasRango = dias.filter((d) => d.fecha >= fechaInicio && d.fecha <= fechaFin)

  const realLivianos = diasRango.reduce((acc, d) => acc + d.livianos, 0)
  const realMotos = diasRango.reduce((acc, d) => acc + d.motos, 0)
  const realTotal = realLivianos + realMotos

  const hoyISO = DateTime.now().toISODate() as string
  const finParaPromedio = fechaFin > hoyISO ? hoyISO : fechaFin
  const diasParaPromedio =
    finParaPromedio < fechaInicio
      ? 0
      : Math.floor(DateTime.fromISO(finParaPromedio).diff(di, 'days').days) + 1

  const promedioDiarioLivianos = diasParaPromedio > 0 ? realLivianos / diasParaPromedio : 0
  const promedioDiarioMotos = diasParaPromedio > 0 ? realMotos / diasParaPromedio : 0

  const diasDelMes = DateTime.fromObject({ year: anio, month: mes }).daysInMonth as number
  const proyeccionLivianos = Math.round(promedioDiarioLivianos * diasDelMes)
  const proyeccionMotos = Math.round(promedioDiarioMotos * diasDelMes)
  const proyeccionTotal = proyeccionLivianos + proyeccionMotos

  return {
    mes,
    anio,
    fecha_inicio: fechaInicio,
    fecha_fin: fechaFin,
    dias_del_rango: diasRango.length,
    dias_del_rango_transcurridos: diasParaPromedio,
    fuente_datos: fuente,
    real: { livianos: realLivianos, motos: realMotos, total: realTotal },
    meta_mes: { livianos: metaLivianos, motos: metaMotos, total: metaTotal },
    pct_real_sobre_meta_mes: calcularPct(realTotal, metaTotal),
    proyeccion: { livianos: proyeccionLivianos, motos: proyeccionMotos, total: proyeccionTotal },
    pct_proyeccion_sobre_meta_mes: calcularPct(proyeccionTotal, metaTotal),
  }
}

/**
 * Comparativo interanual del Súper Informe — real del mismo rango de
 * fechas pero un año atrás (mismo día/mes, `anio - 1` en cada mes tocado),
 * reutilizando obtenerConteoDiarioConFallback() con el mismo criterio de
 * ventana que ya usa el cálculo del año en curso. Independiente del `caso`
 * (un_mes_actual/cruce_con_mes_actual/solo_cerrados) — sirve para los 3.
 */
async function calcularRealAnioAnteriorPorRango(
  fechaInicio: string,
  fechaFin: string,
  meses: { mes: number; anio: number }[]
): Promise<{ livianos: number; motos: number; total: number }> {
  const fechaInicioAnt = DateTime.fromISO(fechaInicio).minus({ years: 1 }).toISODate() as string
  const fechaFinAnt = DateTime.fromISO(fechaFin).minus({ years: 1 }).toISODate() as string

  let livianos = 0
  let motos = 0
  for (const { mes, anio } of meses) {
    const anioAnt = anio - 1
    const inicioMes = DateTime.fromObject({ year: anioAnt, month: mes, day: 1 }).toISODate() as string
    const finMes = (
      DateTime.fromObject({ year: anioAnt, month: mes, day: 1 }).endOf('month').toISODate()
    ) as string
    const ventanaInicio = fechaInicioAnt > inicioMes ? fechaInicioAnt : inicioMes
    const ventanaFin = fechaFinAnt < finMes ? fechaFinAnt : finMes
    if (ventanaFin < ventanaInicio) continue

    const { dias } = await obtenerConteoDiarioConFallback(mes, anioAnt)
    const diasVentana = dias.filter((d) => d.fecha >= ventanaInicio && d.fecha <= ventanaFin)
    livianos += diasVentana.reduce((acc, d) => acc + d.livianos, 0)
    motos += diasVentana.reduce((acc, d) => acc + d.motos, 0)
  }
  return { livianos, motos, total: livianos + motos }
}

/** Variación absoluta y % de `actual` contra `anterior` (null si no hay base). */
function calcularVariacion(
  actual: number,
  anterior: number
): { variacion_abs: number; variacion_pct: number | null } {
  return {
    variacion_abs: actual - anterior,
    variacion_pct: anterior > 0 ? Math.round(((actual - anterior) / anterior) * 1000) / 10 : null,
  }
}

/**
 * Rango "inmediatamente anterior" a [fechaInicio, fechaFin]: mismo número de
 * días, terminando el día antes de fechaInicio. Usado para el comparativo
 * de Ingresos por Canal (no existía ningún comparativo temporal para este
 * reporte antes de este cambio).
 */
function calcularRangoAnterior(fechaInicio: string, fechaFin: string): { inicio: string; fin: string } {
  const dias = Math.floor(DateTime.fromISO(fechaFin).diff(DateTime.fromISO(fechaInicio), 'days').days) + 1
  const fin = DateTime.fromISO(fechaInicio).minus({ days: 1 })
  const inicio = fin.minus({ days: dias - 1 })
  return { inicio: inicio.toISODate() as string, fin: fin.toISODate() as string }
}

/**
 * Costo Base RTM Global (comisiones es_config=true, asesor_id IS NULL) —
 * mismo patrón/fila que ya usa metasMensuales() en comisiones_controller.ts
 * como fallback cuando un asesor no tiene override propio.
 */
async function obtenerCostoBaseRtmGlobal(): Promise<{ moto: number; vehiculo: number }> {
  const globalCfg = await Comision.query()
    .where('es_config', true)
    .whereNull('asesor_id')
    .where((wb) => wb.where('valor_rtm_moto', '>', 0).orWhere('valor_rtm_vehiculo', '>', 0))
    .first()
  return {
    // Number(): valorRtmMoto/valorRtmVehiculo son columnas DECIMAL — Lucid
    // las devuelve como string ("141339.00"), no como number.
    moto: Number(globalCfg?.valorRtmMoto) || 0,
    vehiculo: Number(globalCfg?.valorRtmVehiculo) || 0,
  }
}

/**
 * Ingreso RTM Generado por asesor (SOLO meses reales, post-corte): cantidad
 * de unidades RTM logradas (comisiones, vía contarUnidadesRtmPorAsesor()) ×
 * Costo Base RTM (override del asesor si tiene, si no el Global) — separado
 * por canal (convenio/comercial, según el tipo fijo del asesor en
 * agentes_captacions.tipo) y tipo de vehículo.
 *
 * Compartida por metaComercialResumen() y metaComercialDetalleVehiculo() —
 * ambas necesitan la MISMA definición de "cuánto generó el asesor en RTM
 * real" para no divergir entre sí ni con Ficha Comercial/Súper Informe.
 *
 * 🆕 Corrección 2026-09-04: antes esta función contaba filas de
 * facturacion_tickets JOIN turnos_rtms (por ft.created_at, servicio_codigo
 * RTM), con el desglose convenio/comercial por ft.convenio_nombre — mismo
 * bug de sobreconteo ya corregido en computeMetaComercialSuperInforme() el
 * 2026-09-03 (facturacion_tickets cuenta cualquier ticket CONFIRMADA de RTM
 * exista o no una comisión real asociada; verificado con datos reales de
 * junio 2026: asesor 735 → 19 comisiones reales vs 104 tickets, asesor 734
 * → 19 vs 114). Ver diagnóstico completo en MAPA_DEL_SISTEMA_BACKEND.md — no
 * volver a usar facturacion_tickets acá sin revisarlo primero.
 */
export type IngresoRtmGeneradoCanal = {
  motos: number
  vehiculos: number
  pesosMotos: number
  pesosVehiculos: number
}
export type IngresoRtmGeneradoAsesor = {
  costoBaseMoto: number
  costoBaseVehiculo: number
  convenio: IngresoRtmGeneradoCanal
  comercial: IngresoRtmGeneradoCanal
}

export async function calcularIngresoRtmGeneradoPorAsesor(
  asesorIds: number[],
  fechaInicio: string,
  fechaFin: string
): Promise<Map<number, IngresoRtmGeneradoAsesor>> {
  const resultado = new Map<number, IngresoRtmGeneradoAsesor>()
  if (asesorIds.length === 0) return resultado

  const costoBaseGlobal = await obtenerCostoBaseRtmGlobal()
  const costoBaseConfigRows = await Comision.query()
    .where('es_config', true)
    .whereIn('asesor_id', asesorIds)
    .where((wb) => wb.where('valor_rtm_moto', '>', 0).orWhere('valor_rtm_vehiculo', '>', 0))
  const costoBasePorAsesor = new Map<number, { moto: number; vehiculo: number }>()
  for (const c of costoBaseConfigRows) {
    if (c.asesorId === null) continue
    // Number(): valorRtmMoto/valorRtmVehiculo son DECIMAL, Lucid los trae
    // como string — sin castear, costoBaseMoto/Vehiculo salían como string
    // en la respuesta de metaComercialDetalleVehiculo() (campo "tarifa").
    costoBasePorAsesor.set(c.asesorId, {
      moto: Number(c.valorRtmMoto) || costoBaseGlobal.moto,
      vehiculo: Number(c.valorRtmVehiculo) || costoBaseGlobal.vehiculo,
    })
  }
  const obtenerCostoBase = (asesorId: number) => costoBasePorAsesor.get(asesorId) ?? costoBaseGlobal

  // Pre-sembrado para TODOS los asesorIds pedidos (no solo los que tengan
  // filas en facturacion_tickets) — así el llamador siempre puede leer
  // costoBaseMoto/costoBaseVehiculo, incluso si el asesor no facturó nada
  // en el rango.
  for (const id of asesorIds) {
    const costoBase = obtenerCostoBase(id)
    resultado.set(id, {
      costoBaseMoto: costoBase.moto,
      costoBaseVehiculo: costoBase.vehiculo,
      convenio: { motos: 0, vehiculos: 0, pesosMotos: 0, pesosVehiculos: 0 },
      comercial: { motos: 0, vehiculos: 0, pesosMotos: 0, pesosVehiculos: 0 },
    })
  }

  const conteoRtm = await contarUnidadesRtmPorAsesor({ fechaInicio, fechaFin, asesorIds })
  if (conteoRtm.size > 0) {
    // Convenio/comercial ya no se decide por ticket (ft.convenio_nombre) —
    // comisiones no tiene ese dato por fila así de simple — sino por el tipo
    // FIJO del asesor, mismo criterio que ya usa el bloque de comisión real
    // (pesosConvenio/pesosComercial) en metaComercialResumen().
    const tipos = await AgenteCaptacion.query().whereIn('id', asesorIds).select('id', 'tipo')
    const tipoPorAsesor = new Map(tipos.map((a) => [a.id, a.tipo]))

    for (const [id, conteo] of conteoRtm) {
      const acc = resultado.get(id)
      if (!acc) continue // asesor_id fuera de los asesorIds pedidos (no debería pasar, whereIn ya filtra)
      const bucket = tipoPorAsesor.get(id) === 'ASESOR_CONVENIO' ? acc.convenio : acc.comercial
      if (conteo.rtmMotos > 0) {
        bucket.motos += conteo.rtmMotos
        bucket.pesosMotos += conteo.rtmMotos * acc.costoBaseMoto
      }
      if (conteo.rtmVehiculos > 0) {
        bucket.vehiculos += conteo.rtmVehiculos
        bucket.pesosVehiculos += conteo.rtmVehiculos * acc.costoBaseVehiculo
      }
    }
  }

  return resultado
}

/**
 * Variante de calcularIngresoRtmGeneradoPorAsesor() con bucketing por día
 * en 1 sola consulta (vía contarUnidadesRtmPorAsesorPorDia()), evita N+1 al
 * pedir un query por día para metaComercialDiario/Semanal/Proyectado (rama
 * real). asesorIds=null → agrega TODOS los agente_id que aparezcan en el
 * rango.
 *
 * Cada fecha del mapa devuelto SOLO existe si tuvo al menos una comisión RTM
 * real ese día — el llamador ya tiene el patrón `get(fecha) ?? 0` para los
 * días sin datos.
 *
 * 🆕 Corrección 2026-09-04: antes contaba filas de facturacion_tickets por
 * DATE(ft.created_at) — mismo bug de sobreconteo ya corregido en
 * calcularIngresoRtmGeneradoPorAsesor() (ver comentario ahí y en
 * MAPA_DEL_SISTEMA_BACKEND.md).
 */
async function calcularIngresoRtmGeneradoPorAsesorPorDia(
  asesorIds: number[] | null,
  fechaInicio: string,
  fechaFin: string
): Promise<Map<string, Map<number, IngresoRtmGeneradoAsesor>>> {
  const resultado = new Map<string, Map<number, IngresoRtmGeneradoAsesor>>()
  if (asesorIds !== null && asesorIds.length === 0) return resultado

  const conteoPorDia = await contarUnidadesRtmPorAsesorPorDia({ fechaInicio, fechaFin, asesorIds })
  if (conteoPorDia.size === 0) return resultado

  // Costo Base + tipo (convenio/comercial) solo para los asesores que
  // REALMENTE aparecen en los resultados — evita pedirlo para todo el
  // universo cuando asesorIds=null.
  const idsEncontrados = Array.from(
    new Set(Array.from(conteoPorDia.values()).flatMap((porAsesor) => Array.from(porAsesor.keys())))
  )
  const costoBaseGlobal = await obtenerCostoBaseRtmGlobal()
  const costoBaseConfigRows = await Comision.query()
    .where('es_config', true)
    .whereIn('asesor_id', idsEncontrados)
    .where((wb) => wb.where('valor_rtm_moto', '>', 0).orWhere('valor_rtm_vehiculo', '>', 0))
  const costoBasePorAsesor = new Map<number, { moto: number; vehiculo: number }>()
  for (const c of costoBaseConfigRows) {
    if (c.asesorId === null) continue
    costoBasePorAsesor.set(c.asesorId, {
      moto: Number(c.valorRtmMoto) || costoBaseGlobal.moto,
      vehiculo: Number(c.valorRtmVehiculo) || costoBaseGlobal.vehiculo,
    })
  }
  const obtenerCostoBase = (asesorId: number) => costoBasePorAsesor.get(asesorId) ?? costoBaseGlobal

  // Convenio/comercial por tipo FIJO del asesor — mismo criterio ya aplicado
  // en calcularIngresoRtmGeneradoPorAsesor().
  const tipos = await AgenteCaptacion.query().whereIn('id', idsEncontrados).select('id', 'tipo')
  const tipoPorAsesor = new Map(tipos.map((a) => [a.id, a.tipo]))

  for (const [fecha, porAsesor] of conteoPorDia) {
    const porAsesorOut = new Map<number, IngresoRtmGeneradoAsesor>()
    for (const [id, conteo] of porAsesor) {
      const costoBase = obtenerCostoBase(id)
      const acc: IngresoRtmGeneradoAsesor = {
        costoBaseMoto: costoBase.moto,
        costoBaseVehiculo: costoBase.vehiculo,
        convenio: { motos: 0, vehiculos: 0, pesosMotos: 0, pesosVehiculos: 0 },
        comercial: { motos: 0, vehiculos: 0, pesosMotos: 0, pesosVehiculos: 0 },
      }
      const bucket = tipoPorAsesor.get(id) === 'ASESOR_CONVENIO' ? acc.convenio : acc.comercial
      if (conteo.rtmMotos > 0) {
        bucket.motos += conteo.rtmMotos
        bucket.pesosMotos += conteo.rtmMotos * costoBase.moto
      }
      if (conteo.rtmVehiculos > 0) {
        bucket.vehiculos += conteo.rtmVehiculos
        bucket.pesosVehiculos += conteo.rtmVehiculos * costoBase.vehiculo
      }
      porAsesorOut.set(id, acc)
    }
    resultado.set(fecha, porAsesorOut)
  }

  return resultado
}

/* ======================== SÚPER INFORME — PDF ======================== */
// Mismo patrón visual que liquidacion_pagos_controller.ts / tramite_liquidaciones_controller.ts
// (pdfkit + pdfkit-table, color de marca #1a3c5e).

const SI_COLOR_MARCA = '#1a3c5e'
const SI_COLOR_GRIS = '#666666'
const SI_ANCHO_UTIL = 512 // 612pt (LETTER) - 2*50 de margen
const SI_MARGEN_X = 50

const formatPesoPdf = (valor: number | null | undefined): string =>
  `$ ${new Intl.NumberFormat('es-CO').format(Math.round(valor ?? 0))}`

const formatNumPdf = (valor: number | null | undefined): string =>
  valor === null || valor === undefined ? '—' : new Intl.NumberFormat('es-CO').format(valor)

const formatPctPdf = (valor: number | null | undefined): string =>
  valor === null || valor === undefined ? '—' : `${valor}%`

const formatFechaLargaPdf = (fechaIso: string): string =>
  DateTime.fromISO(fechaIso).setLocale('es').toFormat("d 'de' MMMM 'de' yyyy")

const MESES_LABEL_PDF = [
  'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
  'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre',
]

/** Franja de color con el título de la sección (ej. "1. Meta Mensual"). */
function siDibujarTituloSeccion(doc: any, numero: number, titulo: string, subtitulo?: string) {
  if (doc.y > doc.page.height - 150) doc.addPage()
  const y = doc.y
  doc.rect(SI_MARGEN_X, y, SI_ANCHO_UTIL, 28).fill(SI_COLOR_MARCA)
  doc
    .fillColor('#ffffff')
    .font('Helvetica-Bold')
    .fontSize(13)
    .text(`${numero}. ${titulo}`, SI_MARGEN_X + 12, y + 8)
  doc.fillColor('#000000')
  doc.y = y + 28 + 10
  if (subtitulo) {
    doc.font('Helvetica').fontSize(8).fillColor(SI_COLOR_GRIS).text(subtitulo, SI_MARGEN_X, doc.y, {
      width: SI_ANCHO_UTIL,
    })
    doc.fillColor('#000000')
    doc.moveDown(0.6)
  }
}

/** Fila de KPIs en texto (label chico arriba, valor grande en color de marca abajo), 3 por fila. */
function siDibujarKpis(doc: any, items: { label: string; value: string; color?: string }[]) {
  const porFila = 3
  const colWidth = SI_ANCHO_UTIL / porFila
  for (let i = 0; i < items.length; i += porFila) {
    const fila = items.slice(i, i + porFila)
    const y = doc.y
    fila.forEach((item, idx) => {
      const x = SI_MARGEN_X + idx * colWidth
      doc.font('Helvetica').fontSize(8).fillColor(SI_COLOR_GRIS).text(item.label, x, y, { width: colWidth - 10 })
      doc
        .font('Helvetica-Bold')
        .fontSize(12)
        .fillColor(item.color ?? SI_COLOR_MARCA)
        .text(item.value, x, y + 11, { width: colWidth - 10 })
    })
    doc.y = y + 36
  }
  doc.fillColor('#000000')
}

/** Color hex asociado a cada estado de calcularSemaforo(), para KPIs con semáforo visual. */
const SI_SEMAFORO_COLOR: Record<'VERDE' | 'AMARILLO' | 'ROJO' | 'SIN_META', string> = {
  VERDE: '#1e7e34',
  AMARILLO: '#b8860b',
  ROJO: '#c0392b',
  SIN_META: SI_COLOR_GRIS,
}
const SI_SEMAFORO_LABEL: Record<'VERDE' | 'AMARILLO' | 'ROJO' | 'SIN_META', string> = {
  VERDE: 'Verde',
  AMARILLO: 'Amarillo',
  ROJO: 'Rojo',
  SIN_META: 'Sin meta',
}

/**
 * Bloque de reconciliación RTM — se dibuja al inicio de la sección
 * "Ingresos por Canal" (3), la primera sección donde aparece un total de
 * turnos menor al de Meta Mensual/Producción por Líder. Explica el
 * desfase con el desglose exacto de computeReconciliacionFacturacionRtm(),
 * para que nunca quede como una pregunta sin respuesta.
 */
function siDibujarReconciliacionRtm(
  doc: any,
  r: { turnos_reales_total: number; con_factura_confirmada_rtm: number; pendientes_total: number; categorias: { label: string; cantidad: number }[] }
) {
  siDibujarSubtitulo(doc, 'Reconciliación contra turnos RTM reales')
  siDibujarKpis(doc, [
    { label: 'Turnos RTM reales del rango', value: formatNumPdf(r.turnos_reales_total) },
    { label: 'Con factura RTM confirmada', value: formatNumPdf(r.con_factura_confirmada_rtm) },
    { label: 'Pendientes / incompletos', value: formatNumPdf(r.pendientes_total), color: r.pendientes_total > 0 ? SI_COLOR_GRIS : undefined },
  ])
  if (r.categorias.length > 0) {
    doc.font('Helvetica').fontSize(8).fillColor(SI_COLOR_GRIS)
    for (const c of r.categorias) {
      doc.text(`•  ${c.label}: ${formatNumPdf(c.cantidad)}`, SI_MARGEN_X + 6, doc.y, { width: SI_ANCHO_UTIL - 6 })
    }
    doc.fillColor('#000000')
  }
  doc.moveDown(0.6)
}

/**
 * Nota corta de reconciliación para secciones que dependen de facturación
 * confirmada (Servicios, Retención) — remite al detalle completo de la
 * sección 3 en vez de repetir la tabla.
 */
function siDibujarNotaReconciliacionRtm(
  doc: any,
  r: { turnos_reales_total: number; pendientes_total: number },
  notaExtra?: string
) {
  doc
    .font('Helvetica-Oblique')
    .fontSize(7)
    .fillColor(SI_COLOR_GRIS)
    .text(
      `De los ${formatNumPdf(r.turnos_reales_total)} turnos RTM reales del rango, ${formatNumPdf(r.pendientes_total)} están pendientes de facturar o con ticket incompleto — ver detalle en sección 3 (Ingresos por Canal).` +
        (notaExtra ? ` ${notaExtra}` : ''),
      SI_MARGEN_X,
      doc.y,
      { width: SI_ANCHO_UTIL }
    )
  doc.fillColor('#000000')
  doc.moveDown(0.4)
}

/** Título chico de sub-tabla dentro de una sección (ej. "Por Canal"). */
function siDibujarSubtitulo(doc: any, texto: string) {
  if (doc.y > doc.page.height - 100) doc.addPage()
  doc.font('Helvetica-Bold').fontSize(10).fillColor(SI_COLOR_MARCA).text(texto, SI_MARGEN_X, doc.y)
  doc.fillColor('#000000')
  doc.moveDown(0.3)
}

/**
 * Meta ($) de un asesor en el Súper Informe: "Sin meta" si no hay fila en
 * meta_comercial_asesor en ningún mes del periodo; "Incompleta" si falta la
 * fila de algún mes (no se suma parcialmente).
 */
function textoMetaPesos(
  a: { meta_pesos: number | null; tiene_meta: boolean },
  formato: (n: number) => string
): string {
  if (a.meta_pesos !== null) return formato(a.meta_pesos)
  return a.tiene_meta ? 'Incompleta' : 'Sin meta'
}

/**
 * Meta (Veh): "Sin meta" solo si no hay fila; "—" si hay fila pero sin
 * meta_vehiculos (campo opcional) o el periodo está incompleto.
 */
function textoMetaVehiculos(
  a: { meta_vehiculos: number | null; tiene_meta: boolean },
  formato: (n: number) => string
): string {
  if (a.meta_vehiculos !== null) return formato(a.meta_vehiculos)
  return a.tiene_meta ? '—' : 'Sin meta'
}

/** Dibuja una tabla con el estilo estándar (encabezado blanco sobre color de marca, totales en negrita). */
async function siDibujarTabla(
  doc: any,
  headers: { label: string; property: string; width: number; align?: 'left' | 'right' | 'center' }[],
  filas: Record<string, string | number>[],
  filaTotalIndex: number | number[] | null = null,
  filasInformativas: number[] = []
) {
  const filasNegrita = filaTotalIndex === null ? [] : ([] as number[]).concat(filaTotalIndex)
  // pdfkit-table solo lee headerColor/headerOpacity de CADA objeto de
  // columna (dh.headerColor dentro de document.js), no de la opción global
  // `headerColor` pasada a .table() — por eso el color de marca no se
  // aplicaba y addBackground() caía a su default ("grey", opacity 0.1),
  // el gris clarísimo casi ilegible que se veía. Se inyecta en cada columna.
  const headersConColor = headers.map((h) => ({
    ...h,
    headerColor: SI_COLOR_MARCA,
    headerOpacity: 1,
  }))
  await doc.table(
    { headers: headersConColor, datas: filas },
    {
      prepareHeader: () => doc.font('Helvetica-Bold').fontSize(8).fillColor('#ffffff'),
      prepareRow: (_row: any, _col: number, indexRow: number) => {
        const esTotal = filasNegrita.includes(indexRow)
        const esInformativa = filasInformativas.includes(indexRow)
        doc
          .font(esTotal ? 'Helvetica-Bold' : esInformativa ? 'Helvetica-Oblique' : 'Helvetica')
          .fontSize(8)
          .fillColor(esInformativa ? SI_COLOR_GRIS : '#000000')
      },
      columnSpacing: 4,
      padding: 5,
    }
  )
  doc.fillColor('#000000')
}

function siDibujarPortada(
  doc: any,
  opts: { fechaInicio: string; fechaFin: string; generadoPor: string; fechaGeneracion: string }
) {
  doc.rect(0, 0, doc.page.width, 200).fill(SI_COLOR_MARCA)

  doc
    .fillColor('#ffffff')
    .font('Helvetica-Bold')
    .fontSize(24)
    .text('Súper Informe', SI_MARGEN_X, 100, { align: 'center', width: doc.page.width - 100 })
  doc
    .font('Helvetica')
    .fontSize(13)
    .text('Reporte Consolidado', SI_MARGEN_X, 133, { align: 'center', width: doc.page.width - 100 })

  doc.fillColor('#000000')
  doc.y = 320

  doc
    .font('Helvetica-Bold')
    .fontSize(11)
    .fillColor(SI_COLOR_GRIS)
    .text('Rango del informe', SI_MARGEN_X, doc.y, { align: 'center', width: doc.page.width - 100 })
  doc.moveDown(0.4)
  doc
    .font('Helvetica-Bold')
    .fontSize(15)
    .fillColor(SI_COLOR_MARCA)
    .text(
      `${formatFechaLargaPdf(opts.fechaInicio)}  —  ${formatFechaLargaPdf(opts.fechaFin)}`,
      SI_MARGEN_X,
      doc.y,
      { align: 'center', width: doc.page.width - 100 }
    )

  doc.moveDown(2.5)
  doc
    .font('Helvetica')
    .fontSize(10)
    .fillColor(SI_COLOR_GRIS)
    .text(`Generado el ${opts.fechaGeneracion}`, SI_MARGEN_X, doc.y, {
      align: 'center',
      width: doc.page.width - 100,
    })
  doc.moveDown(0.3)
  doc.text(`Por: ${opts.generadoPor}`, SI_MARGEN_X, doc.y, {
    align: 'center',
    width: doc.page.width - 100,
  })

  doc.moveDown(3)
  doc
    .fontSize(9)
    .fillColor('#999999')
    .text(
      'Secciones: Meta Mensual · Meta Comercial por Asesor · Ingresos por Canal · Servicios (RTM) · ' +
        'Retención de Clientes · Descuentos · Producción por Líder',
      SI_MARGEN_X + 20,
      doc.y,
      { align: 'center', width: doc.page.width - 140 }
    )

  doc.fillColor('#000000')
}

/**
 * Nombre de una fila por canal (canal_reporte_service: las tablas ya traen
 * los 5 canales en orden fijo, con ceros); los subcanales de Asesor van
 * sangrados y la línea informativa "de los cuales, por convenio" lleva su %
 * sobre Asesor comercial (no tiene % del total y no suma).
 */
const siNombreFilaCanal = (c: {
  nombre: string
  es_subcanal: boolean
  es_informativa?: boolean
  porcentaje_sobre_asesor_comercial?: number
}) => {
  if (c.es_informativa) {
    return `        ${c.nombre} (${formatPctPdf(c.porcentaje_sobre_asesor_comercial ?? 0)} de Asesor comercial)`
  }
  return c.es_subcanal ? `    · ${c.nombre}` : c.nombre
}

/** Índices de las filas informativas (se dibujan en cursiva gris). */
const siIndicesInformativos = (filas: { es_informativa?: boolean }[]) =>
  filas.flatMap((f, i) => (f.es_informativa ? [i] : []))

/** Aviso de fecha confiable del desglose por canal (si el rango empieza antes). */
function siDibujarAvisoCanal(doc: any, aviso: { aplica: boolean; mensaje: string | null }) {
  if (!aviso.aplica || !aviso.mensaje) return
  doc
    .font('Helvetica-Oblique')
    .fontSize(7)
    .fillColor('#b45309')
    .text(`Aviso: ${aviso.mensaje}`, SI_MARGEN_X, doc.y, { width: SI_ANCHO_UTIL })
  doc.fillColor('#000000')
  doc.moveDown(0.4)
}

/**
 * Construye el PDF completo del Súper Informe: portada + 9 secciones (una
 * por página), reutilizando los datos ya calculados/verificados por los
 * compute*() de cada reporte — este builder solo dibuja, no vuelve a
 * calcular nada.
 */
type SuperInformeDatos = {
  fechaInicio: string
  fechaFin: string
  generadoPor: string
  // Orden nuevo del Súper Informe: Meta Mensual, Meta Comercial, Ingresos
  // por Canal, Servicios, Retención, Descuentos, Producción por Líder,
  // Resumen contable (8, incluye segundas veces).
  metaMensual: Awaited<ReturnType<ReportesAdministrativosController['computeMetaMensualSuperInforme']>>
  metaComercial: Awaited<ReturnType<ReportesAdministrativosController['computeMetaComercialSuperInforme']>>
  ingresosCanal: Awaited<ReturnType<ReportesAdministrativosController['computeIngresosPorCanal']>>
  ingresosCanalAnterior: Awaited<ReturnType<ReportesAdministrativosController['computeIngresosPorCanal']>>
  servicios: Awaited<ReturnType<ReportesAdministrativosController['computeReporteServicios']>>
  retencion: Awaited<ReturnType<ReportesAdministrativosController['computeRetencionClientes']>>
  descuentosTipo: Awaited<ReturnType<ReportesAdministrativosController['computeDescuentosPorTipo']>>
  descuentosCanal: Awaited<ReturnType<ReportesAdministrativosController['computeDescuentosPorCanal']>>
  descuentosAutorizador: Awaited<
    ReturnType<ReportesAdministrativosController['computeDescuentosPorAutorizador']>
  >
  produccionLider: Awaited<ReturnType<ReportesAdministrativosController['computeProduccionPorLider']>>
  reconciliacionRtm: Awaited<
    ReturnType<ReportesAdministrativosController['computeReconciliacionFacturacionRtm']>
  >
  resumenContable: ResumenContableRango
  // Telemercadeo (9): mismo cálculo que Control de Telemercadeo → Resumen.
  telemercadeo: SeccionTelemercadeo
}

/**
 * Dibuja la portada + las 9 secciones (todo EXCEPTO el pie de página) sobre
 * un `doc` ya creado. Se usa dos veces desde construirSuperInformePdf():
 * una pasada "sonda" (para saber cuántas páginas físicas va a ocupar,
 * incluyendo el desborde automático de las tablas largas) y una pasada real
 * que sí incluye el pie de página en cada hoja — necesario porque
 * switchToPage()/bufferedPageRange() después de dibujar todo el contenido
 * no reposiciona el cursor de forma confiable con pdfkit-table y termina
 * agregando una página en blanco por cada pie de página añadido.
 */
async function dibujarContenidoSuperInforme(doc: any, datos: SuperInformeDatos, fechaGeneracion: string) {
  // ===== Portada =====
  siDibujarPortada(doc, {
    fechaInicio: datos.fechaInicio,
    fechaFin: datos.fechaFin,
    generadoPor: datos.generadoPor,
    fechaGeneracion,
  })

  const CASO_LABEL: Record<string, string> = {
    un_mes_actual: 'Rango dentro de un mismo mes en curso.',
    cruce_con_mes_actual: 'El rango cruza meses ya cerrados con el mes en curso — meta y real sumados de todos los meses tocados; la proyección aplica solo al tramo del mes en curso.',
    solo_cerrados: 'El rango cruza solo meses ya cerrados — se muestra real vs. meta combinada, sin proyección.',
  }

  // ===== 1. Meta Mensual =====
  doc.addPage()
  const mm = datos.metaMensual
  siDibujarTituloSeccion(
    doc,
    1,
    'Meta Mensual',
    'Avance de turnos RTM (livianos + motos) contra la meta configurada del mes, con proyección de cierre y comparativo contra el mismo rango del año anterior. Fuente: turnos_rtms (o histórico en meses cerrados) vs. configuracion_meta_mensual.'
  )
  doc.font('Helvetica-Oblique').fontSize(8).fillColor(SI_COLOR_GRIS).text(CASO_LABEL[mm.caso], SI_MARGEN_X, doc.y, { width: SI_ANCHO_UTIL })
  doc.fillColor('#000000')
  doc.moveDown(0.4)
  siDibujarKpis(doc, [
    { label: 'Real del rango', value: formatNumPdf(mm.real_total.total) },
    { label: 'Meta del mes completo', value: formatNumPdf(mm.meta_total.total) },
    {
      label: '% de la meta del mes',
      value: `${formatPctPdf(mm.pct_real_sobre_meta)} (${SI_SEMAFORO_LABEL[mm.semaforo]})`,
      color: SI_SEMAFORO_COLOR[mm.semaforo],
    },
    {
      label: 'Livianos (real / meta)',
      value: `${formatNumPdf(mm.real_total.livianos)} / ${formatNumPdf(mm.meta_total.livianos)}`,
    },
    {
      label: 'Motos (real / meta)',
      value: `${formatNumPdf(mm.real_total.motos)} / ${formatNumPdf(mm.meta_total.motos)}`,
    },
    {
      label: 'Proyección de cierre del mes',
      value: mm.proyeccion_total ? formatNumPdf(mm.proyeccion_total.total) : 'No aplica',
    },
    { label: '% de la meta proyectado', value: formatPctPdf(mm.pct_proyeccion_sobre_meta) },
    { label: 'Mismo rango, año anterior', value: formatNumPdf(mm.real_anio_anterior.total) },
    {
      label: 'Variación interanual',
      value: `${mm.variacion_abs >= 0 ? '+' : ''}${formatNumPdf(mm.variacion_abs)} (${formatPctPdf(mm.variacion_pct)})`,
      color: mm.variacion_abs >= 0 ? '#1e7e34' : '#c0392b',
    },
  ])
  doc.moveDown(0.5)
  siDibujarSubtitulo(doc, 'Detalle por mes tocado')
  await siDibujarTabla(
    doc,
    [
      { label: 'Mes', property: 'mes', width: 110 },
      { label: 'Meta', property: 'meta', width: 130, align: 'right' },
      { label: 'Real', property: 'real', width: 130, align: 'right' },
      { label: '% Avance', property: 'pct', width: 90, align: 'right' },
    ],
    mm.detalle_por_mes.map((m) => ({
      mes: `${MESES_LABEL_PDF[m.mes - 1]} ${m.anio}${m.es_mes_actual ? ' (actual)' : ''}`,
      meta: formatNumPdf(m.meta.total),
      real: formatNumPdf(m.real.total),
      pct: formatPctPdf(calcularPct(m.real.total, m.meta.total)),
    }))
  )

  // ===== 2. Meta Comercial por Asesor =====
  doc.addPage()
  const mc = datos.metaComercial
  siDibujarTituloSeccion(
    doc,
    2,
    'Meta Comercial por Asesor',
    'Comisión ganada por asesor tipo Asesor Comercial (pagada vs. pendiente, sin comparar contra meta) y avance de meta comercial comparado contra el Ingreso RTM Generado — lo que el asesor realmente facturó, no su comisión. Fuente: comisiones y facturacion_tickets (o histórico en meses cerrados) vs. meta_comercial_asesor.'
  )
  doc.font('Helvetica-Oblique').fontSize(8).fillColor(SI_COLOR_GRIS).text(CASO_LABEL[mc.caso], SI_MARGEN_X, doc.y, { width: SI_ANCHO_UTIL })
  doc.fillColor('#000000')
  doc.moveDown(0.3)
  if (mc.nota) {
    doc
      .font('Helvetica-Oblique')
      .fontSize(7)
      .fillColor(SI_COLOR_GRIS)
      .text(mc.nota, SI_MARGEN_X, doc.y, { width: SI_ANCHO_UTIL })
    doc.fillColor('#000000')
    doc.moveDown(0.4)
  }
  siDibujarKpis(doc, [
    {
      label: 'Ingreso RTM Generado / Meta',
      value: `${formatPesoPdf(mc.kpis.ingreso_rtm_generado)} / ${mc.kpis.meta_pesos === null ? 'Sin meta' : formatPesoPdf(mc.kpis.meta_pesos)}`,
    },
    { label: 'Convenio (Comisión)', value: formatPesoPdf(mc.kpis.pesos_convenio) },
    { label: 'Propio (Comisión)', value: formatPesoPdf(mc.kpis.pesos_comercial) },
    {
      label: 'Proyección de cierre (Ingreso RTM)',
      value: mc.kpis.proyeccion_cierre_ingreso === null ? '—' : formatPesoPdf(mc.kpis.proyeccion_cierre_ingreso),
    },
  ])
  doc.moveDown(0.5)

  // ===== 2a. Comisión (Tabla A) — puramente informativa, sin meta =====
  siDibujarSubtitulo(doc, 'Comisión')
  if (!mc.comision_estado_disponible) {
    doc
      .font('Helvetica-Oblique')
      .fontSize(7)
      .fillColor(SI_COLOR_GRIS)
      .text(
        'El desglose Comisión Pagada / Pendiente no está disponible en meses históricos — se muestra "N/D" en esos casos.',
        SI_MARGEN_X,
        doc.y,
        { width: SI_ANCHO_UTIL }
      )
    doc.fillColor('#000000')
    doc.moveDown(0.3)
  }
  await siDibujarTabla(
    doc,
    [
      { label: 'Asesor', property: 'asesor', width: 220 },
      { label: 'Total (Comisión)', property: 'total', width: 100, align: 'right' },
      { label: 'Com. Pagada', property: 'comisionPagada', width: 96, align: 'right' },
      { label: 'Com. Pendiente', property: 'comisionPendiente', width: 96, align: 'right' },
    ],
    mc.asesores.map((a) => ({
      asesor: a.asesor_nombre,
      total: formatPesoPdf(a.pesos_total),
      comisionPagada: mc.comision_estado_disponible ? formatPesoPdf(a.comision_pagada) : 'N/D',
      comisionPendiente: mc.comision_estado_disponible ? formatPesoPdf(a.comision_pendiente) : 'N/D',
    }))
  )
  doc
    .font('Helvetica-Oblique')
    .fontSize(7)
    .fillColor(SI_COLOR_GRIS)
    .text(
      'Comisión ganada por el asesor — no se compara contra meta (la meta se compara contra Ingreso RTM Generado, ver tabla "Avance de Meta Comercial" más abajo). Desglose Convenio vs. Propio disponible en el reporte individual "Meta Comercial por Asesor".',
      SI_MARGEN_X,
      doc.y,
      { width: SI_ANCHO_UTIL }
    )
  doc.fillColor('#000000')

  // ===== 2b. Unidades e Ingreso RTM Generado por Asesor (Tabla B) =====
  doc.moveDown(0.8)
  siDibujarSubtitulo(doc, 'Unidades e Ingreso RTM Generado por Asesor')
  // Meta (Veh) / Faltante (Veh) solo si algún asesor del periodo tiene meta en
  // unidades; si no, se ocultan y la columna Asesor toma ese ancho.
  const columnasMetaVeh: Parameters<typeof siDibujarTabla>[1] = mc.hay_meta_vehiculos
    ? [
        { label: 'Meta (Veh)', property: 'metaVeh', width: 55, align: 'right' },
        { label: 'Motos', property: 'motos', width: 45, align: 'right' },
        { label: 'Vehículos', property: 'vehiculos', width: 50, align: 'right' },
        { label: 'Faltante (Veh)', property: 'faltanteVeh', width: 55, align: 'right' },
      ]
    : [
        { label: 'Motos', property: 'motos', width: 45, align: 'right' },
        { label: 'Vehículos', property: 'vehiculos', width: 50, align: 'right' },
      ]
  await siDibujarTabla(
    doc,
    [
      { label: 'Asesor', property: 'asesor', width: mc.hay_meta_vehiculos ? 80 : 190 },
      ...columnasMetaVeh,
      { label: 'Costo Base Moto', property: 'costoBaseMoto', width: 72, align: 'right' },
      { label: 'Costo Base Vehículo', property: 'costoBaseVehiculo', width: 72, align: 'right' },
      { label: 'Ingreso RTM Generado', property: 'ingreso', width: 83, align: 'right' },
    ],
    mc.asesores.map((a) => ({
      asesor: a.asesor_nombre,
      metaVeh: textoMetaVehiculos(a, formatNumPdf),
      motos: formatNumPdf(a.logrado_motos),
      vehiculos: formatNumPdf(a.logrado_vehiculos),
      faltanteVeh: a.faltante_vehiculos === null ? '—' : formatNumPdf(a.faltante_vehiculos),
      costoBaseMoto: a.costo_base_moto === null ? '—' : formatPesoPdf(a.costo_base_moto),
      costoBaseVehiculo: a.costo_base_vehiculo === null ? '—' : formatPesoPdf(a.costo_base_vehiculo),
      ingreso: formatPesoPdf(a.ingreso_rtm_generado),
    }))
  )
  doc
    .font('Helvetica-Oblique')
    .fontSize(7)
    .fillColor(SI_COLOR_GRIS)
    .text(
      'Motos/Vehículos = unidades facturadas atribuidas al asesor (facturacion_tickets), no filas de comisiones. Ingreso RTM Generado = unidades × Costo Base, NO comisión. Costo Base: en meses reales, config individual del asesor (con fallback al valor Global si no tiene override propio); en meses históricos, la tarifa real de ese asesor/mes — en rangos que cruzan varios meses con tarifas distintas, estas columnas muestran el valor del mes más reciente tocado (el Ingreso sí se calcula mes a mes con la tarifa correspondiente). En meses históricos sin detalle por tipo de vehículo cargado, ese mes no aporta a Motos/Vehículos/Ingreso (sí sigue sumando en la Comisión de la tabla anterior).',
      SI_MARGEN_X,
      doc.y,
      { width: SI_ANCHO_UTIL }
    )
  doc.fillColor('#000000')

  // ===== 2c. Avance de Meta Comercial — Ingreso RTM (Tabla C) =====
  doc.moveDown(0.8)
  siDibujarSubtitulo(doc, 'Avance de Meta Comercial (Ingreso RTM)')
  await siDibujarTabla(
    doc,
    [
      { label: 'Asesor', property: 'asesor', width: 95 },
      { label: 'Ingreso RTM Generado', property: 'ingreso', width: 80, align: 'right' },
      { label: 'Meta ($)', property: 'meta', width: 75, align: 'right' },
      { label: '% Avance', property: 'pctAvance', width: 45, align: 'right' },
      { label: 'Cumplió', property: 'cumplio', width: 40, align: 'center' },
      { label: 'Faltante', property: 'faltante', width: 75, align: 'right' },
      { label: 'Proy. Cierre', property: 'proyeccion', width: 75, align: 'right' },
    ],
    mc.asesores.map((a) => ({
      asesor: a.asesor_nombre,
      ingreso: formatPesoPdf(a.ingreso_rtm_generado),
      meta: textoMetaPesos(a, formatPesoPdf),
      pctAvance: a.pct_avance === null ? '—' : formatPctPdf(a.pct_avance),
      cumplio: a.cumplio === null ? '—' : a.cumplio ? 'Sí' : 'No',
      faltante: a.faltante === null ? '—' : formatPesoPdf(a.faltante),
      proyeccion: formatPesoPdf(a.proyeccion_cierre_ingreso),
    }))
  )
  doc
    .font('Helvetica-Oblique')
    .fontSize(7)
    .fillColor(SI_COLOR_GRIS)
    .text(
      'Meta comparada contra el Ingreso RTM Generado (lo que el asesor facturó), NO contra su comisión. "Faltante" se limita a 0 cuando ya se cumplió la meta.',
      SI_MARGEN_X,
      doc.y,
      { width: SI_ANCHO_UTIL }
    )
  doc.fillColor('#000000')

  // ===== 2d. Meta Comercial por Asesor — Descuentos dados (Comercial + Convenio) =====
  if (mc.descuentosPorAsesor.length > 0) {
    doc.moveDown(0.8)
    siDibujarSubtitulo(doc, 'Descuentos dados por asesor (Comercial y Convenio)')
    await siDibujarTabla(
      doc,
      [
        { label: 'Asesor', property: 'asesor', width: 200 },
        { label: 'Tipo', property: 'tipo', width: 172 },
        { label: 'Cantidad', property: 'cantidad', width: 70, align: 'right' },
        { label: 'Total', property: 'total', width: 70, align: 'right' },
      ],
      mc.descuentosPorAsesor.map((d) => ({
        asesor: d.asesor_nombre,
        tipo: d.nombre,
        cantidad: formatNumPdf(d.cantidad),
        total: formatPesoPdf(d.total_descuentos),
      }))
    )
  }

  // ===== 3. Ingresos por Canal =====
  doc.addPage()
  siDibujarTituloSeccion(
    doc,
    3,
    'Ingresos por Canal',
    'Vehículos facturados e ingresos por canal de captación (RTM, estado CONFIRMADA), comparado contra el período inmediatamente anterior de igual duración. Fuente: facturacion_tickets.'
  )
  siDibujarReconciliacionRtm(doc, datos.reconciliacionRtm)
  siDibujarAvisoCanal(doc, datos.ingresosCanalAnterior.aviso_canal)
  const filasIngresosCanal = datos.ingresosCanal.por_canal
  const canalAnteriorMap = new Map(datos.ingresosCanalAnterior.por_canal.map((c) => [c.canal, c]))
  doc
    .font('Helvetica-Oblique')
    .fontSize(7)
    .fillColor(SI_COLOR_GRIS)
    .text(
      `Período anterior comparado: ${formatFechaLargaPdf(datos.ingresosCanalAnterior.fecha_inicio)} — ${formatFechaLargaPdf(datos.ingresosCanalAnterior.fecha_fin)}.`,
      SI_MARGEN_X,
      doc.y,
      { width: SI_ANCHO_UTIL }
    )
  doc.fillColor('#000000')
  doc.moveDown(0.4)
  await siDibujarTabla(
    doc,
    [
      { label: 'Canal', property: 'canal', width: 108 },
      { label: 'Vehículos', property: 'vehiculos', width: 50, align: 'right' },
      { label: 'Total Bruto', property: 'totalBruto', width: 76, align: 'right' },
      { label: 'Total Neto', property: 'totalNeto', width: 76, align: 'right' },
      { label: 'Prom. Ticket', property: 'promedio', width: 62, align: 'right' },
      { label: 'Var. vs. Anterior', property: 'variacion', width: 78, align: 'right' },
      { label: '% del Total', property: 'pctTotal', width: 62, align: 'right' },
    ],
    [
      ...filasIngresosCanal.map((c) => {
        const anterior = canalAnteriorMap.get(c.canal)
        const variacion = calcularVariacion(c.total_bruto, anterior?.total_bruto ?? 0)
        const pctTotal = datos.ingresosCanal.totales.total_bruto > 0
          ? Math.round((c.total_bruto / datos.ingresosCanal.totales.total_bruto) * 10000) / 100
          : 0
        return {
          canal: siNombreFilaCanal(c),
          vehiculos: formatNumPdf(c.cantidad),
          totalBruto: formatPesoPdf(c.total_bruto),
          totalNeto: formatPesoPdf(c.total_neto),
          promedio: formatPesoPdf(c.promedio_ticket),
          variacion: `${variacion.variacion_abs >= 0 ? '+' : ''}${formatPctPdf(variacion.variacion_pct)}`,
          pctTotal: c.es_informativa ? '—' : formatPctPdf(pctTotal),
        }
      }),
      {
        canal: 'Totales',
        vehiculos: formatNumPdf(datos.ingresosCanal.totales.cantidad),
        totalBruto: formatPesoPdf(datos.ingresosCanal.totales.total_bruto),
        totalNeto: formatPesoPdf(datos.ingresosCanal.totales.total_neto),
        promedio: formatPesoPdf(datos.ingresosCanal.totales.promedio_ticket),
        variacion: formatPctPdf(
          calcularVariacion(
            datos.ingresosCanal.totales.total_bruto,
            datos.ingresosCanalAnterior.totales.total_bruto
          ).variacion_pct
        ),
        pctTotal: formatPctPdf(100),
      },
    ],
    filasIngresosCanal.length,
    siIndicesInformativos(filasIngresosCanal)
  )

  // ===== 4. Servicios (RTM) =====
  doc.addPage()
  siDibujarTituloSeccion(
    doc,
    4,
    'Servicios (RTM)',
    'Turnos y facturación por servicio y tipo de vehículo: valor Estimado (turnos × tarifa configurada), Costo Base (referencia interna RTM) y valor Real cobrado (post-descuento, directo de la factura). Fuente: turnos_rtms + facturacion_tickets + tarifas_servicios + comisiones.'
  )

  // Inserta una fila "TOTAL" (Moto + Vehículo) después de cada grupo de
  // filas del mismo servicio — mismo criterio que filasConSubtotal en
  // ReporteServicios.vue (el detalle ya viene ordenado por servicio).
  const filasServicios: {
    servicio: string
    tipo: string
    turnos: string
    estBruto: string
    estNeto: string
    costoBase: string
    realBruto: string
    realNeto: string
  }[] = []
  let siIdx = 0
  const siDetalle = datos.servicios.detalle
  while (siIdx < siDetalle.length) {
    const codigo = siDetalle[siIdx].codigo_servicio
    const grupo = []
    while (siIdx < siDetalle.length && siDetalle[siIdx].codigo_servicio === codigo) {
      grupo.push(siDetalle[siIdx])
      siIdx++
    }
    for (const d of grupo) {
      filasServicios.push({
        servicio: `${d.codigo_servicio} - ${d.nombre_servicio}`,
        tipo: d.tipo_vehiculo === 'MOTO' ? 'Moto' : 'Vehículo',
        turnos: formatNumPdf(d.turnos),
        estBruto: formatPesoPdf(d.total_generado),
        estNeto: formatPesoPdf(d.total_neto),
        costoBase: formatPesoPdf(d.costo_base),
        realBruto: formatPesoPdf(d.valor_real_bruto),
        realNeto: formatPesoPdf(d.valor_real_neto),
      })
    }
    if (grupo.length > 1) {
      filasServicios.push({
        servicio: `${grupo[0].nombre_servicio} · Total`,
        tipo: '',
        turnos: formatNumPdf(grupo.reduce((acc, r) => acc + r.turnos, 0)),
        estBruto: formatPesoPdf(grupo.reduce((acc, r) => acc + r.total_generado, 0)),
        estNeto: formatPesoPdf(grupo.reduce((acc, r) => acc + r.total_neto, 0)),
        costoBase: formatPesoPdf(grupo.reduce((acc, r) => acc + r.costo_base, 0)),
        realBruto: formatPesoPdf(grupo.reduce((acc, r) => acc + r.valor_real_bruto, 0)),
        realNeto: formatPesoPdf(grupo.reduce((acc, r) => acc + r.valor_real_neto, 0)),
      })
    }
  }
  filasServicios.push({
    servicio: 'Totales',
    tipo: '',
    turnos: formatNumPdf(datos.servicios.totales.turnos),
    estBruto: formatPesoPdf(datos.servicios.totales.total_generado),
    estNeto: formatPesoPdf(datos.servicios.totales.total_neto),
    costoBase: formatPesoPdf(datos.servicios.totales.costo_base),
    realBruto: formatPesoPdf(datos.servicios.totales.valor_real_bruto),
    realNeto: formatPesoPdf(datos.servicios.totales.valor_real_neto),
  })

  await siDibujarTabla(
    doc,
    [
      { label: 'Servicio', property: 'servicio', width: 100 },
      { label: 'Tipo', property: 'tipo', width: 40 },
      { label: 'Turnos', property: 'turnos', width: 42, align: 'right' },
      { label: 'Est. Bruto', property: 'estBruto', width: 62, align: 'right' },
      { label: 'Est. Neto', property: 'estNeto', width: 58, align: 'right' },
      { label: 'Costo Base', property: 'costoBase', width: 62, align: 'right' },
      { label: 'Real Bruto', property: 'realBruto', width: 74, align: 'right' },
      { label: 'Real Neto', property: 'realNeto', width: 74, align: 'right' },
    ],
    filasServicios,
    filasServicios.length - 1
  )
  doc
    .font('Helvetica-Oblique')
    .fontSize(7)
    .fillColor(SI_COLOR_GRIS)
    .text(
      'Estimado = turnos × tarifa configurada (servicios sin tarifa muestran $0). Costo Base = turnos × valor RTM Global de referencia (comisiones, config general) — solo aplica a filas RTM, no ajustado por override individual de asesor. Real = directo de la factura, ya refleja descuentos aplicados.',
      SI_MARGEN_X,
      doc.y,
      { width: SI_ANCHO_UTIL }
    )
  doc.fillColor('#000000')
  siDibujarNotaReconciliacionRtm(
    doc,
    datos.reconciliacionRtm,
    'La columna "Turnos" de esta tabla ya incluye el total real (no está filtrada por factura) — son las columnas "Real Bruto"/"Real Neto" las que solo reflejan los turnos con ticket confirmado.'
  )

  // ===== 5. Retención de Clientes =====
  doc.addPage()
  siDibujarTituloSeccion(
    doc,
    5,
    'Retención de Clientes',
    `Clientes Nuevos, Recurrentes y Recuperados en el rango, por canal y por mes. Meses mínimos para recurrencia: ${datos.retencion.meses_minimos}. Fuente: turnos_rtms + facturacion_tickets + clientes.`
  )
  siDibujarNotaReconciliacionRtm(doc, datos.reconciliacionRtm)
  siDibujarKpis(doc, [
    { label: 'Nuevos', value: `${formatNumPdf(datos.retencion.resumen.nuevos.cantidad)} (${formatPctPdf(datos.retencion.resumen.nuevos.porcentaje)}) — ${formatPesoPdf(datos.retencion.resumen.nuevos.total_bruto)}` },
    { label: 'Recurrentes', value: `${formatNumPdf(datos.retencion.resumen.recurrentes.cantidad)} (${formatPctPdf(datos.retencion.resumen.recurrentes.porcentaje)}) — ${formatPesoPdf(datos.retencion.resumen.recurrentes.total_bruto)}` },
    { label: 'Recuperaciones', value: `${formatNumPdf(datos.retencion.resumen.recuperaciones.cantidad)} (${formatPctPdf(datos.retencion.resumen.recuperaciones.porcentaje)}) — ${formatPesoPdf(datos.retencion.resumen.recuperaciones.total_bruto)}` },
  ])
  doc.moveDown(0.5)
  siDibujarSubtitulo(doc, 'Por Canal')
  siDibujarAvisoCanal(doc, datos.retencion.aviso_canal)
  const filasRetencionCanal = datos.retencion.por_canal
  await siDibujarTabla(
    doc,
    [
      { label: 'Canal', property: 'canal', width: 120 },
      { label: 'Nuevos', property: 'nuevos', width: 65, align: 'right' },
      { label: 'Recur.', property: 'recurrentes', width: 65, align: 'right' },
      { label: 'Recup.', property: 'recuperaciones', width: 65, align: 'right' },
      { label: 'Total', property: 'total', width: 65, align: 'right' },
      { label: 'Total Bruto', property: 'totalBruto', width: 65, align: 'right' },
      { label: '% del Total', property: 'pct', width: 67, align: 'right' },
    ],
    filasRetencionCanal.map((c) => ({
      canal: siNombreFilaCanal(c),
      nuevos: formatNumPdf(c.nuevos),
      recurrentes: formatNumPdf(c.recurrentes),
      recuperaciones: formatNumPdf(c.recuperaciones),
      total: formatNumPdf(c.total),
      totalBruto: formatPesoPdf(c.total_bruto),
      pct: c.es_informativa ? '—' : formatPctPdf(c.porcentaje),
    })),
    null,
    siIndicesInformativos(filasRetencionCanal)
  )
  doc.moveDown(0.8)
  siDibujarSubtitulo(doc, 'Por Mes')
  await siDibujarTabla(
    doc,
    [
      { label: 'Mes', property: 'mes', width: 120 },
      { label: 'Nuevos', property: 'nuevos', width: 95, align: 'right' },
      { label: 'Recurrentes', property: 'recurrentes', width: 95, align: 'right' },
      { label: 'Recuperaciones', property: 'recuperaciones', width: 100, align: 'right' },
      { label: 'Total', property: 'total', width: 102, align: 'right' },
    ],
    datos.retencion.por_mes.map((m) => ({
      mes: m.mes,
      nuevos: formatNumPdf(m.nuevos),
      recurrentes: formatNumPdf(m.recurrentes),
      recuperaciones: formatNumPdf(m.recuperaciones),
      total: formatNumPdf(m.total),
    }))
  )

  // ===== 6. Descuentos =====
  doc.addPage()
  siDibujarTituloSeccion(
    doc,
    6,
    'Descuentos',
    'Descuentos aplicados a facturación RTM confirmada, agrupados por tipo, canal y quién autorizó. Fuente: facturacion_tickets + descuentos + usuarios.'
  )
  siDibujarSubtitulo(doc, 'Por Tipo')
  await siDibujarTabla(
    doc,
    [
      { label: 'Código', property: 'codigo', width: 60 },
      { label: 'Tipo de descuento', property: 'tipo', width: 150 },
      { label: 'Cantidad', property: 'cantidad', width: 80, align: 'right' },
      { label: 'Total descuento', property: 'total', width: 120, align: 'right' },
      { label: 'Promedio', property: 'promedio', width: 102, align: 'right' },
    ],
    datos.descuentosTipo.por_tipo.map((t) => ({
      codigo: t.codigo,
      tipo: t.nombre,
      cantidad: formatNumPdf(t.cantidad),
      total: formatPesoPdf(t.total_descuentos),
      promedio: formatPesoPdf(t.promedio),
    }))
  )
  const descripcionesTipo = datos.descuentosTipo.por_tipo.filter((t) => t.descripcion)
  if (descripcionesTipo.length > 0) {
    doc.moveDown(0.3)
    doc.font('Helvetica-Oblique').fontSize(7).fillColor(SI_COLOR_GRIS)
    for (const t of descripcionesTipo) {
      doc.text(`${t.nombre}: ${t.descripcion}`, SI_MARGEN_X, doc.y, { width: SI_ANCHO_UTIL })
    }
    doc.fillColor('#000000')
  }
  doc.moveDown(0.8)
  siDibujarSubtitulo(doc, 'Por Canal')
  siDibujarAvisoCanal(doc, datos.descuentosCanal.aviso_canal)
  const filasDescuentosCanal = datos.descuentosCanal.por_canal
  await siDibujarTabla(
    doc,
    [
      { label: 'Canal', property: 'canal', width: 120 },
      { label: 'Cantidad', property: 'cantidad', width: 75, align: 'right' },
      { label: 'Total descuento', property: 'total', width: 110, align: 'right' },
      { label: 'Tipos usados', property: 'tiposUsados', width: 75, align: 'right' },
      { label: '% del Total', property: 'pct', width: 132, align: 'right' },
    ],
    filasDescuentosCanal.map((c) => ({
      canal: siNombreFilaCanal(c),
      cantidad: formatNumPdf(c.cantidad),
      total: formatPesoPdf(c.total_descuentos),
      tiposUsados: formatNumPdf(c.tipos_usados),
      pct: c.es_informativa ? '—' : formatPctPdf(c.porcentaje),
    })),
    null,
    siIndicesInformativos(filasDescuentosCanal)
  )
  doc.moveDown(0.8)
  siDibujarSubtitulo(doc, 'Por Autorizador (Top 15 por monto)')
  const SI_TOP_N_AUTORIZADORES = 15
  const autorizadoresOrdenados = [...datos.descuentosAutorizador.por_autorizador].sort(
    (a, b) => b.total_descuentos - a.total_descuentos
  )
  const topAutorizadores = autorizadoresOrdenados.slice(0, SI_TOP_N_AUTORIZADORES)
  const restoAutorizadores = autorizadoresOrdenados.slice(SI_TOP_N_AUTORIZADORES)

  const filasAutorizador = topAutorizadores.map((a) => ({
    nombre: a.nombre,
    cantidad: formatNumPdf(a.cantidad),
    total: formatPesoPdf(a.total_descuentos),
  }))
  if (restoAutorizadores.length > 0) {
    const sumaResto = restoAutorizadores.reduce((acc, a) => acc + a.total_descuentos, 0)
    const cantidadResto = restoAutorizadores.reduce((acc, a) => acc + a.cantidad, 0)
    filasAutorizador.push({
      nombre: `Otros (${restoAutorizadores.length} autorizadores)`,
      cantidad: formatNumPdf(cantidadResto),
      total: formatPesoPdf(sumaResto),
    })
  }

  await siDibujarTabla(
    doc,
    [
      { label: 'Autorizador', property: 'nombre', width: 240 },
      { label: 'Cantidad', property: 'cantidad', width: 130, align: 'right' },
      { label: 'Total Descuento', property: 'total', width: 142, align: 'right' },
    ],
    filasAutorizador,
    restoAutorizadores.length > 0 ? filasAutorizador.length - 1 : null
  )
  if (restoAutorizadores.length > 0) {
    doc
      .font('Helvetica-Oblique')
      .fontSize(7)
      .fillColor(SI_COLOR_GRIS)
      .text('Detalle completo disponible en el reporte de Descuentos (pestaña Por Autorizador).', SI_MARGEN_X, doc.y, {
        width: SI_ANCHO_UTIL,
      })
    doc.fillColor('#000000')
    doc.moveDown(0.3)
  }

  // ===== 7. Producción por Líder =====
  doc.addPage()
  siDibujarTituloSeccion(
    doc,
    7,
    'Producción por Líder',
    'Producción agregada por sede y líder comercial. Fuente: turnos_rtms + facturacion_tickets + usuarios.'
  )
  await siDibujarTabla(
    doc,
    [
      { label: 'Sede', property: 'sede', width: 60 },
      { label: 'Líder', property: 'lider', width: 95 },
      { label: 'RTM', property: 'rtm', width: 40, align: 'right' },
      { label: 'SOAT', property: 'soat', width: 40, align: 'right' },
      { label: 'PREV', property: 'prev', width: 40, align: 'right' },
      { label: 'PERI', property: 'peri', width: 40, align: 'right' },
      { label: 'Vehículos', property: 'vehiculos', width: 55, align: 'right' },
      { label: 'Total Bruto', property: 'totalBruto', width: 71, align: 'right' },
      { label: 'Total Neto', property: 'totalNeto', width: 71, align: 'right' },
    ],
    datos.produccionLider.por_sede.map((s) => ({
      sede: s.sede_nombre ?? '—',
      lider: s.lider_nombre,
      rtm: formatNumPdf(s.turnos_rtm),
      soat: formatNumPdf(s.turnos_soat),
      prev: formatNumPdf(s.turnos_prev),
      peri: formatNumPdf(s.turnos_peri),
      vehiculos: formatNumPdf(s.vehiculos),
      totalBruto: formatPesoPdf(s.total_bruto),
      totalNeto: formatPesoPdf(s.total_neto),
    }))
  )
  doc
    .font('Helvetica-Oblique')
    .fontSize(7)
    .fillColor(SI_COLOR_GRIS)
    .text(
      'RTM/SOAT/PREV/PERI = turnos atendidos (turnos_rtms). Vehículos/Total Bruto/Total Neto = facturación confirmada. Pueden no coincidir.',
      SI_MARGEN_X,
      doc.y,
      { width: SI_ANCHO_UTIL }
    )
  doc.fillColor('#000000')

  // ===== 8. Resumen contable RTM y servicios =====
  doc.addPage()
  const rc = datos.resumenContable
  siDibujarTituloSeccion(
    doc,
    8,
    'Resumen contable RTM y servicios',
    'Turnos del rango por servicio y tipo de vehículo (mismo criterio que Estadísticas de Turnos del Día): sin cancelados, inactivos ni placas TST; RTM separado en primera y segunda vez. Fuente: turnos_rtms.'
  )
  const filasRc = rc.filas.map((f) => ({
    servicio: f.etiqueta,
    motos: formatNumPdf(f.motos),
    livianos: formatNumPdf(f.livianos),
    otros: formatNumPdf(f.otros),
    total: formatNumPdf(f.total),
  }))
  await siDibujarTabla(
    doc,
    [
      { label: 'Servicio', property: 'servicio', width: 192 },
      { label: 'Motos', property: 'motos', width: 80, align: 'right' },
      { label: 'Livianos', property: 'livianos', width: 80, align: 'right' },
      { label: 'Otros', property: 'otros', width: 80, align: 'right' },
      { label: 'Total', property: 'total', width: 80, align: 'right' },
    ],
    filasRc,
    // Subtotal RTM y TOTAL GENERAL en negrita.
    rc.filas.flatMap((f, i) => (f.tipo === 'detalle' ? [] : [i]))
  )
  doc.moveDown(0.6)
  siDibujarSubtitulo(doc, '% rechazo RTM')
  siDibujarKpis(doc, [
    { label: 'Primera vez', value: textoRechazo(rc.rechazo.primera_vez) },
    { label: 'Segunda vez', value: textoRechazo(rc.rechazo.segunda_vez) },
  ])
  doc
    .font('Helvetica')
    .fontSize(8)
    .fillColor(SI_COLOR_GRIS)
    .text(
      `Sin resultado: ${formatNumPdf(rc.rechazo.primera_vez.sin_resultado)} (primera vez) · ${formatNumPdf(rc.rechazo.segunda_vez.sin_resultado)} (segunda vez). No entran al %.`,
      SI_MARGEN_X,
      doc.y,
      { width: SI_ANCHO_UTIL }
    )
  doc.moveDown(0.6)
  doc
    .font('Helvetica-Oblique')
    .fontSize(7)
    .fillColor(SI_COLOR_GRIS)
    .text(
      `${formatNumPdf(rc.sin_finalizar)} turnos aún sin finalizar (estado activo) están incluidos en esta tabla.`,
      SI_MARGEN_X,
      doc.y,
      { width: SI_ANCHO_UTIL }
    )
    .text(
      'Esta sección incluye las segundas veces; por eso puede diferir de otras secciones, que las excluyen.',
      SI_MARGEN_X,
      doc.y,
      { width: SI_ANCHO_UTIL }
    )
  doc.fillColor('#000000')

  // ===== 9. Telemercadeo =====
  doc.addPage()
  await siDibujarSeccionTelemercadeo(doc, datos.telemercadeo)
}

/** "12,5%" o "—" (tasa null: denominador 0). Misma tasa que Control de Telemercadeo. */
function siTextoTasa(v: number | null): string {
  return v === null
    ? '—'
    : `${v.toLocaleString('es-CO', { minimumFractionDigits: 1, maximumFractionDigits: 1 })}%`
}

/** Fila de tabla con los 4 conteos de Telemercadeo. */
function siFilaConteosTele(c: ConteosTele) {
  return {
    gestiones: formatNumPdf(c.gestiones),
    dateos: formatNumPdf(c.dateos),
    exitosos: formatNumPdf(c.exitosos),
    turnos: formatNumPdf(c.turnos),
  }
}

const SI_COLUMNAS_CONTEOS_TELE = [
  { label: 'Gestiones', property: 'gestiones', width: 78, align: 'right' as const },
  { label: 'Dateos', property: 'dateos', width: 78, align: 'right' as const },
  { label: 'Exitosos', property: 'exitosos', width: 78, align: 'right' as const },
  { label: 'Turnos', property: 'turnos', width: 78, align: 'right' as const },
]

/**
 * Sección 9 "Telemercadeo": embudo, por asesor, por origen y por medio. Los
 * números salen de super_informe_telemercadeo_service (resumenTelemercadeo,
 * el mismo de Control). Sin metas, comisiones ni dinero.
 */
async function siDibujarSeccionTelemercadeo(doc: any, t: SeccionTelemercadeo) {
  siDibujarTituloSeccion(
    doc,
    9,
    'Telemercadeo',
    'Mismo cálculo que Control de Telemercadeo → Resumen, para el rango y la sede del informe. Gestiones por su fecha; dateos, exitosos y turnos de esas gestiones (más los dateos de Telemercadeo con origen y sin gestión, por la fecha del dateo). Sin comisiones: los dateos de Telemercadeo no generan comisión.'
  )
  const nota = () => {
    doc.moveDown(0.6)
    doc
      .font('Helvetica-Oblique')
      .fontSize(7)
      .fillColor(SI_COLOR_GRIS)
      .text(
        'Con dateo, el turno cuenta por el dateo (su asesor y su origen). Sin dateo, los turnos directos de Telemercadeo cuentan por el asesor y el origen del turno; los turnos viejos sin asesor ni origen no entran.',
        SI_MARGEN_X,
        doc.y,
        { width: SI_ANCHO_UTIL }
      )
    doc.fillColor('#000000')
  }
  const aviso = (texto: string) => {
    doc
      .font('Helvetica')
      .fontSize(10)
      .fillColor(SI_COLOR_GRIS)
      .text(texto, SI_MARGEN_X, doc.y, { width: SI_ANCHO_UTIL })
    doc.fillColor('#000000')
  }

  if (!t.disponible || !t.totales) {
    aviso(t.motivo ?? 'No disponible para este rango.')
    return
  }
  if (t.sin_datos) {
    aviso('Sin gestiones en el período.')
    nota()
    return
  }

  const tot = t.totales
  siDibujarSubtitulo(doc, 'Embudo')
  siDibujarKpis(doc, [
    { label: 'Gestiones', value: formatNumPdf(tot.gestiones) },
    { label: 'Dateos', value: formatNumPdf(tot.dateos) },
    { label: 'Dateos exitosos', value: formatNumPdf(tot.exitosos) },
    { label: 'Turnos (vinieron)', value: formatNumPdf(tot.turnos) },
    { label: 'De ellos, turnos directos (sin dateo)', value: formatNumPdf(tot.turnos_directos) },
    { label: 'Dateos / gestiones', value: siTextoTasa(tot.tasa_dateo) },
    { label: 'Exitosos / dateos', value: siTextoTasa(tot.tasa_exito_sobre_dateos) },
    { label: 'Exitosos / gestiones', value: siTextoTasa(tot.tasa_exito_sobre_gestiones) },
    { label: 'Turnos / gestiones', value: siTextoTasa(tot.tasa_turno_sobre_gestiones) },
  ])

  doc.moveDown(0.4)
  siDibujarSubtitulo(doc, 'Por asesor de Telemercadeo')
  await siDibujarTabla(
    doc,
    [{ label: 'Asesor', property: 'asesor', width: 200 }, ...SI_COLUMNAS_CONTEOS_TELE],
    t.por_asesor.map((a) => ({
      asesor: a.activo ? a.nombre : `${a.nombre} (inactivo)`,
      ...siFilaConteosTele(a),
    }))
  )

  doc.moveDown(0.6)
  siDibujarSubtitulo(doc, 'Por origen')
  await siDibujarTabla(
    doc,
    [{ label: 'Origen', property: 'origen', width: 200 }, ...SI_COLUMNAS_CONTEOS_TELE],
    t.por_origen.map((o) => ({ origen: o.nombre, ...siFilaConteosTele(o) }))
  )

  doc.moveDown(0.6)
  siDibujarSubtitulo(doc, 'Por medio')
  await siDibujarTabla(
    doc,
    [{ label: 'Medio', property: 'medio', width: 200 }, ...SI_COLUMNAS_CONTEOS_TELE],
    t.por_medio.map((m) => ({ medio: MEDIO_LABEL[m.medio] ?? m.medio, ...siFilaConteosTele(m) }))
  )
  nota()
}

/**
 * Construye el PDF completo en 2 pasadas:
 *  1. Pasada sonda (nunca se serializa) — solo para saber cuántas páginas
 *     físicas ocupa el contenido, incluyendo el desborde automático de
 *     tablas largas (ej. "Por Autorizador" en Descuentos).
 *  2. Pasada real — agrega el pie de página EN EL MOMENTO en que cada
 *     página se crea (evento 'pageAdded'), ya con el total de páginas
 *     conocido de la pasada 1. Evita switchToPage()/bufferedPageRange()
 *     después del hecho, que con pdfkit-table termina creando una página en
 *     blanco extra por cada pie de página añadido.
 */
async function construirSuperInformePdf(datos: SuperInformeDatos): Promise<Buffer> {
  const fechaGeneracion = DateTime.now().setLocale('es').toFormat("d 'de' MMMM 'de' yyyy, h:mm a")

  const docSonda = new PDFDocument({ margin: 50, size: 'LETTER', bufferPages: true })
  await dibujarContenidoSuperInforme(docSonda, datos, fechaGeneracion)
  const totalPaginas = docSonda.bufferedPageRange().count

  const doc = new PDFDocument({ margin: 50, size: 'LETTER', bufferPages: true })
  // OJO: la página 1 (portada), creada por el constructor con
  // autoFirstPage:true, NO dispara 'pageAdded' (el listener se registra
  // después de crear el doc) — por eso nunca lleva pie de página sin
  // necesidad de un skip explícito, y el número mostrado es
  // paginaActual+1 (paginaActual cuenta páginas AÑADIDAS después de la 1ª).
  let paginaActual = 0
  doc.on('pageAdded', () => {
    paginaActual++
    const numeroPagina = paginaActual + 1
    const { x: savedX, y: savedY } = doc
    const savedBottomMargin = doc.page.margins.bottom
    doc.page.margins.bottom = 0 // evita que pdfkit dispare continueOnNewPage() al escribir en el margen inferior
    doc
      .font('Helvetica')
      .fontSize(8)
      .fillColor('#999999')
      .text(
        `Página ${numeroPagina} de ${totalPaginas}   —   Generado el ${fechaGeneracion}`,
        SI_MARGEN_X,
        doc.page.height - 40,
        { align: 'center', width: doc.page.width - 100, lineBreak: false }
      )
    doc.fillColor('#000000')
    doc.page.margins.bottom = savedBottomMargin
    doc.x = savedX
    doc.y = savedY
  })
  await dibujarContenidoSuperInforme(doc, datos, fechaGeneracion)

  return await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = []
    doc.on('data', (chunk: Buffer) => chunks.push(chunk))
    doc.on('end', () => resolve(Buffer.concat(chunks)))
    doc.on('error', reject)
    doc.end()
  })
}

export default class ReportesAdministrativosController {
  /**
   * GET /reportes-admin/ingresos-canal?fecha_inicio=&fecha_fin=
   * Ingresos por canal de captación (facturacion_tickets, estado CONFIRMADA).
   */
  public async ingresosPorCanal({ request, response }: HttpContext) {
    const { fechaInicio, fechaFin, error } = parseRangoFechas(request)
    if (error) return response.badRequest({ message: error })
    return await this.computeIngresosPorCanal(fechaInicio, fechaFin)
  }

  /**
   * Tickets de Ingresos por canal: lo comparten el resumen y su detalle
   * (detallePorCanal) para que el detalle sume lo mismo que su fila.
   */
  private baseIngresosPorCanal(fechaInicio: string, fechaFin: string) {
    return Database.from('facturacion_tickets as ft')
      .where((q) => aplicarSede(q, 'ft.sede_id'))
      .join('turnos_rtms as t', 't.id', 'ft.turno_id')
      .where('ft.estado', 'CONFIRMADA')
      .where('ft.servicio_codigo', 'RTM')
      .where('t.estado', 'finalizado')
      .whereRaw("t.placa NOT LIKE 'TST%'")
      .whereRaw('DATE(ft.created_at) BETWEEN ? AND ?', [fechaInicio, fechaFin])
  }

  /** Cálculo compartido por ingresosPorCanal() y el Súper Informe. */
  private async computeIngresosPorCanal(fechaInicio: string, fechaFin: string) {
    // JOIN a turnos_rtms + estado='finalizado' + placa NOT LIKE 'TST%':
    // mismo estándar que computeProduccionPorLider()/
    // computeReconciliacionFacturacionRtm() — sin esto se contaban
    // tickets CONFIRMADA de turnos cancelados/activos (ver diagnóstico
    // de reconciliación RTM, julio 2026: turnos 57168/57349/57618).
    // Canal = "¿Cómo se enteró de nosotros?" del turno (canal_reporte_service).
    const rows = (await joinCanalReporte(this.baseIngresosPorCanal(fechaInicio, fechaFin), {
      unirTurno: false,
    })
      .select(Database.raw(`${subgrupoCanalSql()} as grupo`))
      .count('* as cantidad')
      .sum('ft.total as total_bruto')
      .sum('ft.subtotal as total_neto')
      .groupByRaw(subgrupoCanalSql())) as any[]

    type M = { cantidad: number; total_bruto: number; total_neto: number; promedio_ticket: number }
    const porGrupo = new Map<string, M>(
      rows.map((r) => [
        r.grupo,
        {
          cantidad: Number(r.cantidad),
          total_bruto: Number(r.total_bruto) || 0,
          total_neto: Number(r.total_neto) || 0,
          promedio_ticket: 0,
        },
      ])
    )
    const porCanal = armarFilasCanal<M>(
      porGrupo,
      () => ({ cantidad: 0, total_bruto: 0, total_neto: 0, promedio_ticket: 0 }),
      sumarMetricas,
      (m) => ({
        ...m,
        promedio_ticket: m.cantidad ? Math.round((m.total_bruto / m.cantidad) * 100) / 100 : 0,
      }),
      'total_bruto'
    )

    const totales = porCanal
      .filter((r) => !r.es_subcanal)
      .reduce(
        (acc, r) => ({
          cantidad: acc.cantidad + r.cantidad,
          total_bruto: acc.total_bruto + r.total_bruto,
          total_neto: acc.total_neto + r.total_neto,
        }),
        { cantidad: 0, total_bruto: 0, total_neto: 0 }
      )

    return {
      fecha_inicio: fechaInicio,
      fecha_fin: fechaFin,
      aviso_canal: avisoCanal(fechaInicio),
      por_canal: porCanal,
      totales: {
        canal: 'TOTAL',
        cantidad: totales.cantidad,
        total_bruto: totales.total_bruto,
        total_neto: totales.total_neto,
        promedio_ticket: totales.cantidad
          ? Math.round((totales.total_bruto / totales.cantidad) * 100) / 100
          : 0,
      },
    }
  }

  /**
   * GET /reportes-admin/produccion-lider?fecha_inicio=&fecha_fin=
   * Producción por sede + líder de sede (usuarios.cargo.nombre = 'LIDER DE SEDE').
   */
  public async produccionPorLider({ request, response }: HttpContext) {
    const { fechaInicio, fechaFin, error } = parseRangoFechas(request)
    if (error) return response.badRequest({ message: error })
    return await this.computeProduccionPorLider(fechaInicio, fechaFin)
  }

  /** Cálculo compartido por produccionPorLider() y el Súper Informe. */
  private async computeProduccionPorLider(fechaInicio: string, fechaFin: string) {
    // JOIN a turnos_rtms + estado='finalizado' + placa NOT LIKE 'TST%':
    // mismo estándar ya aplicado en computeIngresosPorCanal()/
    // computeRetencionClientes() — sin esto se contaban tickets CONFIRMADA
    // de turnos cancelados/activos (ver diagnóstico de reconciliación RTM,
    // julio 2026: turnos 57168/57349/57618). Columnas calificadas con
    // ft./t. porque ambas tablas tienen sede_id — sin calificar, MySQL
    // tira columna ambigua tras el JOIN.
    const rows = (await Database.from('facturacion_tickets as ft')
      .where((q) => aplicarSede(q, 'ft.sede_id'))
      .join('turnos_rtms as t', 't.id', 'ft.turno_id')
      .where('ft.estado', 'CONFIRMADA')
      .where('ft.servicio_codigo', 'RTM')
      .where('t.estado', 'finalizado')
      .whereRaw("t.placa NOT LIKE 'TST%'")
      .whereRaw('DATE(ft.created_at) BETWEEN ? AND ?', [fechaInicio, fechaFin])
      .select('ft.sede_id', 'ft.sede_nombre')
      .count('* as vehiculos')
      .sum('ft.total as total_bruto')
      .sum('ft.subtotal as total_neto')
      .groupBy('ft.sede_id', 'ft.sede_nombre')
      .orderBy('total_bruto', 'desc')) as any[]

    const sedeIds = [...new Set(rows.map((r) => r.sede_id).filter((v) => v !== null))] as number[]

    const lideres = sedeIds.length
      ? await Usuario.query()
          .whereHas('cargo', (q) => q.where('nombre', 'LIDER DE SEDE'))
          .whereIn('sede_id', sedeIds)
          .where('estado', 'activo')
      : []

    const liderPorSede = new Map<number, string>()
    for (const u of lideres) {
      if (u.sedeId && !liderPorSede.has(u.sedeId)) {
        liderPorSede.set(u.sedeId, `${u.nombres} ${u.apellidos}`)
      }
    }

    // ===== Desglose por servicio (RTM/SOAT/PREV/PERI) =====
    // Turnos ATENDIDOS (turnos_rtms), no facturación: SOAT/PREV/PERI no generan
    // ticket en este entorno (ver reporteServicios), así que facturacion_tickets
    // no sirve para este conteo. Vehículos/Total Bruto/Total Neto de arriba
    // siguen siendo de facturacion_tickets — por eso pueden no coincidir.
    // estado='finalizado': mismo filtro que obtenerConteoDiarioConFallback()
    // (Meta Mensual) — sin esto se contaban también turnos cancelados/activos.
    // Una segunda vez no es unidad de producción (excluirSegundaVez).
    const turnosPorServicio = (await excluirSegundaVez(
      Database.from('turnos_rtms as t')
        .where((q) => aplicarSede(q, 't.sede_id'))
        .join('servicios as s', 's.id', 't.servicio_id')
        .where('t.estado', 'finalizado')
        .whereRaw('DATE(t.fecha) BETWEEN ? AND ?', [fechaInicio, fechaFin])
        .whereRaw("t.placa NOT LIKE 'TST%'"),
      't'
    )
      .select('t.sede_id', 's.codigo_servicio')
      .count('* as turnos')
      .groupBy('t.sede_id', 's.codigo_servicio')) as any[]

    const SERVICIOS_DESGLOSE = ['RTM', 'SOAT', 'PREV', 'PERI'] as const
    const serviciosPorSede = new Map<number, Record<(typeof SERVICIOS_DESGLOSE)[number], number>>()
    for (const r of turnosPorServicio) {
      const sedeId = r.sede_id === null ? null : Number(r.sede_id)
      if (sedeId === null) continue
      if (!serviciosPorSede.has(sedeId)) {
        serviciosPorSede.set(sedeId, { RTM: 0, SOAT: 0, PREV: 0, PERI: 0 })
      }
      const codigo = String(r.codigo_servicio).toUpperCase() as (typeof SERVICIOS_DESGLOSE)[number]
      if (SERVICIOS_DESGLOSE.includes(codigo)) {
        serviciosPorSede.get(sedeId)![codigo] = Number(r.turnos)
      }
    }

    const porSede = rows.map((r) => {
      const sedeId = r.sede_id === null ? null : Number(r.sede_id)
      const servicios = (sedeId !== null && serviciosPorSede.get(sedeId)) || {
        RTM: 0,
        SOAT: 0,
        PREV: 0,
        PERI: 0,
      }
      return {
        sede_nombre: r.sede_nombre,
        lider_nombre: sedeId !== null
          ? (liderPorSede.get(sedeId) ?? 'Sin líder asignado')
          : 'Sin líder asignado',
        vehiculos: Number(r.vehiculos),
        total_bruto: Number(r.total_bruto) || 0,
        total_neto: Number(r.total_neto) || 0,
        turnos_rtm: servicios.RTM,
        turnos_soat: servicios.SOAT,
        turnos_prev: servicios.PREV,
        turnos_peri: servicios.PERI,
      }
    })

    return {
      fecha_inicio: fechaInicio,
      fecha_fin: fechaFin,
      por_sede: porSede,
    }
  }

  /**
   * GET /reportes-admin/super-informe/resumen-contable?fecha_inicio=&fecha_fin=
   * Sección 8 del Súper Informe (vista previa). Cálculo en
   * resumen_contable_service.ts; incluye segundas veces y turnos activos.
   */
  public async superInformeResumenContable({ request, response }: HttpContext) {
    const { fechaInicio, fechaFin, error } = parseRangoFechas(request)
    if (error) return response.badRequest({ message: error })
    return await obtenerResumenContable(fechaInicio, fechaFin)
  }

  /**
   * GET /reportes-admin/super-informe/telemercadeo?fecha_inicio=&fecha_fin=
   * Sección 9 del Súper Informe (vista previa). Mismo cálculo que
   * GET /api/telemercadeo/resumen (super_informe_telemercadeo_service.ts).
   */
  public async superInformeTelemercadeo({ request, response }: HttpContext) {
    const { fechaInicio, fechaFin, error } = parseRangoFechas(request)
    if (error) return response.badRequest({ message: error })
    return await obtenerTelemercadeoSuperInforme(fechaInicio, fechaFin)
  }

  /**
   * GET /reportes-admin/super-informe/reconciliacion-rtm?fecha_inicio=&fecha_fin=
   * Explica la diferencia entre "turnos RTM reales" (Meta Mensual /
   * Producción por Líder) y "turnos con factura RTM confirmada" (Ingresos
   * por Canal / Retención de Clientes) — para que ese desfase nunca quede
   * sin explicación en el Súper Informe.
   */
  public async superInformeReconciliacionRtm({ request, response }: HttpContext) {
    const { fechaInicio, fechaFin, error } = parseRangoFechas(request)
    if (error) return response.badRequest({ message: error })
    return await this.computeReconciliacionFacturacionRtm(fechaInicio, fechaFin)
  }

  /**
   * Cálculo compartido por superInformeReconciliacionRtm() y el Súper
   * Informe (secciones 3/4/5). NO modifica computeIngresosPorCanal(),
   * computeReporteServicios() ni computeRetencionClientes() — es un
   * cálculo independiente que se agrega como bloque de contexto.
   *
   * Partición jerárquica MUTUAMENTE EXCLUYENTE de cada turno RTM real
   * (mismos filtros que Meta Mensual/Producción por Líder: estado
   * finalizado, codigo_servicio RTM, sin placas TST, dentro del rango):
   *   1. Tiene ticket CONFIRMADA con servicio_codigo='RTM'   → CON_FACTURA_RTM
   *   2. Si no, tiene ticket CONFIRMADA de otro servicio      → TICKET_OTRO_SERVICIO
   *   3. Si no, tiene algún ticket (no confirmado)            → su estado (BORRADOR/OCR_LISTO/LISTA_CONFIRMAR/REVERTIDA)
   *   4. Si no, no tiene ningún ticket                        → SIN_TICKET
   * Cada turno cae en EXACTAMENTE una categoría (el CASE es exhaustivo),
   * así que `pendientes_total + con_factura_confirmada_rtm ===
   * turnos_reales_total` es una garantía matemática, no una suma que haya
   * que confiar a mano.
   */
  private async computeReconciliacionFacturacionRtm(fechaInicio: string, fechaFin: string) {
    // sede: turnos de la sede activa; las subconsultas de tickets van por t.id
    const sql = `
      SELECT categoria, COUNT(*) AS cantidad
      FROM (
        SELECT
          CASE
            WHEN EXISTS (
              SELECT 1 FROM facturacion_tickets ft
              WHERE ft.turno_id = t.id AND ft.estado = 'CONFIRMADA' AND ft.servicio_codigo = 'RTM'
            ) THEN 'CON_FACTURA_RTM'
            WHEN EXISTS (
              SELECT 1 FROM facturacion_tickets ft
              WHERE ft.turno_id = t.id AND ft.estado = 'CONFIRMADA'
            ) THEN 'TICKET_OTRO_SERVICIO'
            WHEN EXISTS (
              SELECT 1 FROM facturacion_tickets ft WHERE ft.turno_id = t.id
            ) THEN (
              SELECT ft2.estado FROM facturacion_tickets ft2
              WHERE ft2.turno_id = t.id
              ORDER BY ft2.id DESC
              LIMIT 1
            )
            ELSE 'SIN_TICKET'
          END AS categoria
        FROM turnos_rtms t
        JOIN servicios s ON s.id = t.servicio_id
        WHERE t.estado = 'finalizado'
          AND s.codigo_servicio = 'RTM'
          AND t.placa NOT LIKE 'TST%'
          AND ${excluirSegundaVezSql('t')}
          AND ${sedeSql('t')}
          AND DATE(t.fecha) BETWEEN ? AND ?
      ) x
      GROUP BY categoria
    `
    const result = (await Database.rawQuery(sql, [fechaInicio, fechaFin])) as unknown as [
      { categoria: string; cantidad: number | string }[],
    ]
    const rows = result[0]

    const CATEGORIA_LABELS: Record<string, string> = {
      SIN_TICKET: 'Sin ticket (pendiente de facturar)',
      BORRADOR: 'Ticket en borrador (incompleto)',
      OCR_LISTO: 'Ticket con OCR pendiente de revisión',
      LISTA_CONFIRMAR: 'Ticket listo, pendiente de confirmar',
      REVERTIDA: 'Ticket revertido',
      TICKET_OTRO_SERVICIO: 'Ticket confirmado de otro servicio (sin valor RTM)',
    }
    // Orden fijo de presentación — independiente del orden que devuelva el GROUP BY.
    const ORDEN_CATEGORIAS = [
      'SIN_TICKET',
      'BORRADOR',
      'OCR_LISTO',
      'LISTA_CONFIRMAR',
      'REVERTIDA',
      'TICKET_OTRO_SERVICIO',
    ]

    const cantidadPorCategoria = new Map<string, number>()
    for (const r of rows) {
      cantidadPorCategoria.set(r.categoria, Number(r.cantidad))
    }

    const turnosRealesTotal = Array.from(cantidadPorCategoria.values()).reduce((a, b) => a + b, 0)
    const conFacturaConfirmadaRtm = cantidadPorCategoria.get('CON_FACTURA_RTM') ?? 0

    const categorias = ORDEN_CATEGORIAS.map((categoria) => ({
      categoria,
      label: CATEGORIA_LABELS[categoria],
      cantidad: cantidadPorCategoria.get(categoria) ?? 0,
    })).filter((c) => c.cantidad > 0)

    const pendientesTotal = categorias.reduce((acc, c) => acc + c.cantidad, 0)

    return {
      fecha_inicio: fechaInicio,
      fecha_fin: fechaFin,
      turnos_reales_total: turnosRealesTotal,
      con_factura_confirmada_rtm: conFacturaConfirmadaRtm,
      pendientes_total: pendientesTotal,
      categorias,
    }
  }

  /**
   * GET /reportes-admin/asesores?fecha_inicio=&fecha_fin=
   * Producción por asesor (comercial o convenio).
   * nombre = COALESCE(agente_comercial_nombre, asesor_convenio_nombre):
   * en facturacion_tickets, agente_comercial_nombre solo se llena para
   * canal ASESOR_COMERCIAL; para ASESOR_CONVENIO el nombre vive en
   * asesor_convenio_nombre.
   *
   * 🆕 2026-09-04: vehiculos_directos/vehiculos_convenio/total_vehiculos
   * (tabla `asesores`) y total_vehiculos (tabla `convenios`, más abajo)
   * salen de `comisiones` (ver comentarios dentro de la función) — SOLO
   * cuentan ventas con comisión RTM real generada, ya no cualquier ticket
   * CONFIRMADA. total_bruto/total_neto siguen siendo dinero real facturado
   * (facturacion_tickets), sin cambios en ninguna de las dos tablas — ver
   * `nota_metodologia` en la respuesta.
   */
  public async reporteAsesores({ request, response }: HttpContext) {
    const { fechaInicio, fechaFin, error } = parseRangoFechas(request)
    if (error) return response.badRequest({ message: error })

    const rows = (await Database.from('facturacion_tickets')
      .where((q) => aplicarSede(q, 'facturacion_tickets.sede_id'))
      .whereIn('captacion_canal', ['ASESOR_COMERCIAL', 'ASESOR_CONVENIO'])
      .where('estado', 'CONFIRMADA')
      .where('servicio_codigo', 'RTM')
      .whereRaw('DATE(created_at) BETWEEN ? AND ?', [fechaInicio, fechaFin])
      .whereNotNull('agente_id')
      .select('agente_id', 'captacion_canal')
      .select(
        Database.raw(
          'COALESCE(MAX(agente_comercial_nombre), MAX(asesor_convenio_nombre)) as nombre'
        )
      )
      .sum('total as total_bruto')
      .sum('subtotal as total_neto')
      .groupBy('agente_id', 'captacion_canal')) as any[]

    // 🆕 Corrección 2026-09-04: vehiculos_directos/vehiculos_convenio/
    // total_vehiculos ya NO cuentan filas de facturacion_tickets — mismo bug
    // de sobreconteo ya corregido en Meta Comercial (facturacion_tickets
    // cuenta cualquier ticket CONFIRMADA de RTM exista o no una comisión
    // real asociada; verificado con datos reales de junio 2026: asesor 735
    // → 19 comisiones reales vs 104 tickets, asesor 734 → 19 vs 114 — ver
    // MAPA_DEL_SISTEMA_BACKEND.md). Ahora salen de `comisiones`
    // (contarUnidadesRtmPorAsesor/ConDesgloseConvenio), la misma fuente que
    // Ficha Comercial y el Súper Informe.
    //
    // total_bruto/total_neto SÍ siguen siendo de facturacion_tickets a
    // propósito — es dinero real cobrado en caja, un concepto distinto de
    // "venta con comisión RTM generada" que no debe filtrarse para forzar
    // que cuadre con el conteo de unidades (ver `nota_metodologia` abajo:
    // el drill-down de detallePorAsesor() tampoco se tocó, sigue listando
    // placas de facturacion_tickets).
    const asesorIds = Array.from(new Set(rows.map((r) => Number(r.agente_id))))
    const [conteoTotal, conteoConvenio] = await Promise.all([
      contarUnidadesRtmPorAsesor({ fechaInicio, fechaFin, asesorIds }),
      contarUnidadesRtmPorAsesorConDesgloseConvenio({ fechaInicio, fechaFin, asesorIds }),
    ])

    const asesores = rows
      .map((r) => {
        const agenteId = Number(r.agente_id)
        const conteo = conteoTotal.get(agenteId)
        const desglose = conteoConvenio.get(agenteId)
        return {
          agente_id: agenteId,
          nombre: r.nombre,
          canal: r.captacion_canal,
          vehiculos_directos: desglose?.directos ?? 0,
          vehiculos_convenio: desglose?.convenio ?? 0,
          total_vehiculos: conteo ? conteo.rtmMotos + conteo.rtmVehiculos : 0,
          total_bruto: Number(r.total_bruto) || 0,
          total_neto: Number(r.total_neto) || 0,
        }
      })
      .sort((a, b) => b.total_vehiculos - a.total_vehiculos)

    // ===== Convenio (solo tickets captados por ASESOR_COMERCIAL — los de
    // ASESOR_CONVENIO ya están en el segmento "Asesor Convenio", no se duplican) =====
    //
    // 🆕 Corrección 2026-09-04: total_vehiculos ya NO cuenta filas de
    // facturacion_tickets — mismo bug de sobreconteo que ya corregimos en
    // la tabla `asesores` de esta misma función. Ahora sale de
    // contarUnidadesRtmPorConvenio() (comisiones.convenio_id), cruzado por
    // convenio_nombre contra esta misma query de facturación — no hay
    // convenio_id en facturacion_tickets (solo el texto libre
    // convenio_nombre), así que el cruce es por nombre, no por id.
    //
    // ⚠️ Dimensionado primero contra la BD LOCAL de pruebas (datos casi
    // 100% sintéticos, dos seeders desconectados): dio una imagen MUY
    // distorsionada — 0% de coincidencia turno-a-turno entre comisión y su
    // propio ticket. Redimensionado contra datos reales de producción: el
    // panorama real es mucho más acotado — 296/394 (75%) coinciden
    // correctamente sin tocar nada; del resto, 83/394 (21%) es el caso que
    // este fix SÍ resuelve (ticket con canal ASESOR_COMERCIAL correcto pero
    // convenio_nombre vacío — ver el LEFT JOIN a comisiones/convenios más
    // abajo), y 9/394 (2%) son variantes de texto del mismo convenio (ej.
    // "BRYAN VALDES" vs "BRAYAN ANDRES VALDES ROMERO") que este fix NO
    // intenta resolver — no se sobrescribe un convenio_nombre ya presente,
    // solo se rellena cuando está NULL. Advertencia permanente: la BD local
    // de pruebas puede distorsionar severamente el tamaño real de un
    // problema — verificar contra producción antes de dimensionar cambios
    // grandes. Ver MAPA_DEL_SISTEMA_BACKEND.md.
    //
    // Cobertura asumida: toda comisión real tiene un ticket de facturación
    // de respaldo, aunque haya llegado después vía comisión manual
    // (comisiones_controller.ts::store()) — es una garantía "de facto"
    // (convención operativa), NO impuesta por el sistema: store() no valida
    // que exista un ticket CONFIRMADA antes de crear la comisión. Si alguna
    // vez se crea una comisión manual sin ticket, ese convenio no aparecerá
    // acá (esta query de facturación es la que conduce las filas).
    //
    // total_bruto/total_neto SIGUEN siendo de facturacion_tickets, sin
    // cambios — mismo criterio que en `asesores` (dinero real cobrado en
    // caja, concepto distinto de "venta con comisión RTM generada").
    // sede: tickets de la sede activa (sedeSql en el WHERE); joins por turno/dateo
    const convenioRowsResult = (await Database.rawQuery(
      `
      SELECT
        COALESCE(ft.convenio_nombre, conv_fb.nombre) AS convenio_nombre,
        GROUP_CONCAT(DISTINCT ft.agente_comercial_nombre ORDER BY ft.agente_comercial_nombre SEPARATOR ', ') AS asesores,
        SUM(ft.total) AS total_bruto,
        SUM(ft.subtotal) AS total_neto
      FROM facturacion_tickets ft
      LEFT JOIN captacion_dateos cd ON cd.consumido_turno_id = ft.turno_id
      LEFT JOIN comisiones com
        ON com.captacion_dateo_id = cd.id
        AND com.es_config = 0
        AND com.convenio_id IS NOT NULL
        AND com.estado IN ('PENDIENTE', 'APROBADA', 'PAGADA')
      LEFT JOIN convenios conv_fb ON conv_fb.id = com.convenio_id
      WHERE ft.estado = 'CONFIRMADA'
        AND ft.servicio_codigo = 'RTM'
        AND DATE(ft.created_at) BETWEEN ? AND ?
        AND ft.captacion_canal = 'ASESOR_COMERCIAL'
        AND ${sedeSql('ft')}
        AND COALESCE(ft.convenio_nombre, conv_fb.nombre) IS NOT NULL
      GROUP BY COALESCE(ft.convenio_nombre, conv_fb.nombre)
      ORDER BY total_bruto DESC
      `,
      [fechaInicio, fechaFin]
    )) as unknown as [
      {
        convenio_nombre: string
        asesores: string | null
        total_bruto: string
        total_neto: string
      }[],
    ]
    const convenioRows = convenioRowsResult[0]

    const conteoConvenios = await contarUnidadesRtmPorConvenio({ fechaInicio, fechaFin })

    const convenios = convenioRows.map((r) => ({
      convenio_nombre: r.convenio_nombre,
      asesores: r.asesores ?? '',
      total_vehiculos: conteoConvenios.get(r.convenio_nombre) ?? 0,
      total_bruto: Number(r.total_bruto) || 0,
      total_neto: Number(r.total_neto) || 0,
    }))

    return {
      fecha_inicio: fechaInicio,
      fecha_fin: fechaFin,
      nota_metodologia:
        'Vehículos/unidades (asesores y convenios) = ventas con comisión RTM real generada ' +
        '(fuente: comisiones). Total bruto/neto = dinero real facturado en caja (fuente: ' +
        'facturación), un concepto distinto — puede no coincidir con el conteo de unidades ni ' +
        'con el número de placas del detalle (drill-down), que sigue listando todos los tickets ' +
        'confirmados.',
      asesores,
      convenios,
    }
  }

  /**
   * GET /reportes-admin/detalle-asesor?fecha_inicio=&fecha_fin=&agente_id=&canal=
   * Placas facturadas por un asesor/canal puntual (drill-down de /asesores).
   */
  public async detallePorAsesor({ request, response }: HttpContext) {
    const { fechaInicio, fechaFin, error } = parseRangoFechas(request)
    if (error) return response.badRequest({ message: error })

    const agenteId = request.input('agente_id') as string | number | undefined
    const canal = request.input('canal') as string | undefined

    if (!agenteId || !canal) {
      return response.badRequest({ message: 'agente_id y canal son requeridos' })
    }

    const rows = (await Database.from('facturacion_tickets as ft')
      .where((q) => aplicarSede(q, 'ft.sede_id'))
      .leftJoin('turnos_rtms as t', 't.id', 'ft.turno_id')
      .leftJoin('clientes as c', 'c.id', 't.cliente_id')
      .where('ft.estado', 'CONFIRMADA')
      .where('ft.servicio_codigo', 'RTM')
      .whereRaw('DATE(ft.created_at) BETWEEN ? AND ?', [fechaInicio, fechaFin])
      .where('ft.agente_id', agenteId)
      .where('ft.captacion_canal', canal)
      .select(
        'ft.placa',
        'ft.captacion_canal',
        'ft.agente_comercial_nombre',
        'ft.asesor_convenio_nombre',
        'ft.convenio_nombre',
        'ft.total',
        'ft.subtotal',
        Database.raw('DATE(ft.created_at) as fecha'),
        'ft.tipo_vehiculo',
        'ft.servicio_codigo',
        // Cliente — NULL si aún no se subió el RepGeneral (turno sin cliente_id o cliente sin nombre)
        'c.nombre as cliente_nombre',
        'c.doc_numero as cliente_documento'
      )
      .orderBy('ft.created_at', 'desc')) as any[]

    const agente = await AgenteCaptacion.find(Number(agenteId))
    const nombreDeTicket = rows[0]?.agente_comercial_nombre ?? rows[0]?.asesor_convenio_nombre ?? null
    const nombre = agente?.nombre ?? nombreDeTicket ?? '—'

    const detalle = rows.map((r) => ({
      placa: r.placa,
      fecha: r.fecha,
      total: Number(r.total) || 0,
      subtotal: Number(r.subtotal) || 0,
      tipo_vehiculo: r.tipo_vehiculo,
      convenio_nombre: r.convenio_nombre ?? null,
      cliente_nombre: r.cliente_nombre ?? null,
      cliente_documento: r.cliente_documento ?? null,
    }))

    const totalBruto = detalle.reduce((acc, d) => acc + d.total, 0)

    return {
      agente_id: Number(agenteId),
      nombre,
      canal,
      total_vehiculos: detalle.length,
      total_bruto: totalBruto,
      detalle,
    }
  }

  /**
   * GET /reportes-admin/detalle-canal?fecha_inicio=&fecha_fin=&canal=
   * Placas facturadas de un canal puntual (drill-down de /ingresos-canal).
   */
  public async detallePorCanal({ request, response }: HttpContext) {
    const { fechaInicio, fechaFin, error } = parseRangoFechas(request)
    if (error) return response.badRequest({ message: error })

    const canal = request.input('canal') as string | undefined
    if (!canal) return response.badRequest({ message: 'canal es requerido' })

    // Mismos tickets que el resumen (turno finalizado, sin placas TST) y el
    // mismo canal: el detalle suma lo mismo que su fila.
    const base = joinCanalReporte(this.baseIngresosPorCanal(fechaInicio, fechaFin), {
      unirTurno: false,
    }).leftJoin('clientes as c', 'c.id', 't.cliente_id')
    const rows = (await whereCanalReporte(base, canal)
      .select(
        'ft.placa',
        'ft.captacion_canal',
        'ft.agente_comercial_nombre',
        'ft.asesor_convenio_nombre',
        'ft.convenio_nombre',
        'ft.total',
        'ft.subtotal',
        Database.raw('DATE(ft.created_at) as fecha'),
        'ft.tipo_vehiculo',
        // Cliente — NULL si aún no se subió el RepGeneral (turno sin cliente_id o cliente sin nombre)
        'c.nombre as cliente_nombre',
        'c.doc_numero as cliente_documento'
      )
      .orderBy('ft.created_at', 'desc')) as any[]

    const detalle = rows.map((r) => ({
      placa: r.placa,
      fecha: r.fecha,
      total: Number(r.total) || 0,
      subtotal: Number(r.subtotal) || 0,
      agente_comercial_nombre: r.agente_comercial_nombre ?? null,
      asesor_convenio_nombre: r.asesor_convenio_nombre ?? null,
      convenio_nombre: r.convenio_nombre ?? null,
      tipo_vehiculo: r.tipo_vehiculo,
      cliente_nombre: r.cliente_nombre ?? null,
      cliente_documento: r.cliente_documento ?? null,
    }))

    const totalBruto = detalle.reduce((acc, d) => acc + d.total, 0)

    return {
      canal,
      nombre: nombreCanalReporte(canal),
      total_vehiculos: detalle.length,
      total_bruto: totalBruto,
      detalle,
    }
  }

  /**
   * GET /reportes-admin/retencion?fecha_inicio=&fecha_fin=
   * Clasifica los turnos facturados (CONFIRMADA) del rango en NUEVO / RECURRENTE /
   * RECUPERACION según las columnas de retención de turnos_rtms:
   *   - NUEVO: meses_desde_ultima_visita IS NULL
   *   - RECURRENTE: es_recurrente = 1
   *   - RECUPERACION: es_recuperacion = 1
   * El filtro de rango se aplica sobre turnos_rtms.fecha (fecha real del turno).
   */
  public async retencionClientes({ request, response }: HttpContext) {
    const { fechaInicio, fechaFin, error } = parseRangoFechas(request)
    if (error) return response.badRequest({ message: error })
    return await this.computeRetencionClientes(fechaInicio, fechaFin)
  }

  /**
   * Turnos facturados de Retención: los comparten el resumen y su detalle
   * (detallePorRetencion) para que el detalle sume lo mismo que su fila.
   * estado='finalizado' + placa NOT LIKE 'TST%': mismo estándar que
   * computeProduccionPorLider()/computeReconciliacionFacturacionRtm()
   * — sin esto se contaban turnos cancelados/activos (ver diagnóstico
   * de reconciliación RTM, julio 2026).
   */
  private baseRetencion(fechaInicio: string, fechaFin: string) {
    return Database.from('turnos_rtms as t')
      .where((q) => aplicarSede(q, 't.sede_id'))
      .innerJoin('facturacion_tickets as ft', 'ft.turno_id', 't.id')
      .where('ft.estado', 'CONFIRMADA')
      .where('ft.servicio_codigo', 'RTM')
      .where('t.estado', 'finalizado')
      .whereRaw("t.placa NOT LIKE 'TST%'")
      .whereBetween('t.fecha', [fechaInicio, fechaFin])
  }

  /** Cálculo compartido por retencionClientes() y el Súper Informe. */
  private async computeRetencionClientes(fechaInicio: string, fechaFin: string) {
    const configRecurrencia = await preferirConfigDeSede(
      Database.from('configuracion_recurrencia_global').select('meses_minimos')
    ).first()
    const mesesMinimos = configRecurrencia ? Number(configRecurrencia.meses_minimos) : 24

    const CLASIFICACION_SQL = RETENCION_CLASIFICACION_SQL
    const baseQuery = () => this.baseRetencion(fechaInicio, fechaFin)

    // ----- Resumen general (NUEVO / RECURRENTE / RECUPERACION) -----
    const resumenRows = (await baseQuery()
      .select(Database.raw(`${CLASIFICACION_SQL} as categoria`))
      .count('* as cantidad')
      .sum('ft.total as total_bruto')
      .groupByRaw(CLASIFICACION_SQL)) as any[]

    const resumenBase = { NUEVO: 0, RECURRENTE: 0, RECUPERACION: 0 }
    const cantidadPorCategoria = { ...resumenBase }
    const brutoPorCategoria = { ...resumenBase }
    for (const r of resumenRows) {
      const categoria = r.categoria as 'NUEVO' | 'RECURRENTE' | 'RECUPERACION'
      cantidadPorCategoria[categoria] = Number(r.cantidad)
      brutoPorCategoria[categoria] = Number(r.total_bruto) || 0
    }

    const totalCantidad =
      cantidadPorCategoria.NUEVO + cantidadPorCategoria.RECURRENTE + cantidadPorCategoria.RECUPERACION
    const totalBruto =
      brutoPorCategoria.NUEVO + brutoPorCategoria.RECURRENTE + brutoPorCategoria.RECUPERACION

    const porcentaje = (cantidad: number) =>
      totalCantidad ? Math.round((cantidad / totalCantidad) * 10000) / 100 : 0

    const resumen = {
      nuevos: {
        cantidad: cantidadPorCategoria.NUEVO,
        total_bruto: brutoPorCategoria.NUEVO,
        porcentaje: porcentaje(cantidadPorCategoria.NUEVO),
      },
      recurrentes: {
        cantidad: cantidadPorCategoria.RECURRENTE,
        total_bruto: brutoPorCategoria.RECURRENTE,
        porcentaje: porcentaje(cantidadPorCategoria.RECURRENTE),
      },
      recuperaciones: {
        cantidad: cantidadPorCategoria.RECUPERACION,
        total_bruto: brutoPorCategoria.RECUPERACION,
        porcentaje: porcentaje(cantidadPorCategoria.RECUPERACION),
      },
      total: {
        cantidad: totalCantidad,
        total_bruto: totalBruto,
      },
    }

    // ----- Por canal -----
    // Canal = "¿Cómo se enteró de nosotros?" del turno (canal_reporte_service).
    const canalRows = (await joinCanalReporte(baseQuery(), { unirTurno: false })
      .select(
        Database.raw(`${subgrupoCanalSql()} as grupo`),
        Database.raw(`${CLASIFICACION_SQL} as categoria`)
      )
      .count('* as cantidad')
      .sum('ft.total as total_bruto')
      .groupByRaw(subgrupoCanalSql())
      .groupByRaw(CLASIFICACION_SQL)) as any[]

    type MC = {
      nuevos: number
      recurrentes: number
      recuperaciones: number
      total: number
      total_bruto: number
      porcentaje: number
    }
    const vaciaCanal = (): MC => ({
      nuevos: 0,
      recurrentes: 0,
      recuperaciones: 0,
      total: 0,
      total_bruto: 0,
      porcentaje: 0,
    })
    const canalMap = new Map<string, MC>()
    for (const r of canalRows) {
      if (!canalMap.has(r.grupo)) canalMap.set(r.grupo, vaciaCanal())
      const entry = canalMap.get(r.grupo)!
      const cantidad = Number(r.cantidad)
      const bruto = Number(r.total_bruto) || 0
      if (r.categoria === 'NUEVO') entry.nuevos += cantidad
      else if (r.categoria === 'RECURRENTE') entry.recurrentes += cantidad
      else if (r.categoria === 'RECUPERACION') entry.recuperaciones += cantidad
      entry.total += cantidad
      entry.total_bruto += bruto
    }

    const porCanal = armarFilasCanal<MC>(
      canalMap,
      vaciaCanal,
      sumarMetricas,
      (c) => ({
        ...c,
        porcentaje: totalCantidad ? Math.round((c.total / totalCantidad) * 10000) / 100 : 0,
      }),
      'total'
    )

    // ----- Por mes -----
    const mesRows = (await baseQuery()
      .select(
        Database.raw(`DATE_FORMAT(t.fecha, '%Y-%m') as mes`),
        Database.raw(`${CLASIFICACION_SQL} as categoria`)
      )
      .count('* as cantidad')
      .groupByRaw(`DATE_FORMAT(t.fecha, '%Y-%m')`)
      .groupByRaw(CLASIFICACION_SQL)
      .orderByRaw(`DATE_FORMAT(t.fecha, '%Y-%m')`)) as any[]

    const mesMap = new Map<
      string,
      { mes: string; nuevos: number; recurrentes: number; recuperaciones: number; total: number }
    >()
    for (const r of mesRows) {
      const mes = r.mes as string
      if (!mesMap.has(mes)) {
        mesMap.set(mes, { mes, nuevos: 0, recurrentes: 0, recuperaciones: 0, total: 0 })
      }
      const entry = mesMap.get(mes)!
      const cantidad = Number(r.cantidad)
      if (r.categoria === 'NUEVO') entry.nuevos += cantidad
      else if (r.categoria === 'RECURRENTE') entry.recurrentes += cantidad
      else if (r.categoria === 'RECUPERACION') entry.recuperaciones += cantidad
      entry.total += cantidad
    }

    const porMes = [...mesMap.values()].sort((a, b) => a.mes.localeCompare(b.mes))

    return {
      fecha_inicio: fechaInicio,
      fecha_fin: fechaFin,
      meses_minimos: mesesMinimos,
      aviso_canal: avisoCanal(fechaInicio),
      resumen,
      por_canal: porCanal,
      por_mes: porMes,
    }
  }

  /**
   * GET /reportes-admin/detalle-retencion?fecha_inicio=&fecha_fin=&categoria=&canal=
   * Drill-down de /retencion: placas + clientes de una categoría (y opcionalmente
   * un canal) puntual.
   */
  public async detallePorRetencion({ request, response }: HttpContext) {
    const { fechaInicio, fechaFin, error } = parseRangoFechas(request)
    if (error) return response.badRequest({ message: error })

    const categoria = request.input('categoria') as string | undefined
    const canal = request.input('canal') as string | undefined

    const categoriasValidas = ['NUEVO', 'RECURRENTE', 'RECUPERACION']
    if (!categoria || !categoriasValidas.includes(categoria)) {
      return response.badRequest({
        message: 'categoria es requerida y debe ser NUEVO, RECURRENTE o RECUPERACION',
      })
    }

    // Misma base, clasificación y canal que el resumen: el detalle suma lo
    // mismo que su celda (antes NUEVO/RECURRENTE usaban otra condición y no
    // filtraban turno finalizado ni placas TST).
    const query = joinCanalReporte(this.baseRetencion(fechaInicio, fechaFin), {
      unirTurno: false,
    })
      .leftJoin('clientes as c', 'c.id', 't.cliente_id')
      .whereRaw(`${RETENCION_CLASIFICACION_SQL} = ?`, [categoria])

    if (canal) whereCanalReporte(query, canal)

    const rows = (await query
      .select(
        'ft.placa',
        Database.raw('DATE(t.fecha) as fecha'),
        Database.raw(`${subgrupoCanalSql()} as canal`),
        Database.raw("COALESCE(ft.captacion_canal, 'FACHADA') as captacion_canal"),
        'ft.total',
        'ft.subtotal',
        'ft.tipo_vehiculo',
        'ft.agente_comercial_nombre',
        'ft.asesor_convenio_nombre',
        'ft.convenio_nombre',
        't.meses_desde_ultima_visita',
        't.fecha_ultima_visita',
        'c.nombre as cliente_nombre',
        'c.doc_numero as cliente_documento'
      )
      .orderBy('t.fecha', 'desc')) as any[]

    const detalle = rows.map((r) => ({
      placa: r.placa,
      fecha: r.fecha,
      tipo_vehiculo: r.tipo_vehiculo ?? null,
      total: Number(r.total) || 0,
      canal: r.canal,
      canal_nombre: nombreCanalReporte(r.canal),
      captacion_canal: r.captacion_canal,
      agente_comercial_nombre: r.agente_comercial_nombre ?? null,
      asesor_convenio_nombre: r.asesor_convenio_nombre ?? null,
      convenio_nombre: r.convenio_nombre ?? null,
      meses_desde_ultima_visita: r.meses_desde_ultima_visita ?? null,
      cliente_nombre: r.cliente_nombre ?? null,
      cliente_documento: r.cliente_documento ?? null,
    }))

    const totalBruto = detalle.reduce((acc, d) => acc + d.total, 0)

    return {
      categoria,
      canal: canal ?? 'TODOS',
      total_vehiculos: detalle.length,
      total_bruto: totalBruto,
      detalle,
    }
  }

  /**
   * GET /reportes-admin/servicios?fecha_inicio=&fecha_fin=
   * Cruza turnos_rtms (todos los servicios: RTM/SOAT/PREV/PERI) con tarifas_servicios
   * para estimar ingresos por servicio, sin depender de facturacion_tickets
   * (SOAT/PREV/PERI no generan ticket en este entorno).
   */
  public async reporteServicios({ request, response }: HttpContext) {
    const { fechaInicio, fechaFin, error } = parseRangoFechas(request)
    if (error) return response.badRequest({ message: error })
    return await this.computeReporteServicios(fechaInicio, fechaFin)
  }

  /** Cálculo compartido por reporteServicios() y el Súper Informe. */
  private async computeReporteServicios(fechaInicio: string, fechaFin: string) {
    const sql = `
      SELECT
        s.id as servicio_id,
        s.codigo_servicio,
        s.nombre_servicio,
        CASE
          WHEN LOWER(t.tipo_vehiculo) LIKE '%moto%' THEN 'MOTO'
          ELSE 'VEHICULO'
        END as tipo_vehiculo_clasificado,
        COUNT(*) as turnos,
        MAX(ts.valor_base) as valor_base,
        MAX(ts.valor_total) as valor_total,
        COALESCE(SUM(ft.total), 0) as valor_real_bruto,
        COALESCE(SUM(ft.subtotal), 0) as valor_real_neto
      FROM turnos_rtms t
      JOIN servicios s ON s.id = t.servicio_id
      LEFT JOIN facturacion_tickets ft
        ON ft.turno_id = t.id
        AND ft.estado = 'CONFIRMADA'
      LEFT JOIN tarifas_servicios ts
        ON ts.servicio_id = t.servicio_id
        AND ts.tipo_vehiculo = CASE
          WHEN LOWER(t.tipo_vehiculo) LIKE '%moto%' THEN 'MOTO'
          ELSE 'VEHICULO'
        END
        AND ts.activo = 1
      WHERE t.estado = 'finalizado'
        AND DATE(t.fecha) BETWEEN ? AND ?
        AND t.placa NOT LIKE 'TST%'
        AND ${excluirSegundaVezSql('t')}
        AND ${sedeSql('t')}
      GROUP BY s.id, s.codigo_servicio, s.nombre_servicio, tipo_vehiculo_clasificado
      ORDER BY s.id ASC, tipo_vehiculo_clasificado ASC
    `

    const result = (await Database.rawQuery(sql, [fechaInicio, fechaFin])) as unknown as [any[]]
    const rows = result[0]

    // Costo Base RTM (valor Global de referencia — comisiones es_config=true,
    // asesor_id IS NULL). Solo aplica a filas RTM: valor_rtm_moto/vehiculo es
    // un concepto específico de RTM, no de SOAT/PREV/PERI.
    const costoBaseGlobal = await obtenerCostoBaseRtmGlobal()

    const detalle = rows.map((r) => {
      const turnos = Number(r.turnos)
      const valorUnitario = Number(r.valor_total) || 0
      const valorBase = Number(r.valor_base) || 0
      const esRTM = r.codigo_servicio === 'RTM'
      const costoBaseUnitario = r.tipo_vehiculo_clasificado === 'MOTO' ? costoBaseGlobal.moto : costoBaseGlobal.vehiculo
      return {
        codigo_servicio: r.codigo_servicio,
        nombre_servicio: r.nombre_servicio,
        tipo_vehiculo: r.tipo_vehiculo_clasificado,
        turnos,
        valor_unitario: valorUnitario,
        total_generado: turnos * valorUnitario,
        total_neto: turnos * valorBase,
        // Costo Base = turnos × valor Global de referencia RTM (moto o
        // vehículo). No ajustado por override individual de asesor — ver
        // nota en el PDF. $0 para servicios que no son RTM.
        costo_base: esRTM ? turnos * costoBaseUnitario : 0,
        // Valor REAL cobrado (post-descuento), directo de la factura —
        // distinto de total_generado/total_neto arriba, que son estimados
        // (turnos × tarifa configurada). Puede diferir si hay descuentos
        // aplicados o la tarifa configurada no refleja lo realmente cobrado.
        valor_real_bruto: Number(r.valor_real_bruto) || 0,
        valor_real_neto: Number(r.valor_real_neto) || 0,
      }
    })

    const totales = detalle.reduce(
      (acc, d) => ({
        turnos: acc.turnos + d.turnos,
        total_generado: acc.total_generado + d.total_generado,
        total_neto: acc.total_neto + d.total_neto,
        costo_base: acc.costo_base + d.costo_base,
        valor_real_bruto: acc.valor_real_bruto + d.valor_real_bruto,
        valor_real_neto: acc.valor_real_neto + d.valor_real_neto,
      }),
      { turnos: 0, total_generado: 0, total_neto: 0, costo_base: 0, valor_real_bruto: 0, valor_real_neto: 0 }
    )

    return {
      fecha_inicio: fechaInicio,
      fecha_fin: fechaFin,
      detalle,
      totales,
    }
  }

  /**
   * GET /reportes-admin/descuentos-por-tipo?fecha_inicio=&fecha_fin=
   * Descuentos aplicados agrupados por tipo de descuento.
   */
  public async descuentosPorTipo({ request, response }: HttpContext) {
    const { fechaInicio, fechaFin, error } = parseRangoFechas(request)
    if (error) return response.badRequest({ message: error })
    return await this.computeDescuentosPorTipo(fechaInicio, fechaFin)
  }

  /** Cálculo compartido por descuentosPorTipo() y el Súper Informe. */
  private async computeDescuentosPorTipo(fechaInicio: string, fechaFin: string) {
    const rows = (await Database.from('facturacion_tickets as ft')
      .join('descuentos as d', 'd.id', 'ft.descuento_id')
      .where((q) => aplicarSede(q, 'ft.sede_id'))
      .where('ft.estado', 'CONFIRMADA')
      .where('ft.servicio_codigo', 'RTM')
      .whereNotNull('ft.descuento_id')
      .where('ft.descuento_monto_aplicado', '>', 0)
      .whereRaw('DATE(ft.created_at) BETWEEN ? AND ?', [fechaInicio, fechaFin])
      .select('d.codigo', 'd.nombre', 'd.descripcion')
      .count('* as cantidad')
      .sum('ft.descuento_monto_aplicado as total_descuentos')
      .avg('ft.descuento_monto_aplicado as promedio')
      .groupBy('d.id', 'd.codigo', 'd.nombre', 'd.descripcion')
      .orderBy('cantidad', 'desc')) as any[]

    const porTipo = rows.map((r) => ({
      codigo: r.codigo,
      nombre: r.nombre,
      descripcion: r.descripcion ?? null,
      cantidad: Number(r.cantidad),
      total_descuentos: Number(r.total_descuentos) || 0,
      promedio: Number(r.promedio) || 0,
    }))

    const totales = porTipo.reduce(
      (acc, r) => ({
        cantidad: acc.cantidad + r.cantidad,
        total_descuentos: acc.total_descuentos + r.total_descuentos,
      }),
      { cantidad: 0, total_descuentos: 0 }
    )

    return {
      fecha_inicio: fechaInicio,
      fecha_fin: fechaFin,
      por_tipo: porTipo,
      totales,
    }
  }

  /**
   * GET /reportes-admin/descuentos-por-canal?fecha_inicio=&fecha_fin=
   * Descuentos aplicados agrupados por canal de captación.
   */
  public async descuentosPorCanal({ request, response }: HttpContext) {
    const { fechaInicio, fechaFin, error } = parseRangoFechas(request)
    if (error) return response.badRequest({ message: error })
    return await this.computeDescuentosPorCanal(fechaInicio, fechaFin)
  }

  /** Tickets con descuento: los comparten el resumen por canal y detalleDescuentos. */
  private baseDescuentosPorCanal(fechaInicio: string, fechaFin: string) {
    return Database.from('facturacion_tickets as ft')
      .where((q) => aplicarSede(q, 'ft.sede_id'))
      .where('ft.estado', 'CONFIRMADA')
      .where('ft.servicio_codigo', 'RTM')
      .whereNotNull('ft.descuento_id')
      .where('ft.descuento_monto_aplicado', '>', 0)
      .whereRaw('DATE(ft.created_at) BETWEEN ? AND ?', [fechaInicio, fechaFin])
  }

  /** Cálculo compartido por descuentosPorCanal() y el Súper Informe. */
  private async computeDescuentosPorCanal(fechaInicio: string, fechaFin: string) {
    // Canal = "¿Cómo se enteró de nosotros?" del turno (canal_reporte_service).
    const rows = (await joinCanalReporte(this.baseDescuentosPorCanal(fechaInicio, fechaFin))
      .select(Database.raw(`${subgrupoCanalSql()} as grupo`))
      .count('* as cantidad')
      .sum('ft.descuento_monto_aplicado as total_descuentos')
      .countDistinct('ft.descuento_id as tipos_usados')
      .groupByRaw(subgrupoCanalSql())) as any[]

    // "Tipos usados" es un conteo de distintos: el de las filas que juntan
    // varios subgrupos (Asesor, Asesor comercial) no es la suma, se cuenta aparte.
    const tiposDistintos = async (canal: string) => {
      const r = (await whereCanalReporte(
        joinCanalReporte(this.baseDescuentosPorCanal(fechaInicio, fechaFin)),
        canal
      )
        .countDistinct('ft.descuento_id as tipos_usados')
        .first()) as any
      return Number(r?.tipos_usados) || 0
    }
    const tiposAparte: Record<string, number> = {
      ASESOR: await tiposDistintos('ASESOR'),
      ASESOR_COMERCIAL: await tiposDistintos('ASESOR_COMERCIAL'),
    }

    type MD = {
      cantidad: number
      total_descuentos: number
      tipos_usados: number
      porcentaje: number
    }
    const porGrupo = new Map<string, MD>(
      rows.map((r) => [
        r.grupo,
        {
          cantidad: Number(r.cantidad),
          total_descuentos: Number(r.total_descuentos) || 0,
          tipos_usados: Number(r.tipos_usados),
          porcentaje: 0,
        },
      ])
    )
    const porCanalBase = armarFilasCanal<MD>(
      porGrupo,
      () => ({ cantidad: 0, total_descuentos: 0, tipos_usados: 0, porcentaje: 0 }),
      sumarMetricas,
      (m, canal) => (canal in tiposAparte ? { ...m, tipos_usados: tiposAparte[canal] } : m),
      'total_descuentos'
    )

    const totales = porCanalBase
      .filter((c) => !c.es_subcanal)
      .reduce(
        (acc, r) => ({
          cantidad: acc.cantidad + r.cantidad,
          total_descuentos: acc.total_descuentos + r.total_descuentos,
        }),
        { cantidad: 0, total_descuentos: 0 }
      )

    const porCanal = porCanalBase.map((c) => ({
      ...c,
      // La línea informativa no tiene % del total (su % es sobre Asesor comercial).
      porcentaje: c.es_informativa
        ? null
        : totales.total_descuentos
          ? Math.round((c.total_descuentos / totales.total_descuentos) * 10000) / 100
          : 0,
    }))

    return {
      fecha_inicio: fechaInicio,
      fecha_fin: fechaFin,
      aviso_canal: avisoCanal(fechaInicio),
      por_canal: porCanal,
      totales,
    }
  }

  /**
   * GET /reportes-admin/descuentos-por-autorizador?fecha_inicio=&fecha_fin=
   * Descuentos aplicados agrupados por usuario que autorizó (caja).
   */
  public async descuentosPorAutorizador({ request, response }: HttpContext) {
    const { fechaInicio, fechaFin, error } = parseRangoFechas(request)
    if (error) return response.badRequest({ message: error })
    return await this.computeDescuentosPorAutorizador(fechaInicio, fechaFin)
  }

  /** Cálculo compartido por descuentosPorAutorizador() y el Súper Informe. */
  private async computeDescuentosPorAutorizador(fechaInicio: string, fechaFin: string) {
    const rows = (await Database.from('facturacion_tickets as ft')
      .where((q) => aplicarSede(q, 'ft.sede_id'))
      .join('usuarios as u', 'u.id', 'ft.autorizado_por_id')
      .where('ft.estado', 'CONFIRMADA')
      .where('ft.servicio_codigo', 'RTM')
      .whereNotNull('ft.descuento_id')
      .where('ft.descuento_monto_aplicado', '>', 0)
      .whereRaw('DATE(ft.created_at) BETWEEN ? AND ?', [fechaInicio, fechaFin])
      .select('u.id as usuario_id')
      .select(Database.raw(`CONCAT(u.nombres, ' ', u.apellidos) as nombre`))
      .count('* as cantidad')
      .sum('ft.descuento_monto_aplicado as total_descuentos')
      .groupBy('u.id', 'u.nombres', 'u.apellidos')
      .orderBy('cantidad', 'desc')) as any[]

    const porAutorizador = rows.map((r) => ({
      usuario_id: Number(r.usuario_id),
      nombre: r.nombre,
      cantidad: Number(r.cantidad),
      total_descuentos: Number(r.total_descuentos) || 0,
    }))

    const totales = porAutorizador.reduce(
      (acc, r) => ({
        cantidad: acc.cantidad + r.cantidad,
        total_descuentos: acc.total_descuentos + r.total_descuentos,
      }),
      { cantidad: 0, total_descuentos: 0 }
    )

    return {
      fecha_inicio: fechaInicio,
      fecha_fin: fechaFin,
      por_autorizador: porAutorizador,
      totales,
    }
  }

  /**
   * GET /reportes-admin/detalle-descuentos?fecha_inicio=&fecha_fin=&tipo=&canal=
   * Drill-down de los 3 reportes de descuentos: placas con descuento aplicado,
   * filtrable opcionalmente por tipo (codigo del descuento) y/o canal.
   */
  public async detalleDescuentos({ request, response }: HttpContext) {
    const { fechaInicio, fechaFin, error } = parseRangoFechas(request)
    if (error) return response.badRequest({ message: error })

    const tipo = (request.input('tipo') as string | undefined) || null
    const canal = (request.input('canal') as string | undefined) || null

    // Misma base y canal que el resumen por canal (canal_reporte_service).
    const query = joinCanalReporte(this.baseDescuentosPorCanal(fechaInicio, fechaFin))
      .join('descuentos as d', 'd.id', 'ft.descuento_id')
      .leftJoin('usuarios as u', 'u.id', 'ft.autorizado_por_id') // sede: autorizador del ticket; base filtrada con aplicarSede
      .leftJoin('clientes as c', 'c.id', 't.cliente_id')

    if (tipo) query.where('d.codigo', tipo)
    if (canal) whereCanalReporte(query, canal)

    const rows = (await query
      .select(
        'ft.placa',
        Database.raw('DATE(ft.created_at) as fecha'),
        Database.raw(`${subgrupoCanalSql()} as canal`),
        'ft.captacion_canal',
        'ft.tipo_vehiculo',
        'ft.total',
        'ft.total_sin_descuento',
        'ft.descuento_monto_aplicado',
        'ft.consecutivo_descuento',
        'd.codigo as descuento_codigo',
        'd.nombre as descuento_nombre',
        'ft.agente_comercial_nombre',
        'ft.asesor_convenio_nombre',
        'ft.convenio_nombre',
        Database.raw(`CONCAT(u.nombres, ' ', u.apellidos) as autorizador_nombre`),
        'c.nombre as cliente_nombre',
        'c.doc_numero as cliente_documento'
      )
      .orderBy('ft.created_at', 'desc')) as any[]

    const detalle = rows.map((r) => ({
      placa: r.placa,
      fecha: r.fecha,
      canal: r.canal,
      canal_nombre: nombreCanalReporte(r.canal),
      captacion_canal: r.captacion_canal,
      tipo_vehiculo: r.tipo_vehiculo ?? null,
      total: Number(r.total) || 0,
      total_sin_descuento: Number(r.total_sin_descuento) || 0,
      descuento_monto_aplicado: Number(r.descuento_monto_aplicado) || 0,
      descuento_codigo: r.descuento_codigo,
      descuento_nombre: r.descuento_nombre,
      consecutivo_descuento: r.consecutivo_descuento ?? null,
      agente_comercial_nombre: r.agente_comercial_nombre ?? null,
      asesor_convenio_nombre: r.asesor_convenio_nombre ?? null,
      convenio_nombre: r.convenio_nombre ?? null,
      autorizador_nombre: r.autorizador_nombre ?? null,
      cliente_nombre: r.cliente_nombre ?? null,
      cliente_documento: r.cliente_documento ?? null,
    }))

    const totalDescuentos = detalle.reduce((acc, d) => acc + d.descuento_monto_aplicado, 0)

    return {
      filtros: { tipo, canal },
      total_vehiculos: detalle.length,
      total_descuentos: totalDescuentos,
      detalle,
    }
  }

  /**
   * GET /reportes-admin/comisiones?fecha_inicio=&fecha_fin=&estado=
   * 3 tabs con datos ya agrupados por el tipo de fila que necesita cada uno:
   *  - comerciales: asesor tipo ASESOR_COMERCIAL, agrupado por asesor
   *  - asesores_convenio: asesor tipo ASESOR_CONVENIO, agrupado por asesor+convenio
   *  - convenios: agrupado por convenio+asesor, SOLO asesor comercial (los de
   *    ASESOR_CONVENIO ya están en asesores_convenio, no se duplican aquí)
   *
   * El `estado` filtra las 3 tablas de tabs, pero NUNCA el resumen/KPIs
   * (resumen.por_estado se calcula siempre sobre el rango completo, sin
   * filtrar por estado, para que los 4 KPIs se mantengan globales).
   */
  public async reporteComisiones({ request, response }: HttpContext) {
    const { fechaInicio, fechaFin, error } = parseRangoFechas(request)
    if (error) return response.badRequest({ message: error })

    const estado = (request.input('estado') as string | undefined) || null

    // ===== KPIs globales (siempre sin filtro de estado) =====
    const resumenRows = (await Database.from('comisiones')
      .where((q) => aplicarSede(q, 'comisiones.sede_id'))
      .where('es_config', false)
      .where('tipo_servicio', 'RTM')
      .whereRaw('DATE(fecha_calculo) BETWEEN ? AND ?', [fechaInicio, fechaFin])
      .select('estado')
      .count('* as cantidad')
      .sum('monto as monto')
      .groupBy('estado')) as any[]

    const porEstado: Record<string, { cantidad: number; monto: number }> = {
      PENDIENTE: { cantidad: 0, monto: 0 },
      APROBADA: { cantidad: 0, monto: 0 },
      PAGADA: { cantidad: 0, monto: 0 },
      ANULADA: { cantidad: 0, monto: 0 },
    }
    let totalComisiones = 0
    let totalMonto = 0
    for (const r of resumenRows) {
      const cantidad = Number(r.cantidad)
      const monto = Number(r.monto) || 0
      porEstado[r.estado] = { cantidad, monto }
      totalComisiones += cantidad
      totalMonto += monto
    }

    // ===== Tab 1: Asesor Comercial =====
    // sede: aplicarSede(qComerciales) antes de ejecutar (abajo)
    const qComerciales = Database.from('comisiones as c')
      .join('agentes_captacions as a', 'a.id', 'c.asesor_id')
      .where('c.es_config', false)
      .where('c.tipo_servicio', 'RTM')
      .where('a.tipo', 'ASESOR_COMERCIAL')
      .whereRaw('DATE(c.fecha_calculo) BETWEEN ? AND ?', [fechaInicio, fechaFin])
    if (estado) qComerciales.where('c.estado', estado)

    aplicarSede(qComerciales, 'c.sede_id')
    const comercialesRows = (await qComerciales
      .select('a.id as asesor_id', 'a.nombre as asesor_nombre')
      .select(Database.raw('GROUP_CONCAT(DISTINCT c.estado) as estados'))
      .count('* as cantidad_vehiculos')
      .sum('c.monto_asesor as total_asesor')
      .groupBy('a.id', 'a.nombre')
      .orderBy('total_asesor', 'desc')) as any[]

    const comerciales = comercialesRows.map((r) => ({
      asesor_id: Number(r.asesor_id),
      asesor_nombre: r.asesor_nombre,
      cantidad_vehiculos: Number(r.cantidad_vehiculos),
      total_asesor: Number(r.total_asesor) || 0,
      estados: String(r.estados ?? ''),
    }))

    // ===== Tab 2: Asesor Convenio =====
    // sede: aplicarSede(qAsesoresConvenio) antes de ejecutar (abajo)
    const qAsesoresConvenio = Database.from('comisiones as c')
      .join('agentes_captacions as a', 'a.id', 'c.asesor_id')
      .leftJoin('convenios as conv', 'conv.id', 'c.convenio_id')
      .where('c.es_config', false)
      .where('c.tipo_servicio', 'RTM')
      .where('a.tipo', 'ASESOR_CONVENIO')
      .whereRaw('DATE(c.fecha_calculo) BETWEEN ? AND ?', [fechaInicio, fechaFin])
    if (estado) qAsesoresConvenio.where('c.estado', estado)

    aplicarSede(qAsesoresConvenio, 'c.sede_id')
    const asesoresConvenioRows = (await qAsesoresConvenio
      .select('a.id as asesor_id', 'a.nombre as asesor_nombre', 'conv.nombre as convenio_nombre')
      .select(Database.raw('GROUP_CONCAT(DISTINCT c.estado) as estados'))
      .count('* as cantidad_vehiculos')
      .sum('c.monto_asesor as total_asesor')
      .sum('c.monto_convenio as total_convenio')
      .sum('c.monto as total_comision')
      .groupBy('a.id', 'a.nombre', 'conv.id', 'conv.nombre')
      .orderBy('total_comision', 'desc')) as any[]

    const asesoresConvenio = asesoresConvenioRows.map((r) => ({
      asesor_id: Number(r.asesor_id),
      asesor_nombre: r.asesor_nombre,
      convenio_nombre: r.convenio_nombre ?? null,
      cantidad_vehiculos: Number(r.cantidad_vehiculos),
      total_asesor: Number(r.total_asesor) || 0,
      total_convenio: Number(r.total_convenio) || 0,
      total_comision: Number(r.total_comision) || 0,
      estados: String(r.estados ?? ''),
    }))

    // ===== Tab 3: Convenio (solo asesor comercial referenciando un convenio —
    // los asesores tipo ASESOR_CONVENIO ya están en el Tab 2, no se duplican aquí) =====
    // sede: aplicarSede(qConvenios) antes de ejecutar (abajo)
    const qConvenios = Database.from('comisiones as c')
      .join('agentes_captacions as a', 'a.id', 'c.asesor_id')
      .join('convenios as conv', 'conv.id', 'c.convenio_id')
      .where('c.es_config', false)
      .where('c.tipo_servicio', 'RTM')
      .where('a.tipo', 'ASESOR_COMERCIAL')
      .whereRaw('DATE(c.fecha_calculo) BETWEEN ? AND ?', [fechaInicio, fechaFin])
    if (estado) qConvenios.where('c.estado', estado)

    aplicarSede(qConvenios, 'c.sede_id')
    const conveniosRows = (await qConvenios
      .select(
        'conv.id as convenio_id',
        'conv.nombre as convenio_nombre',
        'a.nombre as asesor_comercial_nombre'
      )
      .select(Database.raw('GROUP_CONCAT(DISTINCT c.estado) as estados'))
      .count('* as cantidad_vehiculos')
      .sum('c.monto_convenio as total_convenio')
      .groupBy('conv.id', 'conv.nombre', 'a.id', 'a.nombre')
      .orderBy('total_convenio', 'desc')) as any[]

    const convenios = conveniosRows.map((r) => ({
      convenio_id: Number(r.convenio_id),
      convenio_nombre: r.convenio_nombre,
      asesor_comercial_nombre: r.asesor_comercial_nombre,
      cantidad_vehiculos: Number(r.cantidad_vehiculos),
      total_convenio: Number(r.total_convenio) || 0,
      estados: String(r.estados ?? ''),
    }))

    return {
      fecha_inicio: fechaInicio,
      fecha_fin: fechaFin,
      resumen: {
        total_comisiones: totalComisiones,
        total_monto: totalMonto,
        por_estado: porEstado,
      },
      comerciales,
      asesores_convenio: asesoresConvenio,
      convenios,
    }
  }

  /**
   * GET /reportes-admin/detalle-comisiones?fecha_inicio=&fecha_fin=&asesor_id=|convenio_id=&estado=
   * Drill-down por placa. Acepta asesor_id (tabs Asesor Comercial / Asesor
   * Convenio) o convenio_id (tab Convenio) — se requiere al menos uno.
   * `estado` es opcional: si se omite (caso normal del drill-down) trae
   * todas las placas del rango sin filtrar, para que el usuario vea el
   * estado real de cada una (incluye filas "Mixto" en las tablas resumen).
   *
   * `tipo_cliente` no es una columna de `comisiones` — se deriva del turno
   * vinculado (mismo criterio que /reportes-admin/retencion). `tipo_comision`
   * no existe como columna en ningún lado del esquema ni se usa en el
   * frontend, así que no se agrega (evita inventar un dato falso).
   */
  public async detalleComisiones({ request, response }: HttpContext) {
    const { fechaInicio, fechaFin, error } = parseRangoFechas(request)
    if (error) return response.badRequest({ message: error })

    const asesorIdRaw = request.input('asesor_id') as string | number | undefined
    const convenioIdRaw = request.input('convenio_id') as string | number | undefined
    const asesorId = asesorIdRaw ? Number(asesorIdRaw) : null
    const convenioId = convenioIdRaw ? Number(convenioIdRaw) : null

    if (!asesorId && !convenioId) {
      return response.badRequest({ message: 'asesor_id o convenio_id es requerido' })
    }

    const estado = (request.input('estado') as string | undefined) || null

    // sede: aplicarSede(query) antes de ejecutar (abajo)
    const query = Database.from('comisiones as c')
      .join('captacion_dateos as cd', 'cd.id', 'c.captacion_dateo_id')
      .join('turnos_rtms as t', 't.id', 'cd.consumido_turno_id')
      .join('agentes_captacions as ag', 'ag.id', 'c.asesor_id')
      .leftJoin('convenios as conv', 'conv.id', 'c.convenio_id')
      .leftJoin('clientes as cl', 'cl.id', 't.cliente_id')
      .where('c.es_config', false)
      .where('c.tipo_servicio', 'RTM')
      .whereRaw('DATE(c.fecha_calculo) BETWEEN ? AND ?', [fechaInicio, fechaFin])

    if (asesorId) query.where('c.asesor_id', asesorId)
    if (convenioId) query.where('c.convenio_id', convenioId)
    if (estado) query.where('c.estado', estado)

    aplicarSede(query, 'c.sede_id')
    const rows = (await query
      .select(
        't.placa',
        Database.raw('DATE(c.fecha_calculo) as fecha'),
        'ag.nombre as asesor_nombre',
        'c.estado',
        'c.monto_asesor',
        'c.monto_convenio',
        'c.monto as total_comision',
        'conv.nombre as convenio_nombre',
        'c.pagado_at',
        Database.raw(`
          CASE
            WHEN t.meses_desde_ultima_visita IS NULL THEN 'NUEVO'
            WHEN t.es_recurrente = 1 THEN 'RECURRENTE'
            WHEN t.es_recuperacion = 1 THEN 'RECUPERACION'
            ELSE 'NUEVO'
          END as tipo_cliente
        `),
        'cl.nombre as cliente_nombre',
        'cl.doc_numero as cliente_documento'
      )
      .orderBy('c.fecha_calculo', 'desc')) as any[]

    const asesor = asesorId ? await AgenteCaptacion.find(asesorId) : null
    const convenio = convenioId ? await Convenio.find(convenioId) : null

    const detalle = rows.map((r) => ({
      placa: r.placa,
      fecha: r.fecha,
      asesor_nombre: r.asesor_nombre,
      estado: r.estado,
      monto_asesor: Number(r.monto_asesor) || 0,
      monto_convenio: Number(r.monto_convenio) || 0,
      total_comision: Number(r.total_comision) || 0,
      convenio_nombre: r.convenio_nombre ?? null,
      tipo_cliente: r.tipo_cliente ?? null,
      pagado_at: r.pagado_at ?? null,
      cliente_nombre: r.cliente_nombre ?? null,
      cliente_documento: r.cliente_documento ?? null,
    }))

    const totales = detalle.reduce(
      (acc, d) => ({
        total_asesor: acc.total_asesor + d.monto_asesor,
        total_convenio: acc.total_convenio + d.monto_convenio,
        total_comision: acc.total_comision + d.total_comision,
      }),
      { total_asesor: 0, total_convenio: 0, total_comision: 0 }
    )

    return {
      asesor_id: asesorId,
      asesor_nombre: asesor?.nombre ?? null,
      convenio_id: convenioId,
      convenio_nombre: convenio?.nombre ?? null,
      total_vehiculos: detalle.length,
      total_asesor: totales.total_asesor,
      total_convenio: totales.total_convenio,
      total_comision: totales.total_comision,
      detalle,
    }
  }

  /**
   * Construye las 3 secciones de desglose individual (Asesor Comercial,
   * Asesor Convenio, Convenio) sobre `comisiones`. Es la misma agregación
   * que usa reporteComisiones(), parametrizada para poder:
   *  - filtrar por tipoServicio (ej. 'RTM' para el modal de Liquidación),
   *    sin afectar a reporteComisiones() que sigue trayendo todos los
   *    servicios (no se le pasa este parámetro).
   *  - opcionalmente exponer los ids de comisión de cada fila
   *    (comision_ids / comision_ids_pagables), necesarios para poder
   *    seleccionar y pagar puntualmente desde el modal de Liquidación.
   *    reporteComisiones() no pide esto (incluirIds=false) para no crecer
   *    el payload de un reporte de solo lectura que ya se usa para exportar.
   */
  private async buildDesgloseComisiones(opts: {
    fechaInicio: string
    fechaFin: string
    estado: string | null
    tipoServicio?: string
    incluirIds?: boolean
  }) {
    const { fechaInicio, fechaFin, estado, tipoServicio, incluirIds } = opts

    const aplicarFiltrosComunes = (q: ReturnType<typeof Database.from>) => {
      q.where('c.es_config', false).whereRaw('DATE(c.fecha_calculo) BETWEEN ? AND ?', [
        fechaInicio,
        fechaFin,
      ])
      if (tipoServicio) q.where('c.tipo_servicio', tipoServicio)
      if (estado) q.where('c.estado', estado)
    }
    const idsSelect = incluirIds
      ? [
          Database.raw('GROUP_CONCAT(DISTINCT c.id) as comision_ids'),
          Database.raw(
            `GROUP_CONCAT(DISTINCT CASE WHEN c.estado IN ('PENDIENTE','APROBADA') THEN c.id END) as comision_ids_pagables`
          ),
          // Monto real a pagar de esta fila: solo la porción PENDIENTE/APROBADA,
          // NO el total_asesor/total_convenio de la fila (que incluye también
          // lo ya PAGADA/ANULADA). Mismo criterio que calcTotalItem() en el
          // frontend (monto_asesor + monto_convenio = monto).
          Database.raw(
            `SUM(CASE WHEN c.estado IN ('PENDIENTE','APROBADA') THEN c.monto ELSE 0 END) as monto_pagable`
          ),
        ]
      : []

    // ===== Asesor Comercial =====
    // sede: aplicarSede(qComerciales) antes de ejecutar (abajo)
    const qComerciales = Database.from('comisiones as c').join(
      'agentes_captacions as a',
      'a.id',
      'c.asesor_id'
    )
    aplicarFiltrosComunes(qComerciales)
    qComerciales.where('a.tipo', 'ASESOR_COMERCIAL')

    aplicarSede(qComerciales, 'c.sede_id')
    const comercialesRows = (await qComerciales
      .select('a.id as asesor_id', 'a.nombre as asesor_nombre')
      .select(Database.raw('GROUP_CONCAT(DISTINCT c.estado) as estados'))
      .select(...idsSelect)
      .count('* as cantidad_vehiculos')
      .sum('c.monto_asesor as total_asesor')
      .groupBy('a.id', 'a.nombre')
      .orderBy('total_asesor', 'desc')) as any[]

    const comerciales = comercialesRows.map((r) => ({
      asesor_id: Number(r.asesor_id),
      asesor_nombre: r.asesor_nombre,
      cantidad_vehiculos: Number(r.cantidad_vehiculos),
      total_asesor: Number(r.total_asesor) || 0,
      estados: String(r.estados ?? ''),
      ...(incluirIds
        ? {
            comision_ids: parseIdList(r.comision_ids),
            comision_ids_pagables: parseIdList(r.comision_ids_pagables),
            monto_pagable: Number(r.monto_pagable) || 0,
          }
        : {}),
    }))

    // ===== Asesor Convenio =====
    // sede: aplicarSede(qAsesoresConvenio) antes de ejecutar (abajo)
    const qAsesoresConvenio = Database.from('comisiones as c')
      .join('agentes_captacions as a', 'a.id', 'c.asesor_id')
      .leftJoin('convenios as conv', 'conv.id', 'c.convenio_id')
    aplicarFiltrosComunes(qAsesoresConvenio)
    qAsesoresConvenio.where('a.tipo', 'ASESOR_CONVENIO')

    aplicarSede(qAsesoresConvenio, 'c.sede_id')
    const asesoresConvenioRows = (await qAsesoresConvenio
      .select(
        'a.id as asesor_id',
        'a.nombre as asesor_nombre',
        'conv.nombre as convenio_nombre',
        'conv.doc_numero as convenio_doc_numero'
      )
      .select(Database.raw('GROUP_CONCAT(DISTINCT c.estado) as estados'))
      .select(...idsSelect)
      .count('* as cantidad_vehiculos')
      .sum('c.monto_asesor as total_asesor')
      .sum('c.monto_convenio as total_convenio')
      .sum('c.monto as total_comision')
      .groupBy('a.id', 'a.nombre', 'conv.id', 'conv.nombre', 'conv.doc_numero')
      .orderBy('total_comision', 'desc')) as any[]

    const asesoresConvenio = asesoresConvenioRows.map((r) => ({
      asesor_id: Number(r.asesor_id),
      asesor_nombre: r.asesor_nombre,
      convenio_nombre: r.convenio_nombre ?? null,
      convenio_doc_numero: r.convenio_doc_numero ?? null,
      cantidad_vehiculos: Number(r.cantidad_vehiculos),
      total_asesor: Number(r.total_asesor) || 0,
      total_convenio: Number(r.total_convenio) || 0,
      total_comision: Number(r.total_comision) || 0,
      estados: String(r.estados ?? ''),
      ...(incluirIds
        ? {
            comision_ids: parseIdList(r.comision_ids),
            comision_ids_pagables: parseIdList(r.comision_ids_pagables),
            monto_pagable: Number(r.monto_pagable) || 0,
          }
        : {}),
    }))

    // ===== Convenio (solo asesor comercial referenciando un convenio —
    // los asesores tipo ASESOR_CONVENIO ya están arriba, no se duplican) =====
    // sede: aplicarSede(qConvenios) antes de ejecutar (abajo)
    const qConvenios = Database.from('comisiones as c')
      .join('agentes_captacions as a', 'a.id', 'c.asesor_id')
      .join('convenios as conv', 'conv.id', 'c.convenio_id')
    aplicarFiltrosComunes(qConvenios)
    qConvenios.where('a.tipo', 'ASESOR_COMERCIAL')

    aplicarSede(qConvenios, 'c.sede_id')
    const conveniosRows = (await qConvenios
      .select(
        'conv.id as convenio_id',
        'conv.nombre as convenio_nombre',
        'conv.doc_numero as convenio_doc_numero',
        'conv.metodo_pago as convenio_metodo_pago',
        'a.nombre as asesor_comercial_nombre'
      )
      .select(Database.raw('GROUP_CONCAT(DISTINCT c.estado) as estados'))
      .select(...idsSelect)
      .count('* as cantidad_vehiculos')
      .sum('c.monto_convenio as total_convenio')
      .groupBy('conv.id', 'conv.nombre', 'conv.doc_numero', 'conv.metodo_pago', 'a.id', 'a.nombre')
      .orderBy('total_convenio', 'desc')) as any[]

    const convenios = conveniosRows.map((r) => ({
      convenio_id: Number(r.convenio_id),
      convenio_nombre: r.convenio_nombre,
      convenio_doc_numero: r.convenio_doc_numero ?? null,
      // Lista del "Listado PDF" (chips EFECTIVO / TRANSFERENCIA / OTROS).
      convenio_metodo_pago: r.convenio_metodo_pago ?? null,
      tipo_listado: tipoListadoDeMetodo(r.convenio_metodo_pago),
      asesor_comercial_nombre: r.asesor_comercial_nombre,
      cantidad_vehiculos: Number(r.cantidad_vehiculos),
      total_convenio: Number(r.total_convenio) || 0,
      estados: String(r.estados ?? ''),
      ...(incluirIds
        ? {
            comision_ids: parseIdList(r.comision_ids),
            comision_ids_pagables: parseIdList(r.comision_ids_pagables),
            monto_pagable: Number(r.monto_pagable) || 0,
          }
        : {}),
    }))

    return { comerciales, asesoresConvenio, convenios }
  }

  /**
   * GET /reportes-admin/liquidacion-rtm?fecha_inicio=&fecha_fin=
   * Modal de Liquidación RTM (ComisionesList.vue → botón "Liquidar"):
   * comisiones de tipo_servicio='RTM' únicamente, con:
   *  - resumen general del periodo,
   *  - desglose por canal de captación (captacion_dateos.canal: FACHADA,
   *    ASESOR_COMERCIAL, ASESOR_CONVENIO, TELE, REDES) con cantidad/monto/%,
   *  - las mismas 3 secciones individuales de reporteComisiones() pero
   *    filtradas a RTM y con los ids de comisión expuestos (comision_ids /
   *    comision_ids_pagables) para habilitar selección y pago puntual.
   */
  /**
   * Facturación REAL por canal de captación para turnos RTM confirmados en
   * un rango (facturacion_tickets, NO comisiones). A diferencia del
   * desglose de comisiones, esto SI incluye FACHADA/TELE/REDES: turnos sin
   * asesor comercial/convenio asociado no generan fila en `comisiones`
   * (monto $0 ahí), pero SI generaron dinero real cobrado al cliente en
   * facturacion_tickets. Mismo patrón/fuente que ingresosPorCanal(), acotado
   * a servicio_codigo='RTM'. El % es sobre el total facturado del propio
   * desglose (no sobre el resumen de comisiones, que es otra fuente).
   */
  /** Tickets RTM del período: los comparten el "por canal" y sus placas (resolvePlacasPorCanal). */
  private baseFacturacionRtmPorCanal(fechaInicio: string, fechaFin: string) {
    return joinCanalReporte(
      Database.from('facturacion_tickets as ft')
        .where((q) => aplicarSede(q, 'ft.sede_id'))
        .where('ft.estado', 'CONFIRMADA')
        .where('ft.servicio_codigo', 'RTM')
        .whereRaw('DATE(ft.created_at) BETWEEN ? AND ?', [fechaInicio, fechaFin])
    )
  }

  private async buildPorCanalFacturacionRtm(fechaInicio: string, fechaFin: string) {
    // Canal = "¿Cómo se enteró de nosotros?" del turno (canal_reporte_service).
    const rows = (await this.baseFacturacionRtmPorCanal(fechaInicio, fechaFin)
      .select(Database.raw(`${subgrupoCanalSql()} as grupo`))
      .count('* as cantidad')
      .sum('ft.total as monto')
      .groupByRaw(subgrupoCanalSql())) as any[]

    const totalMonto = rows.reduce((acc, r) => acc + (Number(r.monto) || 0), 0)

    type ML = { cantidad: number; monto: number; porcentaje: number }
    const porCanal = armarFilasCanal<ML>(
      new Map(
        rows.map((r) => [
          r.grupo,
          { cantidad: Number(r.cantidad), monto: Number(r.monto) || 0, porcentaje: 0 },
        ])
      ),
      () => ({ cantidad: 0, monto: 0, porcentaje: 0 }),
      sumarMetricas,
      (m) => ({
        ...m,
        porcentaje: totalMonto > 0 ? Number(((m.monto / totalMonto) * 100).toFixed(2)) : 0,
      }),
      'monto'
    )

    return { porCanal, totalMonto, avisoCanal: avisoCanal(fechaInicio) }
  }

  /** Cálculo compartido por liquidacionRtm() (JSON) y liquidacionRtmExcel() (.xlsx). */
  private async computeLiquidacionRtmData(fechaInicio: string, fechaFin: string) {
    // ===== Resumen general (solo RTM, basado en comisiones — sin cambios) =====
    const resumenRows = (await Database.from('comisiones')
      .where((q) => aplicarSede(q, 'comisiones.sede_id'))
      .where('es_config', false)
      .where('tipo_servicio', 'RTM')
      .whereRaw('DATE(fecha_calculo) BETWEEN ? AND ?', [fechaInicio, fechaFin])
      .count('* as cantidad')
      .sum('monto as monto')
      .first()) as any

    const totalComisiones = Number(resumenRows?.cantidad) || 0
    const totalMonto = Number(resumenRows?.monto) || 0

    // ===== Por canal de captación (facturación real, incluye FACHADA/TELE/REDES) =====
    const { porCanal, avisoCanal: avisoPorCanal } = await this.buildPorCanalFacturacionRtm(
      fechaInicio,
      fechaFin
    )

    // ===== Descuentos aplicados (reusa la agregación ya existente para
    // ReporteDescuentos.vue — mismo alcance RTM+período, no se duplica) =====
    const { por_tipo: descuentos } = await this.computeDescuentosPorTipo(fechaInicio, fechaFin)

    // ===== 3 secciones individuales, filtradas a RTM, con ids =====
    const { comerciales, asesoresConvenio, convenios } = await this.buildDesgloseComisiones({
      fechaInicio,
      fechaFin,
      estado: null,
      tipoServicio: 'RTM',
      incluirIds: true,
    })
    // Cada fila de Convenios dice si su convenio es una fila del "Listado PDF"
    // (filasListadoConvenios: sin ANULADA y con valor > 0) y, si no, la causa:
    // así chips, casillas y contador del front cuentan lo mismo que el PDF.
    const conveniosConListado = marcarEnListado(
      convenios,
      await filasListadoConvenios(fechaInicio, fechaFin)
    )

    return {
      fecha_inicio: fechaInicio,
      fecha_fin: fechaFin,
      resumen: { total_comisiones: totalComisiones, total_monto: totalMonto },
      aviso_canal: avisoPorCanal,
      por_canal: porCanal,
      descuentos,
      comerciales,
      asesores_convenio: asesoresConvenio,
      convenios: conveniosConListado,
    }
  }

  public async liquidacionRtm({ request, response }: HttpContext) {
    const { fechaInicio, fechaFin, error } = parseRangoFechas(request)
    if (error) return response.badRequest({ message: error })
    return await this.computeLiquidacionRtmData(fechaInicio, fechaFin)
  }

  /** GET /reportes-admin/liquidacion-rtm/excel?fecha_inicio=&fecha_fin= */
  public async liquidacionRtmExcel({ request, response }: HttpContext) {
    const { fechaInicio, fechaFin, error } = parseRangoFechas(request)
    if (error) return response.badRequest({ message: error })

    const data = await this.computeLiquidacionRtmData(fechaInicio, fechaFin)
    const buffer = await this.buildLiquidacionWorkbookBuffer(data, 'Total generado RTM en el período')

    const fileName = `Liquidacion_RTM_${fechaInicio}_${fechaFin}.xlsx`
    response.header(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    )
    response.header('Content-Disposition', `attachment; filename="${fileName}"`)
    return response.send(buffer)
  }

  /**
   * Placas detrás de un set de comisiones (drill-down de las secciones
   * Comerciales / Asesores Convenio / Convenios del modal Liquidación RTM).
   * Reusa el mismo join que ya usa resumenPorAsesor() para su filtro de
   * placa: comisiones -> captacion_dateos -> turnos_rtms (consumido_turno_id).
   *
   * Incluye la clasificación de negocio de la placa (Nuevo/Recurrente/
   * Recuperación, con convenio, continuidad) a partir de columnas YA
   * persistidas en turnos_rtms — no de reglaAplicada, que solo existe para
   * comisiones posteriores a esa migración y dejaría sin clasificar todo
   * el histórico. `escenario` replica exactamente la misma derivación que
   * ya usa facturacion_tickets_controller.ts (esClienteNuevo/escenario)
   * para no duplicar la regla con una lógica distinta.
   */
  private async resolvePlacasPorComisionIds(ids: number[]) {
    if (!ids.length) return []
    const rows = (await Database.from('comisiones as c')
      .join('captacion_dateos as cd', 'cd.id', 'c.captacion_dateo_id')
      .join('turnos_rtms as t', 't.id', 'cd.consumido_turno_id')
      .leftJoin('agentes_captacions as a', 'a.id', 'c.asesor_id')
      .leftJoin('convenios as conv', 'conv.id', 'c.convenio_id')
      .where((q) => aplicarSede(q, 'c.sede_id'))
      .whereIn('c.id', ids)
      .select(
        'c.id as comision_id',
        't.placa',
        'c.tipo_vehiculo',
        'c.estado',
        'c.fecha_calculo',
        'c.monto',
        'c.monto_asesor',
        'c.monto_convenio',
        'c.convenio_id',
        't.es_recurrente',
        't.es_recuperacion',
        't.estado_continuidad',
        'a.nombre as asesor_nombre',
        'conv.nombre as convenio_nombre',
        'conv.doc_numero as convenio_doc_numero',
        'conv.metodo_pago',
        'conv.numero_metodo_pago',
        'c.es_avance',
        'c.descuento_codigo_aplicado',
        'c.descuento_observacion_caja',
        // 🆕 Consecutivo del descuento: subconsulta escalar al ticket (no duplica filas)
        Database.raw(`${sqlConsecutivoDescuentoDelTurno('t.id')} as consecutivo_descuento`)
      )
      .orderBy('t.placa', 'asc')) as any[]

    return rows.map((r) => {
      const esRecurrente = Boolean(r.es_recurrente)
      const esRecuperacion = Boolean(r.es_recuperacion)
      const esNuevo = !esRecurrente && !esRecuperacion
      const escenario: 'NUEVO' | 'RECURRENTE' | 'RECUPERACION' = esNuevo
        ? 'NUEVO'
        : esRecurrente
          ? 'RECURRENTE'
          : 'RECUPERACION'
      return {
        comision_id: Number(r.comision_id),
        placa: r.placa,
        tipo_vehiculo: r.tipo_vehiculo,
        estado: r.estado,
        fecha_calculo: r.fecha_calculo,
        monto: Number(r.monto) || 0,
        monto_asesor: Number(r.monto_asesor) || 0,
        monto_convenio: Number(r.monto_convenio) || 0,
        escenario,
        con_convenio: r.convenio_id != null,
        estado_continuidad: r.estado_continuidad ?? null,
        asesor_nombre: r.asesor_nombre ?? null,
        convenio_nombre: r.convenio_nombre ?? null,
        convenio_doc_numero: r.convenio_doc_numero ?? null,
        metodo_pago: r.metodo_pago ?? null,
        numero_metodo_pago: r.numero_metodo_pago ?? null,
        es_avance: Boolean(r.es_avance),
        descuento_codigo_aplicado: r.descuento_codigo_aplicado ?? null,
        descuento_observacion_caja: r.descuento_observacion_caja ?? null,
        consecutivo_descuento: r.consecutivo_descuento ?? null,
      }
    })
  }

  /**
   * Placas detrás de un canal de captación en un rango (drill-down de la
   * tabla "Por canal de captación"). A diferencia de las 3 secciones de
   * comisiones, esta sale directo de facturacion_tickets (que ya trae
   * `placa` en la propia fila, sin join) — misma fuente/filtros que
   * buildPorCanalFacturacionRtm(), incluyendo el bucket de NULL -> FACHADA.
   */
  private async resolvePlacasPorCanal(canal: string, fechaInicio: string, fechaFin: string) {
    // Misma base y canal que buildPorCanalFacturacionRtm: suma lo mismo que su fila.
    const query = whereCanalReporte(this.baseFacturacionRtmPorCanal(fechaInicio, fechaFin), canal)

    const rows = (await query
      .select(
        'ft.id as ticket_id',
        'ft.placa',
        'ft.tipo_vehiculo',
        'ft.fecha_pago',
        'ft.total',
        'ft.agente_comercial_nombre',
        'ft.asesor_convenio_nombre',
        'ft.convenio_nombre'
      )
      .orderBy('ft.placa', 'asc')) as any[]

    return rows.map((r) => ({
      ticket_id: Number(r.ticket_id),
      placa: r.placa,
      tipo_vehiculo: r.tipo_vehiculo,
      fecha_pago: r.fecha_pago,
      monto: Number(r.total) || 0,
      agente_comercial_nombre: r.agente_comercial_nombre ?? null,
      asesor_convenio_nombre: r.asesor_convenio_nombre ?? null,
      convenio_nombre: r.convenio_nombre ?? null,
    }))
  }

  /**
   * Placas detrás de un tipo de descuento en un rango (drill-down de la
   * sección "Descuentos aplicados"), cruzadas con la comisión real que le
   * correspondió a esa placa — el objetivo no es solo listar dónde se
   * aplicó el descuento, sino poder verificar cuánto se pagó de comisión y
   * por qué (regla_aplicada), ya que el tipo de descuento cambia el cálculo
   * (ver comision_calculo_service.ts).
   *
   * Une facturacion_tickets -> comisiones por el mismo captacion_dateo_id
   * (ft.dateo_id = c.captacion_dateo_id) — no hace falta pasar por
   * turnos_rtms para la placa, ft.placa ya la trae directo.
   *
   * El LEFT JOIN excluye c.estado='ANULADA' a propósito: store() permite
   * crear una comisión de reemplazo para el mismo dateo si la anterior
   * quedó anulada, así que sin este filtro un dateo con anulada+reemplazo
   * activa duplicaría la fila de esa placa. hubo_comision_anulada (EXISTS
   * aparte, sin ese filtro) es la señal para distinguir "nunca hubo
   * comisión" de "hubo una comisión pero quedó anulada sin reemplazo" —
   * son casos de negocio distintos que el frontend muestra diferente.
   */
  private async resolvePlacasPorDescuento(codigo: string, fechaInicio: string, fechaFin: string) {
    const rows = (await Database.from('facturacion_tickets as ft')
      .join('descuentos as d', 'd.id', 'ft.descuento_id')
      .leftJoin('comisiones as c', (join) => {
        join
          .on('c.captacion_dateo_id', '=', 'ft.dateo_id')
          .andOnVal('c.es_config', false)
          .andOnVal('c.estado', '!=', 'ANULADA')
      })
      .where((q) => aplicarSede(q, 'ft.sede_id'))
      .where('ft.estado', 'CONFIRMADA')
      .where('ft.servicio_codigo', 'RTM')
      .where('d.codigo', codigo)
      .where('ft.descuento_monto_aplicado', '>', 0)
      .whereRaw('DATE(ft.created_at) BETWEEN ? AND ?', [fechaInicio, fechaFin])
      .select(
        'ft.id as ticket_id',
        'ft.placa',
        'ft.tipo_vehiculo',
        'ft.fecha_pago',
        'ft.descuento_monto_aplicado as monto_descuento',
        'ft.consecutivo_descuento',
        'c.id as comision_id',
        'c.estado as comision_estado',
        'c.monto_asesor',
        'c.monto_convenio',
        'c.regla_aplicada',
        // Denormalizados en facturacion_tickets desde la captación (mismo
        // origen que "Por canal") — a diferencia del convenio_nombre que
        // antes salía de comisiones->convenios, estos quedan disponibles
        // aun cuando tiene_comision=false (sin comisión, o anulada sin
        // reemplazo), que es justamente el caso que esta sección resalta
        // con los chips "Sin comisión asociada"/"Comisión anulada".
        'ft.agente_comercial_nombre',
        'ft.asesor_convenio_nombre',
        'ft.convenio_nombre',
        // sede: correlacionada con el ticket (ya filtrado por sede)
        Database.raw( // sede: EXISTS correlacionado con el ticket ya filtrado por sede
          `EXISTS (
            SELECT 1 FROM comisiones c2
            WHERE c2.captacion_dateo_id = ft.dateo_id
              AND c2.es_config = false
              AND c2.estado = 'ANULADA'
          ) as hubo_comision_anulada`
        )
      )
      .orderBy('ft.placa', 'asc')) as any[]

    return rows.map((r) => {
      const tieneComision = r.comision_id != null
      return {
        ticket_id: Number(r.ticket_id),
        placa: r.placa,
        tipo_vehiculo: r.tipo_vehiculo,
        fecha_pago: r.fecha_pago,
        monto_descuento: Number(r.monto_descuento) || 0,
        consecutivo_descuento: r.consecutivo_descuento ?? null,
        tiene_comision: tieneComision,
        hubo_comision_anulada: Boolean(Number(r.hubo_comision_anulada)),
        comision_estado: tieneComision ? r.comision_estado : null,
        monto_asesor: tieneComision ? Number(r.monto_asesor) || 0 : null,
        monto_convenio: tieneComision ? Number(r.monto_convenio) || 0 : null,
        regla_aplicada: tieneComision ? (r.regla_aplicada ?? null) : null,
        agente_comercial_nombre: r.agente_comercial_nombre ?? null,
        asesor_convenio_nombre: r.asesor_convenio_nombre ?? null,
        // convenio_nombre sale de ft (captación), NO de la comisión
        // resultante: en el caso raro de una comisión reasignada
        // manualmente a otro asesor/convenio (edición manual en
        // comisiones_controller.ts), pueden no coincidir. Decisión
        // aceptada, no un bug — ver discusión en el commit que agregó esto.
        convenio_nombre: r.convenio_nombre ?? null,
      }
    })
  }

  /**
   * GET /reportes-admin/liquidacion-rtm/detalle-placas?comision_ids=1,2,3
   * Drill-down lazy (se llama solo al expandir una fila en el modal) para
   * Comerciales / Asesores Convenio / Convenios.
   */
  public async liquidacionRtmDetallePlacas({ request, response }: HttpContext) {
    const ids = parseIdList(request.input('comision_ids'))
    if (!ids.length) {
      return response.badRequest({ message: 'comision_ids es requerido' })
    }
    const placas = await this.resolvePlacasPorComisionIds(ids)
    return { placas }
  }

  /**
   * GET /reportes-admin/liquidacion-rtm/detalle-placas-canal?canal=&fecha_inicio=&fecha_fin=
   * Drill-down lazy para la tabla "Por canal de captación".
   */
  public async liquidacionRtmDetallePlacasCanal({ request, response }: HttpContext) {
    const canal = String(request.input('canal') ?? '').trim()
    if (!canal) return response.badRequest({ message: 'canal es requerido' })
    const { fechaInicio, fechaFin, error } = parseRangoFechas(request)
    if (error) return response.badRequest({ message: error })

    const placas = await this.resolvePlacasPorCanal(canal, fechaInicio, fechaFin)
    return { placas }
  }

  /**
   * GET /reportes-admin/liquidacion-rtm/detalle-placas-descuento?codigo=&fecha_inicio=&fecha_fin=
   * Drill-down lazy para la sección "Descuentos aplicados".
   */
  public async liquidacionRtmDetallePlacasDescuento({ request, response }: HttpContext) {
    const codigo = String(request.input('codigo') ?? '').trim()
    if (!codigo) return response.badRequest({ message: 'codigo es requerido' })
    const { fechaInicio, fechaFin, error } = parseRangoFechas(request)
    if (error) return response.badRequest({ message: error })

    const placas = await this.resolvePlacasPorDescuento(codigo, fechaInicio, fechaFin)
    return { placas }
  }

  /**
   * Busca una placa dentro del período activo del modal Liquidación RTM y
   * devuelve en qué sección(es) aparece — el buscador del modal (frontend)
   * solo dispara esto cuando la búsqueda por nombre/canal en memoria no
   * encontró nada. Devuelve CLAVES de negocio (asesor_id/convenio_id/canal/
   * codigo), no índices de array: los índices dependen del orden con que
   * el frontend ya cargó `liquidacion.value.data`, y esta es una query
   * aparte — devolver un índice sería frágil si algún día difiere el orden.
   *
   * Una misma placa puede aparecer en varias secciones a la vez: si el
   * asesor es ASESOR_COMERCIAL con convenio, esa comisión aparece tanto en
   * "Comerciales" (agrupado solo por asesor) como en "Convenios" (agrupado
   * por convenio+asesor) — mismo comportamiento dual que ya tienen esas 2
   * tablas hoy (buildDesgloseComisiones), replicado acá para que el
   * buscador encuentre la placa en ambas si corresponde.
   */
  private async buscarPlacaEnLiquidacion(placa: string, fechaInicio: string, fechaFin: string) {
    const placaNorm = placa.replace(/[\s-]/g, '').toUpperCase()
    const matches: Record<string, unknown>[] = []

    const filasComisiones = (await Database.from('comisiones as c')
      .join('captacion_dateos as cd', 'cd.id', 'c.captacion_dateo_id')
      .join('turnos_rtms as t', 't.id', 'cd.consumido_turno_id')
      .leftJoin('agentes_captacions as a', 'a.id', 'c.asesor_id')
      .where((q) => aplicarSede(q, 'c.sede_id'))
      .where('c.es_config', false)
      .where('c.tipo_servicio', 'RTM')
      .whereRaw('DATE(c.fecha_calculo) BETWEEN ? AND ?', [fechaInicio, fechaFin])
      .whereRaw("REPLACE(REPLACE(UPPER(t.placa), '-', ''), ' ', '') = ?", [placaNorm])
      .select('c.asesor_id', 'c.convenio_id', 'a.tipo as asesor_tipo')
      .distinct()) as any[]

    for (const r of filasComisiones) {
      if (!r.asesor_id) continue
      if (r.asesor_tipo === 'ASESOR_CONVENIO') {
        matches.push({ seccion: 'asesoresConvenio', asesor_id: Number(r.asesor_id) })
      } else if (r.asesor_tipo === 'ASESOR_COMERCIAL') {
        matches.push({ seccion: 'comerciales', asesor_id: Number(r.asesor_id) })
        if (r.convenio_id != null) {
          matches.push({ seccion: 'convenios', convenio_id: Number(r.convenio_id) })
        }
      }
    }

    // Fila del "por canal" donde está la placa (subcanal en el caso de Asesor).
    const filasCanal = (await this.baseFacturacionRtmPorCanal(fechaInicio, fechaFin)
      .whereRaw("REPLACE(REPLACE(UPPER(ft.placa), '-', ''), ' ', '') = ?", [placaNorm])
      .select(Database.raw(`${subgrupoCanalSql()} as canal`))
      .distinct()) as any[]
    for (const r of filasCanal) {
      matches.push({ seccion: 'canal', canal: r.canal })
      if (r.canal === COMERCIAL_POR_CONVENIO) {
        matches.push({ seccion: 'canal', canal: 'ASESOR_COMERCIAL' })
      }
    }

    const filasDescuento = (await Database.from('facturacion_tickets as ft')
      .where((q) => aplicarSede(q, 'ft.sede_id'))
      .join('descuentos as d', 'd.id', 'ft.descuento_id')
      .where('ft.estado', 'CONFIRMADA')
      .where('ft.servicio_codigo', 'RTM')
      .where('ft.descuento_monto_aplicado', '>', 0)
      .whereRaw('DATE(ft.created_at) BETWEEN ? AND ?', [fechaInicio, fechaFin])
      .whereRaw("REPLACE(REPLACE(UPPER(ft.placa), '-', ''), ' ', '') = ?", [placaNorm])
      .select('d.codigo')
      .distinct()) as any[]
    for (const r of filasDescuento) {
      matches.push({ seccion: 'descuentos', codigo: r.codigo })
    }

    return matches
  }

  /**
   * GET /reportes-admin/liquidacion-rtm/buscar-placa?placa=&fecha_inicio=&fecha_fin=
   * Buscador del modal Liquidación RTM (fallback cuando la búsqueda en
   * memoria por nombre/canal no encuentra nada).
   */
  public async liquidacionRtmBuscarPlaca({ request, response }: HttpContext) {
    const placa = String(request.input('placa') ?? '').trim()
    if (!placa) return response.badRequest({ message: 'placa es requerido' })
    const { fechaInicio, fechaFin, error } = parseRangoFechas(request)
    if (error) return response.badRequest({ message: error })

    const matches = await this.buscarPlacaEnLiquidacion(placa, fechaInicio, fechaFin)
    return { matches }
  }

  /**
   * Excel de placas exportadas del modal Liquidación RTM (botón "Exportar
   * placas seleccionadas", transversal a las 4 tablas). Una sola hoja,
   * agrupada en 2 niveles: encabezado grande por SECCIÓN (solo las que
   * traigan grupos), y dentro un bloque por grupo/ítem (encabezado +
   * columnas + placas + subtotal) — solo una fila de TOTAL GENERAL al
   * final de todo el archivo, sumando los subtotales de todas las
   * secciones incluidas.
   */
  private async buildPlacasExportWorkbookBuffer(params: {
    fechaInicio: string
    fechaFin: string
    secciones: {
      seccion: 'canal' | 'comerciales' | 'asesores_convenio' | 'convenios' | 'descuentos'
      titulo: string
      grupos: { nombre: string; placas: any[] }[]
    }[]
  }) {
    const { fechaInicio, fechaFin, secciones } = params

    // Columnas de cada placa — deliberadamente cortas (7-8 cols, no 12-14):
    // Placa/Vehículo/Estado/Fecha + Medio de pago + Descuento (cada uno
    // resumido en UNA columna) + Valor a pagar. "Tipo de asesor" y "Reporta"
    // se quitaron: el primero es constante en toda la sección (cada tabla ya
    // está filtrada a un solo tipo de asesor, no aporta nada fila a fila);
    // "Reporta" resultó ser un campo de ruteo interno inconsistente (94% de
    // los valores reales son solo "ASS2 <nombre>"/"ASS3 <nombre>", ya
    // redundante con el asesor que mostramos, con una cola de excepciones
    // administrativas sueltas) — no se re-agrega sin que negocio lo pida.
    // "Clasificación" (escenario) explica la rama de cálculo en las 3 tablas
    // (comision_calculo_service.ts: escenario decide toda la rama en Caso 1
    // y Caso 3, y decide si se consulta continuidad en Caso 2). "Continuidad"
    // solo aplica a Asesores Convenio (Caso 2) — Caso 3/Convenios nunca la
    // usa. Ambas quedan vacías ("—") con frecuencia por el bug de
    // persistencia ya conocido en captacion_dateos_controller.ts (no se
    // guarda estado_continuidad en la ruta de self-dateo/re-dateo) — no es
    // un bug nuevo de esta pantalla.
    const ESCENARIO_LABELS: Record<string, string> = {
      NUEVO: 'Nuevo directo',
      RECURRENTE: 'Recurrente',
      RECUPERACION: 'Recuperación',
    }
    const CONTINUIDAD_LABELS: Record<string, string> = {
      CONTINUA: 'Continúa',
      ROTA: 'Rota',
      SIN_EVIDENCIA: 'Sin evidencia',
    }
    const clasificacion = (p: any): string => ESCENARIO_LABELS[p.escenario] ?? '—'
    const continuidad = (p: any): string => (p.estado_continuidad ? CONTINUIDAD_LABELS[p.estado_continuidad] ?? '—' : '—')

    const COLUMNAS: Record<string, string[]> = {
      canal: ['Placa', 'Vehículo', 'Fecha pago', 'Monto'],
      // "Convenio" SÍ va en las filas de placa de Comerciales (a diferencia
      // de Convenios/Asesores Convenio, donde el convenio ya está fijo por
      // el grupo) — cada placa de un comercial puede tener un convenio
      // distinto o ninguno, varía fila a fila. "Medio de pago" se quitó de
      // Comerciales: pertenece al convenio, y la mayoría de placas de un
      // comercial no tienen convenio — quedaba vacía casi siempre (ruido).
      // Si se necesita el medio de pago de un convenio puntual, se consulta
      // en la tabla Convenios, donde siempre aplica.
      comerciales: ['Placa', 'Vehículo', 'Estado', 'Fecha', 'Clasificación', 'Convenio', 'Descuento', 'Valor a pagar'],
      // Asesor y convenio son montos distintos — fusionarlos perdería
      // información real, a diferencia de Método de pago/Cuenta que sí eran
      // el mismo dato partido en 2 columnas.
      asesores_convenio: [
        'Placa', 'Vehículo', 'Estado', 'Fecha', 'Clasificación', 'Continuidad', 'Medio de pago', 'Descuento',
        'Valor a pagar (asesor)', 'Valor a pagar (convenio)',
      ],
      convenios: ['Placa', 'Vehículo', 'Estado', 'Fecha', 'Clasificación', 'Medio de pago', 'Descuento', 'Valor a pagar'],
      // "Consecutivo del descuento" va al final para no mover la columna de
      // dinero del subtotal (ANCHO_MONTO.descuentos = 5).
      descuentos: [
        'Placa', 'Vehículo', 'Convenio', 'Fecha', 'Monto descuento', 'Comisión asesor', 'Comisión convenio', 'Regla aplicada',
        'Consecutivo del descuento',
      ],
    }
    // Posición (1-indexada) de la columna de dinero usada para el subtotal
    // de cada grupo (asesores_convenio tiene 2 — cada una con su propio
    // subtotal, ver más abajo).
    const ANCHO_MONTO: Record<string, number> = {
      canal: 4,
      comerciales: 8,
      asesores_convenio: 9, // (col 10 = convenio, se maneja aparte)
      convenios: 8,
      descuentos: 5,
    }
    const MONEY_FMT = '$#,##0'

    // "Medio de pago" — Método de pago + Cuenta/Nequi fusionados en un solo
    // texto ("EFECTIVO" o "TRANSFERENCIA — NEQUI 3217296280"), ya que son el
    // mismo dato partido en 2 columnas separadas sin necesidad.
    // 23 de 464 convenios con TRANSFERENCIA (5%) tienen numero_metodo_pago
    // sucio en BD — texto como "AVANCE"/"DESCUENTOS AUTOS"/"NO APLICA" en
    // vez de un número de cuenta real (confirmado contra datos reales, no
    // es un bug de esta query). Un número de cuenta/Nequi real siempre
    // trae 5+ dígitos seguidos — si no los tiene, se muestra el texto tal
    // cual (es la señal que negocio necesita para limpiar ese convenio),
    // pero con un formato que deja claro que NO es un número de cuenta.
    const pareceNumeroDeCuenta = (v: string): boolean => /\d{5,}/.test(v)
    const medioPago = (p: any): string => {
      if (!p.metodo_pago) return '—'
      if (p.metodo_pago === 'EFECTIVO') return 'EFECTIVO'
      if (!p.numero_metodo_pago) return p.metodo_pago
      return pareceNumeroDeCuenta(p.numero_metodo_pago)
        ? `${p.metodo_pago} — ${p.numero_metodo_pago}`
        : `${p.metodo_pago} (dato: ${p.numero_metodo_pago})`
    }
    // "Descuento" — Avance + Código descuento + Tipo (inferido) fusionados
    // en una sola respuesta a "¿tuvo descuento, y cuál?". El origen
    // dateo/caja sigue siendo una inferencia (no existe un campo que lo
    // confirme — ver resolvePlacasPorComisionIds), por eso sigue entre
    // paréntesis junto al código en vez de ser su propia columna.
    // 🆕 El consecutivo del descuento (del ticket) va en la misma celda, sin
    // columna propia: así no se corren las columnas de dinero del subtotal.
    const conConsecutivo = (texto: string, p: any): string =>
      `${texto} · Consecutivo: ${p.consecutivo_descuento ?? '—'}`
    const descripcionDescuento = (p: any): string => {
      if (p.es_avance) return conConsecutivo('Avance', p)
      if (!p.descuento_codigo_aplicado) return 'No'
      return conConsecutivo(
        p.descuento_observacion_caja
          ? `Aplicado en caja (${p.descuento_codigo_aplicado})`
          : `Informativo (${p.descuento_codigo_aplicado})`,
        p
      )
    }

    // Las fechas de la BD llegan en UTC (driver mysql2 las da como Date o
    // string "YYYY-MM-DD HH:mm:ss" ya en UTC) — hay que forzar la zona de
    // Bogotá (UTC-5, sin horario de verano), no solo formatear con la zona
    // del server, que puede no ser Colombia.
    const formatFechaBogota = (raw: unknown): string => {
      if (!raw) return '—'
      const dt = raw instanceof Date ? DateTime.fromJSDate(raw, { zone: 'utc' }) : DateTime.fromSQL(String(raw), { zone: 'utc' })
      const enBogota = dt.isValid ? dt.setZone('America/Bogota') : DateTime.fromISO(String(raw)).setZone('America/Bogota')
      return enBogota.isValid ? enBogota.toFormat('dd/MM/yyyy hh:mm a').toLowerCase() : String(raw)
    }

    const filaValores = (seccion: string, p: any): (string | number)[] => {
      if (seccion === 'canal') return [p.placa ?? '—', p.tipo_vehiculo ?? '—', formatFechaBogota(p.fecha_pago), p.monto]
      if (seccion === 'comerciales')
        return [
          p.placa ?? '—', p.tipo_vehiculo ?? '—', p.estado, formatFechaBogota(p.fecha_calculo),
          clasificacion(p),
          p.con_convenio ? (p.convenio_nombre ?? '—') : '—',
          descripcionDescuento(p),
          p.monto_asesor,
        ]
      if (seccion === 'convenios')
        return [
          p.placa ?? '—', p.tipo_vehiculo ?? '—', p.estado, formatFechaBogota(p.fecha_calculo),
          clasificacion(p),
          medioPago(p), descripcionDescuento(p),
          p.monto_convenio,
        ]
      if (seccion === 'descuentos') {
        const sinComision = p.hubo_comision_anulada ? 'Comisión anulada, sin reemplazo' : 'Sin comisión asociada'
        return [
          p.placa ?? '—',
          p.tipo_vehiculo ?? '—',
          p.convenio_nombre ?? '—',
          formatFechaBogota(p.fecha_pago),
          p.monto_descuento,
          p.tiene_comision ? p.monto_asesor : sinComision,
          p.tiene_comision ? p.monto_convenio : '',
          p.tiene_comision ? (p.regla_aplicada ?? 'Sin detalle disponible, comisión anterior a esta funcionalidad') : '',
          p.consecutivo_descuento ?? '—',
        ]
      }
      // asesores_convenio
      return [
        p.placa ?? '—', p.tipo_vehiculo ?? '—', p.estado, formatFechaBogota(p.fecha_calculo),
        clasificacion(p), continuidad(p),
        medioPago(p), descripcionDescuento(p),
        p.monto_asesor, p.monto_convenio,
      ]
    }
    const totalFila = (seccion: string, p: any): number => {
      if (seccion === 'canal') return p.monto
      if (seccion === 'comerciales') return p.monto_asesor
      if (seccion === 'convenios') return p.monto_convenio
      if (seccion === 'descuentos') return p.monto_descuento
      return p.monto_asesor + p.monto_convenio
    }

    // Tabla RESUMEN del grupo (asesor/convenio) — mismas columnas que ya se
    // ven en pantalla para ese acordeón (ver <thead> correspondiente en
    // ComisionesList.vue), en celdas separadas de verdad (sin merge, sin
    // texto concatenado) — es una tabla propia, distinta de la tabla de
    // detalle de placas de abajo, tal como en pantalla son 2 tablas
    // visualmente separadas (fila del acordeón + detalle expandido).
    // Calculada sobre las placas YA RESUELTAS para exportar (no reenviada
    // desde el frontend), así el número siempre cuadra con lo listado debajo.
    // "Cédula convenio" va justo después de "Convenio" (sale de
    // conv.doc_numero por c.convenio_id — ver formatearCedulaConvenio).
    const COLUMNAS_RESUMEN: Record<string, string[]> = {
      comerciales: ['Asesor', 'Turnos', 'Monto', 'Estados'],
      asesores_convenio: [
        'Asesor',
        'Convenio',
        'Cédula convenio',
        'Turnos',
        'Monto asesor',
        'Monto convenio',
        'Estados',
      ],
      convenios: [
        'Convenio',
        'Cédula convenio',
        'Asesor comercial',
        'Turnos',
        'Monto convenio',
        'Estados',
      ],
    }
    // Columna(s) 1-indexada(s) de dinero dentro de la fila RESUMEN, por sección.
    const COL_MONTO_RESUMEN: Record<string, number[]> = {
      comerciales: [3],
      asesores_convenio: [5, 6],
      convenios: [5],
    }
    // Columna 1-indexada de la cédula en la fila RESUMEN (se fuerza a texto).
    const COL_CEDULA_RESUMEN: Record<string, number> = {
      asesores_convenio: 3,
      convenios: 2,
    }
    // Sin placas o sin convenio en la comisión ⇒ no hay convenio del que dar cédula.
    const cedulaGrupo = (placas: any[]): string =>
      placas[0]?.con_convenio ? formatearCedulaConvenio(placas[0].convenio_doc_numero) : '—'
    const filaResumenValores = (seccion: string, grupo: { nombre: string; placas: any[] }): (string | number)[] => {
      const placas = grupo.placas
      const n = placas.length
      const estados = [...new Set(placas.map((p: any) => p.estado))].join(', ') || '—'
      if (seccion === 'comerciales') {
        const monto = placas.reduce((s: number, p: any) => s + (Number(p.monto_asesor) || 0), 0)
        return [grupo.nombre, n, monto, estados]
      }
      if (seccion === 'asesores_convenio') {
        const montoAsesor = placas.reduce((s: number, p: any) => s + (Number(p.monto_asesor) || 0), 0)
        const montoConvenio = placas.reduce((s: number, p: any) => s + (Number(p.monto_convenio) || 0), 0)
        return [
          grupo.nombre,
          placas[0]?.convenio_nombre ?? '—',
          cedulaGrupo(placas),
          n,
          montoAsesor,
          montoConvenio,
          estados,
        ]
      }
      if (seccion === 'convenios') {
        const monto = placas.reduce((s: number, p: any) => s + (Number(p.monto_convenio) || 0), 0)
        return [
          grupo.nombre,
          cedulaGrupo(placas),
          placas[0]?.asesor_nombre ?? '—',
          n,
          monto,
          estados,
        ]
      }
      return [grupo.nombre]
    }

    const workbook = new ExcelJS.Workbook()
    const ws = workbook.addWorksheet('Placas exportadas')
    // Máximo 10 columnas (asesores_convenio). Columna A más ancha porque
    // ahí caen tanto "Placa" (corto) como las etiquetas de subtotal
    // ("Subtotal: <nombre> — N placas", que pueden ser largas) — con la
    // celda de al lado real y vacía (sin '' que la bloquee, ver más abajo)
    // el texto de todas formas se desborda visualmente si hace falta, pero
    // un ancho base decente evita que se vea recortado en la mayoría de
    // los casos. idx5 (Convenio/Continuidad/Medio de pago según sección) e
    // idx6 (Descuento/Medio de pago) llevan texto libre más largo.
    const ANCHOS_ESPECIALES: Record<number, number> = { 0: 32, 5: 28, 6: 26 }
    ws.columns = Array.from({ length: 10 }, (_, idx) => ({ width: ANCHOS_ESPECIALES[idx] ?? 16 }))

    ws.addRow([`Liquidación RTM — Placas exportadas (${fechaInicio} a ${fechaFin})`]).font = {
      bold: true,
      size: 13,
    }
    ws.addRow([])

    let totalGeneral = 0
    let totalPlacas = 0
    for (const { seccion, titulo, grupos } of secciones) {
      if (!grupos.length) continue

      const filaSeccion = ws.addRow([titulo])
      filaSeccion.font = { bold: true, size: 12 }
      filaSeccion.eachCell((cell) => {
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE0E0E0' } }
      })

      const columnas = COLUMNAS[seccion]
      const colMonto = ANCHO_MONTO[seccion]
      const columnasResumen = COLUMNAS_RESUMEN[seccion]
      const colMontoResumen = COL_MONTO_RESUMEN[seccion] ?? []

      // Header de la tabla RESUMEN (grupo) — UNA sola vez por sección, antes
      // del primer grupo (canal/descuentos no tienen tabla resumen propia,
      // van directo a la tabla de detalle con su fila de grupo simple de
      // siempre). El header de la tabla DETALLE (placas) se imprime más
      // abajo, también una sola vez, justo antes de las placas del primer
      // grupo — así quedan las 2 tablas visualmente separadas, cada una
      // con su propio header, sin repetirse por cada grupo.
      if (columnasResumen) {
        ws.addRow(columnasResumen).font = { bold: true }
      }

      let primerGrupo = true
      for (const grupo of grupos) {
        if (columnasResumen) {
          // Fila de grupo — SUS PROPIAS columnas (Asesor/Convenio/Turnos/
          // Monto/Estados, según sección), en celdas separadas reales — no
          // las columnas de la placa (no le corresponden semánticamente) y
          // sin merge ni texto concatenado.
          const filaResumen = ws.addRow(filaResumenValores(seccion, grupo))
          filaResumen.font = { bold: true }
          for (let col = 1; col <= columnasResumen.length; col++) {
            filaResumen.getCell(col).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF2F2F2' } }
          }
          for (const col of colMontoResumen) filaResumen.getCell(col).numFmt = MONEY_FMT
          if (COL_CEDULA_RESUMEN[seccion])
            filaResumen.getCell(COL_CEDULA_RESUMEN[seccion]).numFmt = '@'
        } else {
          // canal / descuentos: sin tabla resumen propia (fuera de alcance
          // de este rediseño) — fila de grupo simple, como siempre.
          const filaGrupo = ws.addRow([grupo.nombre])
          filaGrupo.font = { bold: true }
          filaGrupo.eachCell((cell) => {
            cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF2F2F2' } }
          })
        }

        if (primerGrupo) {
          ws.addRow(columnas).font = { bold: true }
          primerGrupo = false
        }

        let subtotal = 0
        let subtotalAsesor = 0
        let subtotalConvenio = 0
        for (const p of grupo.placas) {
          const fila = ws.addRow(filaValores(seccion, p))
          if (seccion === 'asesores_convenio') {
            fila.getCell(9).numFmt = MONEY_FMT
            fila.getCell(10).numFmt = MONEY_FMT
            subtotalAsesor += Number(p.monto_asesor) || 0
            subtotalConvenio += Number(p.monto_convenio) || 0
          } else {
            fila.getCell(colMonto).numFmt = MONEY_FMT
          }
          subtotal += totalFila(seccion, p)
        }
        // "Total placas: N" y "Total: $X" — número real con numFmt, la
        // etiqueta va en la celda de al lado (no concatenada en el mismo
        // valor), para que el monto siga siendo sumable/usable en fórmulas.
        const nPlacas = grupo.placas.length
        const filaSubtotal = ws.addRow(['Total placas:', nPlacas])
        filaSubtotal.font = { bold: true }
        if (seccion === 'asesores_convenio') {
          filaSubtotal.getCell(8).value = 'Total:'
          filaSubtotal.getCell(9).value = subtotalAsesor
          filaSubtotal.getCell(9).numFmt = MONEY_FMT
          filaSubtotal.getCell(10).value = subtotalConvenio
          filaSubtotal.getCell(10).numFmt = MONEY_FMT
        } else {
          filaSubtotal.getCell(colMonto - 1).value = 'Total:'
          filaSubtotal.getCell(colMonto).value = subtotal
          filaSubtotal.getCell(colMonto).numFmt = MONEY_FMT
        }
        totalGeneral += subtotal
        totalPlacas += nPlacas
      }
      ws.addRow([])
    }

    // Fila resumen final, independiente de en qué columna cae el dinero de
    // cada sección — va en columnas fijas al inicio de la fila, con ambos
    // números explícitos y etiquetados (total de placas de TODAS las
    // secciones/grupos incluidas en el export, no solo dinero).
    const filaTotal = ws.addRow(['TOTAL GENERAL EXPORTADO:', totalGeneral, 'Total placas:', totalPlacas])
    filaTotal.font = { bold: true }
    filaTotal.getCell(2).numFmt = MONEY_FMT
    filaTotal.eachCell((cell) => {
      cell.border = { top: { style: 'thin' } }
    })

    return await workbook.xlsx.writeBuffer()
  }

  /**
   * POST /reportes-admin/liquidacion-rtm/exportar-placas
   * body: {
   *   fecha_inicio, fecha_fin,
   *   secciones: {
   *     canal?: [{ nombre, canal }],
   *     descuentos?: [{ nombre, codigo }],
   *     comerciales?: [{ nombre, comision_ids }],
   *     asesoresConvenio?: [{ nombre, comision_ids }],
   *     convenios?: [{ nombre, comision_ids }],
   *   }
   * }
   * Transversal a las 4 tablas del modal — cualquier clave de `secciones`
   * puede venir vacía/ausente si el usuario no seleccionó nada ahí; solo
   * las que sí traen grupos aparecen en el Excel. Siempre resuelve placas
   * frescas del servidor (no depende de qué haya expandido el usuario).
   */
  public async liquidacionRtmExportarPlacas({ request, response }: HttpContext) {
    const {
      fecha_inicio: fechaInicio,
      fecha_fin: fechaFin,
      secciones,
    } = request.only(['fecha_inicio', 'fecha_fin', 'secciones'])

    if (!fechaInicio || !fechaFin) {
      return response.badRequest({ message: 'fecha_inicio y fecha_fin son requeridos' })
    }
    if (!secciones || typeof secciones !== 'object') {
      return response.badRequest({ message: 'secciones es requerido' })
    }

    const parseIds = (raw: unknown): number[] =>
      Array.isArray(raw)
        ? raw.map((id: unknown) => Number(id)).filter((id: number) => Number.isFinite(id))
        : []

    const DEFS: {
      key: string
      seccion: 'canal' | 'comerciales' | 'asesores_convenio' | 'convenios' | 'descuentos'
      titulo: string
    }[] = [
      { key: 'canal', seccion: 'canal', titulo: 'POR CANAL DE CAPTACIÓN' },
      { key: 'descuentos', seccion: 'descuentos', titulo: 'DESCUENTOS APLICADOS' },
      { key: 'comerciales', seccion: 'comerciales', titulo: 'ASESORES COMERCIALES' },
      { key: 'asesoresConvenio', seccion: 'asesores_convenio', titulo: 'ASESORES CONVENIO' },
      { key: 'convenios', seccion: 'convenios', titulo: 'CONVENIOS' },
    ]

    const seccionesResueltas: {
      seccion: 'canal' | 'comerciales' | 'asesores_convenio' | 'convenios' | 'descuentos'
      titulo: string
      grupos: { nombre: string; placas: any[] }[]
    }[] = []

    let totalGrupos = 0
    for (const def of DEFS) {
      const gruposRaw = (secciones as Record<string, any>)[def.key]
      if (!Array.isArray(gruposRaw) || gruposRaw.length === 0) {
        seccionesResueltas.push({ seccion: def.seccion, titulo: def.titulo, grupos: [] })
        continue
      }
      const grupos: { nombre: string; placas: any[] }[] = []
      for (const g of gruposRaw) {
        const nombre = String(g?.nombre ?? '—')
        let placas: any[]
        if (def.seccion === 'canal') {
          placas = await this.resolvePlacasPorCanal(String(g?.canal ?? ''), fechaInicio, fechaFin)
        } else if (def.seccion === 'descuentos') {
          placas = await this.resolvePlacasPorDescuento(String(g?.codigo ?? ''), fechaInicio, fechaFin)
        } else {
          placas = await this.resolvePlacasPorComisionIds(parseIds(g?.comision_ids))
        }
        grupos.push({ nombre, placas })
      }
      totalGrupos += grupos.length
      seccionesResueltas.push({ seccion: def.seccion, titulo: def.titulo, grupos })
    }

    if (totalGrupos === 0) {
      return response.badRequest({ message: 'No hay ningún ítem seleccionado para exportar' })
    }

    const buffer = await this.buildPlacasExportWorkbookBuffer({
      fechaInicio,
      fechaFin,
      secciones: seccionesResueltas,
    })

    const fileName = `Liquidacion_Placas_${fechaInicio.replace(/-/g, '')}_a_${fechaFin.replace(/-/g, '')}.xlsx`
    response.header(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    )
    response.header('Content-Disposition', `attachment; filename="${fileName}"`)
    return response.send(buffer)
  }

  /**
   * GET /reportes-admin/historial-liquidaciones?page=&per_page=&fecha_inicio=&fecha_fin=
   * Lista paginada de eventos de liquidación (cabecera de cada pago
   * ejecutado, desde cualquiera de los 3 orígenes). El filtro de fecha
   * opcional aplica sobre la fecha en que se ejecutó el pago (created_at),
   * no sobre el período cubierto por las comisiones pagadas.
   */
  public async historialLiquidaciones({ request }: HttpContext) {
    const page = Math.max(1, Number(request.input('page', 1)) || 1)
    const perPage = Math.min(100, Math.max(1, Number(request.input('per_page', 20)) || 20))
    const fechaInicio = request.input('fecha_inicio') as string | undefined
    const fechaFin = request.input('fecha_fin') as string | undefined

    const query = Liquidacion.query().preload('usuario').orderBy('created_at', 'desc')

    if (fechaInicio && fechaFin) {
      query.whereRaw('DATE(created_at) BETWEEN ? AND ?', [fechaInicio, fechaFin])
    }

    const paginated = await query.paginate(page, perPage)
    const meta = paginated.getMeta()
    const data = paginated.all().map((l) => ({
      id: l.id,
      fecha_evento: l.createdAt.toISODate(),
      fecha_inicio: l.fechaInicio.toISODate(),
      fecha_fin: l.fechaFin.toISODate(),
      tipo_origen: l.tipoOrigen,
      tipo_periodo: l.tipoPeriodo,
      monto_total: Number(l.montoTotal),
      cantidad_comisiones: l.cantidadComisiones,
      usuario: l.usuario ? `${l.usuario.nombres} ${l.usuario.apellidos}`.trim() : null,
    }))

    return {
      data,
      total: meta.total,
      page: meta.currentPage,
      perPage: meta.perPage,
    }
  }

  /**
   * GET /reportes-admin/historial-liquidaciones/:id
   * Detalle de comisiones incluidas en un evento de liquidación puntual
   * (para la fila expandible del historial).
   */
  public async historialLiquidacionDetalle({ params, response }: HttpContext) {
    const liquidacion = await Liquidacion.query()
      .where('id', params.id)
      .preload('usuario')
      .first()
    if (!liquidacion) return response.notFound({ message: 'Liquidación no encontrada' })

    // sede: la liquidación ya se leyó con el mixin (404 si es de otra sede)
    const detalle = (await Database.from('liquidacion_detalle as ld')
      .join('comisiones as c', 'c.id', 'ld.comision_id')
      .leftJoin('agentes_captacions as a', 'a.id', 'c.asesor_id') // sede: liquidación leída con el mixin (404 si es de otra sede)
      .leftJoin('convenios as conv', 'conv.id', 'c.convenio_id') // sede: liquidación leída con el mixin (404 si es de otra sede)
      .where('ld.liquidacion_id', params.id)
      .select(
        'c.id as comision_id',
        'c.tipo_vehiculo',
        'c.fecha_calculo',
        'c.estado',
        'a.nombre as asesor_nombre',
        'conv.nombre as convenio_nombre',
        'ld.monto'
      )
      .orderBy('c.fecha_calculo', 'asc')) as any[]

    return {
      liquidacion: {
        id: liquidacion.id,
        fecha_evento: liquidacion.createdAt.toISODate(),
        fecha_inicio: liquidacion.fechaInicio.toISODate(),
        fecha_fin: liquidacion.fechaFin.toISODate(),
        tipo_origen: liquidacion.tipoOrigen,
        tipo_periodo: liquidacion.tipoPeriodo,
        monto_total: Number(liquidacion.montoTotal),
        cantidad_comisiones: liquidacion.cantidadComisiones,
        usuario: liquidacion.usuario
          ? `${liquidacion.usuario.nombres} ${liquidacion.usuario.apellidos}`.trim()
          : null,
      },
      detalle: detalle.map((d) => ({
        comision_id: Number(d.comision_id),
        tipo_vehiculo: d.tipo_vehiculo,
        fecha_calculo: d.fecha_calculo,
        estado: d.estado,
        asesor_nombre: d.asesor_nombre ?? null,
        convenio_nombre: d.convenio_nombre ?? null,
        monto: Number(d.monto) || 0,
      })),
    }
  }

  /**
   * GET /reportes-admin/historial-liquidaciones/excel?fecha_inicio=&fecha_fin=
   * Exporta TODOS los eventos que cumplan el filtro (sin paginar — a
   * diferencia de historialLiquidaciones(), que sí pagina para la tabla en
   * pantalla).
   */
  public async historialLiquidacionesExcel({ request, response }: HttpContext) {
    const fechaInicio = request.input('fecha_inicio') as string | undefined
    const fechaFin = request.input('fecha_fin') as string | undefined

    const query = Liquidacion.query().preload('usuario').orderBy('created_at', 'desc')
    if (fechaInicio && fechaFin) {
      query.whereRaw('DATE(created_at) BETWEEN ? AND ?', [fechaInicio, fechaFin])
    }
    const rows = await query

    const ORIGEN_LABELS: Record<string, string> = {
      MODAL_LIQUIDAR: 'Modal Liquidar',
      TABLA_GENERAL: 'Tabla general',
      PANEL_ASESOR: 'Panel por asesor',
    }

    const workbook = new ExcelJS.Workbook()
    const ws = workbook.addWorksheet('Historial de Liquidaciones')
    ws.columns = [{ width: 14 }, { width: 18 }, { width: 12 }, { width: 16 }, { width: 22 }, { width: 26 }]
    ws.addRow(['Fecha', 'Origen', 'Periodo', 'Monto total', 'Cantidad de comisiones', 'Usuario']).font = {
      bold: true,
    }

    rows.forEach((l) => {
      ws.addRow([
        l.createdAt.toISODate() ?? '',
        ORIGEN_LABELS[l.tipoOrigen] ?? l.tipoOrigen,
        l.tipoPeriodo ?? '—',
        Number(l.montoTotal),
        l.cantidadComisiones,
        l.usuario ? `${l.usuario.nombres} ${l.usuario.apellidos}`.trim() : '—',
      ])
    })

    const buffer = await workbook.xlsx.writeBuffer()
    const fileName = `Historial_Liquidaciones_${DateTime.now().toISODate()}.xlsx`
    response.header(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    )
    response.header('Content-Disposition', `attachment; filename="${fileName}"`)
    return response.send(buffer)
  }

  /**
   * GET /reportes-admin/trazabilidad-rtm?fecha_inicio=&fecha_fin=
   * Trazabilidad histórica agregada, SOLO sobre comisiones RTM en estado
   * PAGADA (no pendiente/aprobada), para rangos largos (3-5 meses, año en
   * curso, o manual). Reutiliza buildDesgloseComisiones con estado fijo
   * en 'PAGADA' — mismas 3 secciones que el modal de Liquidación RTM.
   */
  /** Cálculo compartido por trazabilidadRtm() (JSON) y trazabilidadRtmExcel() (.xlsx). */
  private async computeTrazabilidadRtmData(fechaInicio: string, fechaFin: string) {
    const resumenRow = (await Database.from('comisiones')
      .where((q) => aplicarSede(q, 'comisiones.sede_id'))
      .where('es_config', false)
      .where('tipo_servicio', 'RTM')
      .where('estado', 'PAGADA')
      .whereRaw('DATE(fecha_calculo) BETWEEN ? AND ?', [fechaInicio, fechaFin])
      .count('* as cantidad')
      .sum('monto as monto')
      .first()) as any

    const { comerciales, asesoresConvenio, convenios } = await this.buildDesgloseComisiones({
      fechaInicio,
      fechaFin,
      estado: 'PAGADA',
      tipoServicio: 'RTM',
      incluirIds: false,
    })

    // Por canal de captación: facturación REAL generada (facturacion_tickets),
    // SIN filtrar por estado de comisión — a diferencia de las 3 secciones de
    // arriba, que sí filtran solo lo PAGADA. Por eso el frontend lo etiqueta
    // como "generado" en vez de "pagado".
    const { porCanal, avisoCanal: avisoPorCanal } = await this.buildPorCanalFacturacionRtm(
      fechaInicio,
      fechaFin
    )

    return {
      fecha_inicio: fechaInicio,
      fecha_fin: fechaFin,
      resumen: {
        total_comisiones: Number(resumenRow?.cantidad) || 0,
        total_monto: Number(resumenRow?.monto) || 0,
      },
      aviso_canal: avisoPorCanal,
      por_canal: porCanal,
      comerciales,
      asesores_convenio: asesoresConvenio,
      convenios,
    }
  }

  public async trazabilidadRtm({ request, response }: HttpContext) {
    const { fechaInicio, fechaFin, error } = parseRangoFechas(request)
    if (error) return response.badRequest({ message: error })
    return await this.computeTrazabilidadRtmData(fechaInicio, fechaFin)
  }

  /** GET /reportes-admin/trazabilidad-rtm/excel?fecha_inicio=&fecha_fin= */
  public async trazabilidadRtmExcel({ request, response }: HttpContext) {
    const { fechaInicio, fechaFin, error } = parseRangoFechas(request)
    if (error) return response.badRequest({ message: error })

    const data = await this.computeTrazabilidadRtmData(fechaInicio, fechaFin)
    const buffer = await this.buildLiquidacionWorkbookBuffer(data, 'Total pagado RTM en el rango')

    const fileName = `Trazabilidad_RTM_${fechaInicio}_${fechaFin}.xlsx`
    response.header(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    )
    response.header('Content-Disposition', `attachment; filename="${fileName}"`)
    return response.send(buffer)
  }

  /**
   * Excel de una sola hoja con las secciones apiladas (título, resumen, por
   * canal, y las 3 secciones de comisiones), compartido por liquidacionRtm y
   * trazabilidadRtm — mismo layout que ya usan ambas vistas en pantalla.
   * Usa exceljs (ya instalado y usado en turnos_rtms_controller.ts) porque a
   * diferencia de 'xlsx' (SheetJS community, usado en el frontend), sí
   * soporta escribir negrita real en las celdas.
   */
  private async buildLiquidacionWorkbookBuffer(
    data: {
      fecha_inicio: string
      fecha_fin: string
      resumen: { total_comisiones: number; total_monto: number }
      aviso_canal: { aplica: boolean; mensaje: string | null }
      por_canal: {
        canal: string
        nombre: string
        es_subcanal: boolean
        es_informativa: boolean
        cantidad: number
        monto: number
        porcentaje?: number | null
        porcentaje_sobre_asesor_comercial?: number
      }[]
      comerciales: { asesor_nombre: string; cantidad_vehiculos: number; total_asesor: number; estados: string }[]
      asesores_convenio: {
        asesor_nombre: string
        convenio_nombre: string | null
        convenio_doc_numero: string | null
        cantidad_vehiculos: number
        total_asesor: number
        total_convenio: number
        estados: string
      }[]
      convenios: {
        convenio_nombre: string
        convenio_doc_numero: string | null
        asesor_comercial_nombre: string
        cantidad_vehiculos: number
        total_convenio: number
        estados: string
      }[]
    },
    tituloTotal: string
  ) {
    const workbook = new ExcelJS.Workbook()
    const ws = workbook.addWorksheet('Liquidación RTM')
    ws.columns = [
      { width: 34 },
      { width: 26 },
      { width: 16 },
      { width: 16 },
      { width: 16 },
      { width: 26 },
      { width: 26 },
    ]

    const seccion = (titulo: string) => {
      ws.addRow([titulo]).font = { bold: true }
    }
    const encabezadoFila = (valores: (string | number)[]) => {
      ws.addRow(valores).font = { bold: true }
    }

    ws.addRow([`Liquidación RTM — ${data.fecha_inicio} a ${data.fecha_fin}`]).font = { bold: true, size: 13 }
    ws.addRow([])

    seccion('Resumen general')
    ws.addRow([tituloTotal, data.resumen.total_monto])
    ws.addRow(['Cantidad de comisiones', data.resumen.total_comisiones])
    ws.addRow([])

    seccion('Por canal de captación')
    encabezadoFila(['Canal', 'Turnos', 'Monto', '%'])
    if (data.aviso_canal.aplica && data.aviso_canal.mensaje) {
      ws.addRow([`Aviso: ${data.aviso_canal.mensaje}`]).font = {
        italic: true,
        color: { argb: 'FFB45309' },
      }
    }
    data.por_canal.forEach((c) => {
      if (c.es_informativa) {
        // Ya está dentro de Asesor comercial: no suma. % sobre Asesor comercial.
        const row = ws.addRow([
          `        ${c.nombre} (informativa, no suma)`,
          c.cantidad,
          c.monto,
          `— (${c.porcentaje_sobre_asesor_comercial ?? 0}% de Asesor comercial)`,
        ])
        row.font = { italic: true, color: { argb: 'FF666666' } }
        return
      }
      ws.addRow([c.es_subcanal ? `    · ${c.nombre}` : c.nombre, c.cantidad, c.monto, c.porcentaje])
    })
    ws.addRow([])

    seccion('Asesores Comerciales')
    encabezadoFila(['Asesor', 'Turnos', 'Monto', 'Estados'])
    data.comerciales.forEach((r) => ws.addRow([r.asesor_nombre, r.cantidad_vehiculos, r.total_asesor, r.estados]))
    ws.addRow([])

    seccion('Asesores Convenio')
    // "Cédula convenio" justo después de "Convenio", como texto (numFmt '@').
    encabezadoFila([
      'Asesor',
      'Convenio',
      'Cédula convenio',
      'Turnos',
      'Monto asesor',
      'Monto convenio',
      'Estados',
    ])
    data.asesores_convenio.forEach((r) => {
      const fila = ws.addRow([
        r.asesor_nombre,
        r.convenio_nombre ?? '—',
        r.convenio_nombre ? formatearCedulaConvenio(r.convenio_doc_numero) : '—',
        r.cantidad_vehiculos,
        r.total_asesor,
        r.total_convenio,
        r.estados,
      ])
      fila.getCell(3).numFmt = '@'
    })
    ws.addRow([])

    seccion('Convenios')
    encabezadoFila([
      'Convenio',
      'Cédula convenio',
      'Asesor comercial',
      'Turnos',
      'Monto convenio',
      'Estados',
    ])
    data.convenios.forEach((r) => {
      const fila = ws.addRow([
        r.convenio_nombre,
        formatearCedulaConvenio(r.convenio_doc_numero),
        r.asesor_comercial_nombre,
        r.cantidad_vehiculos,
        r.total_convenio,
        r.estados,
      ])
      fila.getCell(2).numFmt = '@'
    })

    return await workbook.xlsx.writeBuffer()
  }

  /* ======================== META MENSUAL ======================== */

  private parseMesAnio(request: HttpContext['request']): {
    mes: number
    anio: number
    error?: string
  } {
    const now = DateTime.now()
    const mes = Number(request.input('mes', now.month))
    const anio = Number(request.input('anio', now.year))

    if (!Number.isInteger(mes) || mes < 1 || mes > 12) {
      return { mes: 0, anio: 0, error: 'mes inválido (1-12)' }
    }
    if (!Number.isInteger(anio) || anio < 2000 || anio > 2100) {
      return { mes: 0, anio: 0, error: 'anio inválido' }
    }
    return { mes, anio }
  }

  /**
   * GET /reportes-admin/meta-mensual/config?mes=&anio=
   * Config del mes consultado (default: mes/año actual). Crea la fila con
   * metas en 0 si aún no existe (mismo patrón que las config singleton).
   */
  public async metaMensualConfigGet({ request, response }: HttpContext) {
    const { mes, anio, error } = this.parseMesAnio(request)
    if (error) return response.badRequest({ message: error })

    const config = await obtenerOCrearConfigMensual(mes, anio)

    return response.ok({
      mes: config.mes,
      anio: config.anio,
      meta_livianos: config.metaLivianos,
      meta_motos: config.metaMotos,
      meta_total: config.metaLivianos + config.metaMotos,
      pct_crecimiento_referencia: Number(config.pctCrecimientoReferencia),
    })
  }

  /**
   * POST /reportes-admin/meta-mensual/config
   * body: { mes, anio, meta_livianos, meta_motos, pct_crecimiento_referencia }
   * Upsert por (mes, anio) — crea o actualiza la fila de ese mes.
   */
  public async metaMensualConfigUpsert({ request, response }: HttpContext) {
    sedeParaEscritura() // "todas" no escribe (400)
    const payload = request.only([
      'mes',
      'anio',
      'meta_livianos',
      'meta_motos',
      'pct_crecimiento_referencia',
    ])

    const mes = Number(payload.mes)
    const anio = Number(payload.anio)
    if (!Number.isInteger(mes) || mes < 1 || mes > 12) {
      return response.badRequest({ message: 'mes inválido (1-12)' })
    }
    if (!Number.isInteger(anio) || anio < 2000 || anio > 2100) {
      return response.badRequest({ message: 'anio inválido' })
    }

    const metaLivianos = Math.max(0, Math.trunc(Number(payload.meta_livianos) || 0))
    const metaMotos = Math.max(0, Math.trunc(Number(payload.meta_motos) || 0))
    const pctCrecimientoReferencia = Number(payload.pct_crecimiento_referencia) || 0

    let config = await ConfiguracionMetaMensual.query()
      .where('mes', mes)
      .where('anio', anio)
      .first()

    if (!config) {
      config = new ConfiguracionMetaMensual()
      config.mes = mes
      config.anio = anio
    }
    config.metaLivianos = metaLivianos
    config.metaMotos = metaMotos
    config.pctCrecimientoReferencia = pctCrecimientoReferencia
    await config.save()

    return response.ok({
      mes: config.mes,
      anio: config.anio,
      meta_livianos: config.metaLivianos,
      meta_motos: config.metaMotos,
      meta_total: config.metaLivianos + config.metaMotos,
      pct_crecimiento_referencia: Number(config.pctCrecimientoReferencia),
    })
  }

  /**
   * GET /reportes-admin/meta-mensual/resumen?mes=&anio=
   * KPIs (Total General, Livianos, Motos, Proyección de cierre) + semáforo
   * general y por pestaña.
   *
   * Semáforos — regla no especificada por negocio, asunción documentada:
   *   - "meta" usa avance acumulado / meta total (cuánto se lleva vs falta,
   *     tal como se muestra en la pestaña Meta).
   *   - "diario" y "semanal" usan el RITMO: avance acumulado / meta
   *     prorateada a la fecha (avance vs. donde deberíamos ir hoy si el
   *     ritmo fuera lineal) — así no marcan rojo todo el mes por defecto.
   *   - "general" y "proyectado" usan la proyección de cierre completa vs.
   *     la meta del mes.
   */
  public async metaMensualResumen({ request, response }: HttpContext) {
    const { mes, anio, error } = this.parseMesAnio(request)
    if (error) return response.badRequest({ message: error })

    const config = await obtenerOCrearConfigMensual(mes, anio)
    const metaLivianos = config.metaLivianos
    const metaMotos = config.metaMotos
    const metaTotal = metaLivianos + metaMotos

    const { dias, fuente } = await obtenerConteoDiarioConFallback(mes, anio)

    const now = DateTime.now()
    const esMesActual = mes === now.month && anio === now.year
    const diasDelMes = DateTime.fromObject({ year: anio, month: mes }).daysInMonth as number
    const diasTranscurridos = esMesActual ? now.day : diasDelMes
    const diasElapsed = dias.slice(0, Math.min(diasTranscurridos, dias.length))

    const avanceLivianos = diasElapsed.reduce((acc, d) => acc + d.livianos, 0)
    const avanceMotos = diasElapsed.reduce((acc, d) => acc + d.motos, 0)
    const avanceTotal = avanceLivianos + avanceMotos

    const promedioDiarioLivianos = diasTranscurridos > 0 ? avanceLivianos / diasTranscurridos : 0
    const promedioDiarioMotos = diasTranscurridos > 0 ? avanceMotos / diasTranscurridos : 0
    const proyeccionLivianos = Math.round(promedioDiarioLivianos * diasDelMes)
    const proyeccionMotos = Math.round(promedioDiarioMotos * diasDelMes)
    const proyeccionTotal = proyeccionLivianos + proyeccionMotos

    const pctProyeccionTotal = calcularPct(proyeccionTotal, metaTotal)
    const metaTotalProrateada = metaTotal * (diasTranscurridos / Math.max(1, diasDelMes))
    const pctRitmo = calcularPct(avanceTotal, Math.round(metaTotalProrateada))

    return response.ok({
      mes,
      anio,
      fuente_datos: fuente,
      dias_transcurridos: diasTranscurridos,
      dias_del_mes: diasDelMes,
      kpis: {
        total_general: {
          meta: metaTotal,
          avance: avanceTotal,
          pct_avance: calcularPct(avanceTotal, metaTotal),
          proyeccion_cierre: proyeccionTotal,
          pct_proyeccion: pctProyeccionTotal,
        },
        livianos: {
          meta: metaLivianos,
          avance: avanceLivianos,
          pct_avance: calcularPct(avanceLivianos, metaLivianos),
          proyeccion_cierre: proyeccionLivianos,
          pct_proyeccion: calcularPct(proyeccionLivianos, metaLivianos),
        },
        motos: {
          meta: metaMotos,
          avance: avanceMotos,
          pct_avance: calcularPct(avanceMotos, metaMotos),
          proyeccion_cierre: proyeccionMotos,
          pct_proyeccion: calcularPct(proyeccionMotos, metaMotos),
        },
      },
      semaforo: {
        general: calcularSemaforo(pctProyeccionTotal),
        diario: calcularSemaforo(pctRitmo),
        semanal: calcularSemaforo(pctRitmo),
        meta: calcularSemaforo(calcularPct(avanceTotal, metaTotal)),
        proyectado: calcularSemaforo(pctProyeccionTotal),
      },
    })
  }

  /**
   * GET /reportes-admin/meta-mensual/diario?mes=&anio=
   * Día a día del mes consultado: cantidad, acumulado, % vs meta, y
   * diferencia contra el mismo día del año anterior (real u histórico).
   */
  public async metaMensualDiario({ request, response }: HttpContext) {
    const { mes, anio, error } = this.parseMesAnio(request)
    if (error) return response.badRequest({ message: error })

    const config = await configMetaMes(mes, anio, false)
    const metaTotal = config ? config.metaLivianos + config.metaMotos : 0

    const { dias, fuente } = await obtenerConteoDiarioConFallback(mes, anio)
    const { dias: diasAnioAnterior, fuente: fuenteAnioAnterior } =
      await obtenerConteoDiarioConFallback(mes, anio - 1)

    const mapaAnioAnterior = new Map(diasAnioAnterior.map((d) => [d.fecha.slice(8, 10), d]))

    let acumuladoLivianos = 0
    let acumuladoMotos = 0

    const detalle = dias.map((d) => {
      acumuladoLivianos += d.livianos
      acumuladoMotos += d.motos
      const acumuladoTotal = acumuladoLivianos + acumuladoMotos

      const diaNum = d.fecha.slice(8, 10)
      const diaAnioAnterior = mapaAnioAnterior.get(diaNum)
      const totalAnioAnterior = diaAnioAnterior ? diaAnioAnterior.total : null

      return {
        fecha: d.fecha,
        livianos: d.livianos,
        motos: d.motos,
        total: d.total,
        acumulado_livianos: acumuladoLivianos,
        acumulado_motos: acumuladoMotos,
        acumulado_total: acumuladoTotal,
        pct_vs_meta: calcularPct(acumuladoTotal, metaTotal),
        total_anio_anterior: totalAnioAnterior,
        diferencia_vs_anio_anterior: totalAnioAnterior === null ? null : d.total - totalAnioAnterior,
      }
    })

    return response.ok({
      mes,
      anio,
      fuente_datos: fuente,
      fuente_datos_anio_anterior: fuenteAnioAnterior,
      meta_total: metaTotal,
      dias: detalle,
    })
  }

  /**
   * GET /reportes-admin/meta-mensual/semanal?mes=&anio=
   * Agrupa el mes en semanas sábado→viernes. Cada semana se compara
   * contra la meta TOTAL del mes (sin prorratear entre semanas), tanto
   * para livianos como para motos — igual que el Excel de referencia.
   * Las semanas que cruzan el límite del mes solo suman los días que
   * caen dentro del mes consultado.
   */
  public async metaMensualSemanal({ request, response }: HttpContext) {
    const { mes, anio, error } = this.parseMesAnio(request)
    if (error) return response.badRequest({ message: error })

    const config = await configMetaMes(mes, anio, false)
    const metaLivianos = config?.metaLivianos ?? 0
    const metaMotos = config?.metaMotos ?? 0

    const { dias, fuente } = await obtenerConteoDiarioConFallback(mes, anio)

    const semanasMap = new Map<
      string,
      { inicio: string; fin: string; livianos: number; motos: number; total: number }
    >()

    for (const d of dias) {
      const fechaDt = DateTime.fromISO(d.fecha)
      const { inicio, fin } = semanaSabadoViernes(fechaDt)
      const key = inicio.toISODate() as string
      if (!semanasMap.has(key)) {
        semanasMap.set(key, {
          inicio: key,
          fin: fin.toISODate() as string,
          livianos: 0,
          motos: 0,
          total: 0,
        })
      }
      const semana = semanasMap.get(key)!
      semana.livianos += d.livianos
      semana.motos += d.motos
      semana.total += d.total
    }

    const semanas = Array.from(semanasMap.values())
      .sort((a, b) => a.inicio.localeCompare(b.inicio))
      .map((s) => ({
        ...s,
        pct_livianos: calcularPct(s.livianos, metaLivianos),
        pct_motos: calcularPct(s.motos, metaMotos),
      }))

    return response.ok({
      mes,
      anio,
      fuente_datos: fuente,
      meta_livianos: metaLivianos,
      meta_motos: metaMotos,
      meta_total: metaLivianos + metaMotos,
      semanas,
    })
  }

  /**
   * GET /reportes-admin/meta-mensual/proyectado?mes=&anio=
   * Promedio diario acumulado y proyección de cierre, día a día, solo
   * para los días ya transcurridos del mes (no incluye días futuros del
   * mes en curso, para no diluir el promedio con ceros que aún no
   * ocurrieron).
   */
  public async metaMensualProyectado({ request, response }: HttpContext) {
    const { mes, anio, error } = this.parseMesAnio(request)
    if (error) return response.badRequest({ message: error })

    const config = await configMetaMes(mes, anio, false)
    const metaLivianos = config?.metaLivianos ?? 0
    const metaMotos = config?.metaMotos ?? 0
    const metaTotal = metaLivianos + metaMotos

    const { dias, fuente } = await obtenerConteoDiarioConFallback(mes, anio)

    const now = DateTime.now()
    const esMesActual = mes === now.month && anio === now.year
    const diasDelMes = DateTime.fromObject({ year: anio, month: mes }).daysInMonth as number
    const diasTranscurridos = esMesActual ? now.day : diasDelMes
    const diasElapsed = dias.slice(0, Math.min(diasTranscurridos, dias.length))

    let acumuladoLivianos = 0
    let acumuladoMotos = 0

    const detalle = diasElapsed.map((d, idx) => {
      acumuladoLivianos += d.livianos
      acumuladoMotos += d.motos
      const n = idx + 1

      const promedioDiarioLivianos = acumuladoLivianos / n
      const promedioDiarioMotos = acumuladoMotos / n
      const proyeccionLivianos = Math.round(promedioDiarioLivianos * diasDelMes)
      const proyeccionMotos = Math.round(promedioDiarioMotos * diasDelMes)

      return {
        fecha: d.fecha,
        acumulado_livianos: acumuladoLivianos,
        acumulado_motos: acumuladoMotos,
        promedio_diario_livianos: Math.round(promedioDiarioLivianos * 100) / 100,
        promedio_diario_motos: Math.round(promedioDiarioMotos * 100) / 100,
        proyeccion_cierre_livianos: proyeccionLivianos,
        proyeccion_cierre_motos: proyeccionMotos,
        proyeccion_cierre_total: proyeccionLivianos + proyeccionMotos,
      }
    })

    const ultimo = detalle[detalle.length - 1] ?? null

    return response.ok({
      mes,
      anio,
      fuente_datos: fuente,
      dias_transcurridos: diasTranscurridos,
      dias_del_mes: diasDelMes,
      meta_livianos: metaLivianos,
      meta_motos: metaMotos,
      meta_total: metaTotal,
      resumen: ultimo
        ? {
            promedio_diario_livianos: ultimo.promedio_diario_livianos,
            promedio_diario_motos: ultimo.promedio_diario_motos,
            proyeccion_cierre_livianos: ultimo.proyeccion_cierre_livianos,
            proyeccion_cierre_motos: ultimo.proyeccion_cierre_motos,
            proyeccion_cierre_total: ultimo.proyeccion_cierre_total,
            pct_proyeccion_total: calcularPct(ultimo.proyeccion_cierre_total, metaTotal),
          }
        : null,
      dias: detalle,
    })
  }

  /**
   * GET /reportes-admin/meta-mensual/rango?fecha_inicio=&fecha_fin=
   * Real generado en un rango específico (debe caer dentro de un solo mes
   * calendario, porque la meta se configura por mes) comparado contra la
   * meta del mes completo, más una proyección de cierre basada en el ritmo
   * diario observado en ESE rango — a diferencia de metaMensualProyectado(),
   * que usa el ritmo del mes completo a la fecha.
   */
  public async metaMensualRango({ request, response }: HttpContext) {
    const { fechaInicio, fechaFin, error } = parseRangoFechas(request)
    if (error) return response.badRequest({ message: error })

    const di = DateTime.fromISO(fechaInicio)
    const df = DateTime.fromISO(fechaFin)
    if (di.month !== df.month || di.year !== df.year) {
      return response.badRequest({
        message:
          'El rango debe caer dentro de un mismo mes calendario, porque la meta se configura por mes. Elige fecha_inicio y fecha_fin dentro del mismo mes y año.',
      })
    }

    const resultado = await calcularMetaMensualVentana(fechaInicio, fechaFin, di.month, di.year)
    return response.ok(resultado)
  }

  /**
   * GET /reportes-admin/super-informe/meta-mensual?fecha_inicio=&fecha_fin=
   * Variante de metaMensualRango() para el Súper Informe: SÍ admite rangos
   * que crucen meses (a diferencia del endpoint standalone), sumando meta y
   * real de todos los meses tocados. 3 casos:
   *  1. Un solo mes y es el mes en curso → idéntico a metaMensualRango().
   *  2. Cruza meses ya cerrados + el mes en curso → meta y real se suman de
   *     TODOS los meses tocados; la proyección de cierre solo aplica al
   *     tramo del mes en curso (con su propio ritmo, vía
   *     calcularMetaMensualVentana) y se suma al real ya cerrado de los
   *     meses anteriores.
   *  3. Cruza solo meses ya cerrados (ninguno es el mes en curso) → sin
   *     proyección (no hay nada en curso que proyectar), solo real vs.
   *     meta combinada.
   */
  public async metaMensualSuperInforme({ request, response }: HttpContext) {
    const { fechaInicio, fechaFin, error } = parseRangoFechas(request)
    if (error) return response.badRequest({ message: error })
    return await this.computeMetaMensualSuperInforme(fechaInicio, fechaFin)
  }

  /** Cálculo compartido por metaMensualSuperInforme() y el PDF del Súper Informe. */
  private async computeMetaMensualSuperInforme(fechaInicio: string, fechaFin: string) {
    const meses = mesesEnRango(fechaInicio, fechaFin)
    const now = DateTime.now()
    const mesActualIdx = meses.findIndex((m) => m.mes === now.month && m.anio === now.year)
    const esCasoUnMesActual = meses.length === 1 && mesActualIdx === 0

    // Comparativo interanual — mismo cálculo para los 3 casos (ver
    // calcularRealAnioAnteriorPorRango arriba), no depende del `caso`.
    const realAnioAnterior = await calcularRealAnioAnteriorPorRango(fechaInicio, fechaFin, meses)

    // ===== Caso 1: idéntico al endpoint standalone =====
    if (esCasoUnMesActual) {
      const resultado = await calcularMetaMensualVentana(
        fechaInicio,
        fechaFin,
        meses[0].mes,
        meses[0].anio
      )
      return {
        caso: 'un_mes_actual' as const,
        fecha_inicio: fechaInicio,
        fecha_fin: fechaFin,
        meses_tocados: meses,
        meta_total: resultado.meta_mes,
        real_total: resultado.real,
        pct_real_sobre_meta: resultado.pct_real_sobre_meta_mes,
        semaforo: calcularSemaforo(resultado.pct_real_sobre_meta_mes),
        proyeccion_total: resultado.proyeccion,
        pct_proyeccion_sobre_meta: resultado.pct_proyeccion_sobre_meta_mes,
        real_anio_anterior: realAnioAnterior,
        ...calcularVariacion(resultado.real.total, realAnioAnterior.total),
        detalle_por_mes: [
          {
            mes: meses[0].mes,
            anio: meses[0].anio,
            es_mes_actual: true,
            meta: resultado.meta_mes,
            real: resultado.real,
          },
        ],
      }
    }

    // ===== Real + meta por mes tocado (intersección con [fechaInicio, fechaFin]) =====
    const detallePorMes: {
      mes: number
      anio: number
      es_mes_actual: boolean
      meta: { livianos: number; motos: number; total: number }
      real: { livianos: number; motos: number; total: number }
    }[] = []

    for (let i = 0; i < meses.length; i++) {
      const { mes, anio } = meses[i]
      const esMesActual = i === mesActualIdx

      const inicioMes = DateTime.fromObject({ year: anio, month: mes, day: 1 }).toISODate() as string
      const finMes = (DateTime.fromObject({ year: anio, month: mes, day: 1 }).endOf('month').toISODate()) as string
      const ventanaInicio = fechaInicio > inicioMes ? fechaInicio : inicioMes
      const ventanaFin = fechaFin < finMes ? fechaFin : finMes

      const config = await obtenerOCrearConfigMensual(mes, anio)
      const meta = {
        livianos: config.metaLivianos,
        motos: config.metaMotos,
        total: config.metaLivianos + config.metaMotos,
      }

      const { dias } = await obtenerConteoDiarioConFallback(mes, anio)
      const diasVentana = dias.filter((d) => d.fecha >= ventanaInicio && d.fecha <= ventanaFin)
      const realLivianos = diasVentana.reduce((acc, d) => acc + d.livianos, 0)
      const realMotos = diasVentana.reduce((acc, d) => acc + d.motos, 0)

      detallePorMes.push({
        mes,
        anio,
        es_mes_actual: esMesActual,
        meta,
        real: { livianos: realLivianos, motos: realMotos, total: realLivianos + realMotos },
      })
    }

    const metaTotal = detallePorMes.reduce(
      (acc, m) => ({
        livianos: acc.livianos + m.meta.livianos,
        motos: acc.motos + m.meta.motos,
        total: acc.total + m.meta.total,
      }),
      { livianos: 0, motos: 0, total: 0 }
    )

    // ===== Caso 3: solo meses ya cerrados — sin proyección =====
    if (mesActualIdx === -1) {
      const realTotal = detallePorMes.reduce(
        (acc, m) => ({
          livianos: acc.livianos + m.real.livianos,
          motos: acc.motos + m.real.motos,
          total: acc.total + m.real.total,
        }),
        { livianos: 0, motos: 0, total: 0 }
      )

      return {
        caso: 'solo_cerrados' as const,
        fecha_inicio: fechaInicio,
        fecha_fin: fechaFin,
        meses_tocados: meses,
        meta_total: metaTotal,
        real_total: realTotal,
        pct_real_sobre_meta: calcularPct(realTotal.total, metaTotal.total),
        semaforo: calcularSemaforo(calcularPct(realTotal.total, metaTotal.total)),
        proyeccion_total: null,
        pct_proyeccion_sobre_meta: null,
        real_anio_anterior: realAnioAnterior,
        ...calcularVariacion(realTotal.total, realAnioAnterior.total),
        detalle_por_mes: detallePorMes,
      }
    }

    // ===== Caso 2: cruza meses cerrados + el mes en curso =====
    const mesActual = meses[mesActualIdx]
    const inicioMesActual = DateTime.fromObject({
      year: mesActual.anio,
      month: mesActual.mes,
      day: 1,
    }).toISODate() as string
    const ventanaActualInicio = fechaInicio > inicioMesActual ? fechaInicio : inicioMesActual

    const resultadoMesActual = await calcularMetaMensualVentana(
      ventanaActualInicio,
      fechaFin,
      mesActual.mes,
      mesActual.anio
    )

    const realCerrados = detallePorMes
      .filter((m) => !m.es_mes_actual)
      .reduce(
        (acc, m) => ({
          livianos: acc.livianos + m.real.livianos,
          motos: acc.motos + m.real.motos,
          total: acc.total + m.real.total,
        }),
        { livianos: 0, motos: 0, total: 0 }
      )

    const realTotal = {
      livianos: realCerrados.livianos + resultadoMesActual.real.livianos,
      motos: realCerrados.motos + resultadoMesActual.real.motos,
      total: realCerrados.total + resultadoMesActual.real.total,
    }
    const proyeccionTotal = {
      livianos: realCerrados.livianos + resultadoMesActual.proyeccion.livianos,
      motos: realCerrados.motos + resultadoMesActual.proyeccion.motos,
      total: realCerrados.total + resultadoMesActual.proyeccion.total,
    }

    // El detalle del mes actual refleja SOLO su tramo dentro del rango
    // (ventanaActualInicio..fechaFin), no el mes completo — consistente
    // con "real" ya siendo el mismo que resultadoMesActual.real.
    const detalleFinal = detallePorMes.map((m) =>
      m.es_mes_actual ? { ...m, real: resultadoMesActual.real } : m
    )

    return {
      caso: 'cruce_con_mes_actual' as const,
      fecha_inicio: fechaInicio,
      fecha_fin: fechaFin,
      meses_tocados: meses,
      meta_total: metaTotal,
      real_total: realTotal,
      pct_real_sobre_meta: calcularPct(realTotal.total, metaTotal.total),
      semaforo: calcularSemaforo(calcularPct(realTotal.total, metaTotal.total)),
      proyeccion_total: proyeccionTotal,
      pct_proyeccion_sobre_meta: calcularPct(proyeccionTotal.total, metaTotal.total),
      real_anio_anterior: realAnioAnterior,
      ...calcularVariacion(realTotal.total, realAnioAnterior.total),
      detalle_por_mes: detalleFinal,
    }
  }

  /**
   * GET /reportes-admin/meta-comercial/config?mes=&anio=&asesor_id=
   * Lee la(s) meta(s) ya configuradas en meta_comercial_asesor para ese
   * mes/año. Con asesor_id: precarga el formulario de edición de ESE
   * asesor (meta_pesos/meta_vehiculos en null si no tiene fila todavía,
   * no es error). Sin asesor_id: lista todas las filas configuradas ese
   * mes/año.
   */
  public async metaComercialConfigGet({ request, response }: HttpContext) {
    const { mes, anio, error } = this.parseMesAnio(request)
    if (error) return response.badRequest({ message: error })

    const asesorIdRaw = request.input('asesor_id')
    if (asesorIdRaw !== undefined && asesorIdRaw !== null && asesorIdRaw !== '') {
      const asesorId = Number(asesorIdRaw)
      if (!Number.isInteger(asesorId) || asesorId <= 0) {
        return response.badRequest({ message: 'asesor_id inválido' })
      }
      const asesor = await AgenteCaptacion.find(asesorId)
      if (!asesor) return response.badRequest({ message: 'asesor_id no existe' })

      const metasAsesor = await resolverMetasAsesores([asesorId], mes, anio)
      const meta = metasAsesor.get(asesorId) ?? null

      return response.ok({
        mes,
        anio,
        asesor_id: asesorId,
        asesor_nombre: asesor.nombre,
        meta_pesos: meta ? meta.metaPesos : null,
        meta_vehiculos: meta ? meta.metaVehiculos : null,
      })
    }

    const metas = await resolverMetasAsesores(null, mes, anio)

    return response.ok({
      mes,
      anio,
      metas: [...metas.entries()].map(([id, m]) => ({
        asesor_id: id,
        meta_pesos: m.metaPesos,
        meta_vehiculos: m.metaVehiculos,
      })),
    })
  }

  /**
   * POST /reportes-admin/meta-comercial/config
   * body: { asesor_id, mes, anio, meta_pesos, meta_vehiculos }
   * Upsert por (asesor_id, mes, anio) — mismo patrón atómico
   * (INSERT ... ON DUPLICATE KEY UPDATE) que obtenerOCrearConfigMensual(),
   * apoyado en el UNIQUE(asesor_id, mes, anio) de la tabla.
   */
  public async metaComercialConfigUpsert({ request, response }: HttpContext) {
    sedeParaEscritura() // "todas" no escribe (400)
    const payload = request.only(['asesor_id', 'mes', 'anio', 'meta_pesos', 'meta_vehiculos'])

    const asesorId = Number(payload.asesor_id)
    if (!Number.isInteger(asesorId) || asesorId <= 0) {
      return response.badRequest({ message: 'asesor_id inválido' })
    }
    const asesor = await AgenteCaptacion.find(asesorId)
    if (!asesor) return response.badRequest({ message: 'asesor_id no existe' })

    const mes = Number(payload.mes)
    const anio = Number(payload.anio)
    if (!Number.isInteger(mes) || mes < 1 || mes > 12) {
      return response.badRequest({ message: 'mes inválido (1-12)' })
    }
    if (!Number.isInteger(anio) || anio < 2000 || anio > 2100) {
      return response.badRequest({ message: 'anio inválido' })
    }

    const metaPesosNum = Number(payload.meta_pesos)
    if (!Number.isFinite(metaPesosNum) || metaPesosNum < 0) {
      return response.badRequest({ message: 'meta_pesos debe ser un número >= 0' })
    }
    const metaPesos = Math.round(metaPesosNum * 100) / 100

    let metaVehiculos: number | null = null
    if (
      payload.meta_vehiculos !== undefined &&
      payload.meta_vehiculos !== null &&
      String(payload.meta_vehiculos).trim() !== ''
    ) {
      const v = Number(payload.meta_vehiculos)
      if (!Number.isInteger(v) || v < 0) {
        return response.badRequest({ message: 'meta_vehiculos debe ser un entero >= 0' })
      }
      metaVehiculos = v
    }

    await Database.rawQuery(
      `INSERT INTO meta_comercial_asesor
         (asesor_id, mes, anio, meta_pesos, meta_vehiculos, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, NOW(), NOW())
       ON DUPLICATE KEY UPDATE
         meta_pesos = VALUES(meta_pesos),
         meta_vehiculos = VALUES(meta_vehiculos),
         updated_at = NOW()`,
      [asesorId, mes, anio, metaPesos, metaVehiculos]
    )

    return response.ok({
      mes,
      anio,
      asesor_id: asesorId,
      asesor_nombre: asesor.nombre,
      meta_pesos: metaPesos,
      meta_vehiculos: metaVehiculos,
    })
  }

  /**
   * GET /reportes-admin/meta-comercial/resumen?mes=&anio=
   * Meta Comercial por Asesor: cantidad/pesos por asesor para el mes
   * consultado, con el mismo patrón de corte real/histórico que Meta
   * Mensual RTM (obtenerConteoDiarioConFallback), pero con su propio corte
   * (META_COMERCIAL_CORTE_MES/ANIO) e independiente del motor real de
   * comisiones:
   *  - mes >= corte → SUM(comisiones.monto_asesor) real, agrupado por
   *    agentes_captacions.tipo (ASESOR_COMERCIAL/ASESOR_CONVENIO).
   *  - mes < corte, CON fila en historico_comercial_vehiculo_mensual →
   *    cálculo real por tipo de vehículo con la tarifa vigente de ese mes
   *    (feb-may/2026, reconciliado contra el Excel), es_estimado=false.
   *  - mes < corte, SIN esa fila → SUM(historico_comercial_asesor.cantidad)
   *    convertido a pesos ESTIMADOS con tarifa plana
   *    (VALOR_ESTIMADO_ASESOR_*), marcado es_estimado=true para que el
   *    frontend lo distinga visualmente.
   */
  public async metaComercialResumen({ request, response }: HttpContext) {
    const { mes, anio, error } = this.parseMesAnio(request)
    if (error) return response.badRequest({ message: error })

    const esReal = esFuenteRealComercial(mes, anio)

    const metasDelMes = await resolverMetasAsesores(null, mes, anio)
    const metaMap = new Map([...metasDelMes].map(([id, m]) => [id, m.metaPesos]))
    const metaVehiculosMap = new Map([...metasDelMes].map(([id, m]) => [id, m.metaVehiculos]))
    const idsConMeta = [...metasDelMes.keys()]

    let idsConDatos: number[] = []
    if (esReal) {
      const rows = (await Database.from('comisiones')
        .where((q) => aplicarSede(q, 'comisiones.sede_id'))
        .where('es_config', false)
        .where('tipo_servicio', 'RTM')
        .whereIn('estado', ['PENDIENTE', 'APROBADA', 'PAGADA'])
        .whereRaw('MONTH(fecha_calculo) = ? AND YEAR(fecha_calculo) = ?', [mes, anio])
        .whereNotNull('asesor_id')
        .distinct('asesor_id')
        .select('asesor_id')) as { asesor_id: number }[]
      idsConDatos = rows.map((r) => Number(r.asesor_id))
    } else {
      const rows = (await Database.from('historico_comercial_asesor')
        .whereRaw(sqlAsesorDeLaSede('historico_comercial_asesor.asesor_id'))
        .whereRaw('MONTH(fecha_inicio) = ? AND YEAR(fecha_inicio) = ?', [mes, anio])
        .distinct('asesor_id')
        .select('asesor_id')) as { asesor_id: number }[]
      idsConDatos = rows.map((r) => Number(r.asesor_id))
    }

    const asesorIds = Array.from(new Set([...idsConMeta, ...idsConDatos]))

    if (asesorIds.length === 0) {
      return response.ok({ mes, anio, fuente: esReal ? 'real' : 'historico', asesores: [] })
    }

    const asesores = await AgenteCaptacion.query().whereIn('id', asesorIds).select('id', 'nombre')
    const nombreMap = new Map(asesores.map((a) => [a.id, a.nombre]))

    // Ingreso RTM Generado (cuánto generó el asesor en facturación real,
    // NO su comisión) — solo aplica a meses reales, calculado con la misma
    // función compartida del Súper Informe. En meses históricos no hace
    // falta: pesosConvenio/pesosComercial más abajo YA representan Costo
    // Base × cantidad (tarifa_carro/tarifa_moto de
    // historico_comercial_vehiculo_mensual, verificado que coincide con
    // tarifas_servicios.valor_base — no es comisión), así que se reutilizan
    // tal cual para ingreso_rtm_generado_*.
    const ingresoGeneradoMap = esReal
      ? await calcularIngresoRtmGeneradoPorAsesor(
          asesorIds,
          DateTime.fromObject({ year: anio, month: mes, day: 1 }).toISODate() as string,
          DateTime.fromObject({ year: anio, month: mes, day: 1 }).endOf('month').toISODate() as string
        )
      : new Map<number, IngresoRtmGeneradoAsesor>()

    const porAsesor = new Map<number, { convenio: number; comercial: number }>()

    if (esReal) {
      const agregados = (await Database.from('comisiones as c')
        .where((q) => aplicarSede(q, 'c.sede_id'))
        .join('agentes_captacions as a', 'a.id', 'c.asesor_id')
        .whereIn('c.asesor_id', asesorIds)
        .where('c.es_config', false)
        .where('c.tipo_servicio', 'RTM')
        .whereIn('c.estado', ['PENDIENTE', 'APROBADA', 'PAGADA'])
        .whereRaw('MONTH(c.fecha_calculo) = ? AND YEAR(c.fecha_calculo) = ?', [mes, anio])
        .select('c.asesor_id', 'a.tipo')
        .sum('c.monto_asesor as total')
        .groupBy('c.asesor_id', 'a.tipo')) as { asesor_id: number; tipo: string; total: string }[]

      for (const r of agregados) {
        const id = Number(r.asesor_id)
        const cur = porAsesor.get(id) ?? { convenio: 0, comercial: 0 }
        if (r.tipo === 'ASESOR_CONVENIO') cur.convenio += Number(r.total)
        else cur.comercial += Number(r.total)
        porAsesor.set(id, cur)
      }
    } else {
      const agregados = (await Database.from('historico_comercial_asesor')
        .whereRaw(sqlAsesorDeLaSede('historico_comercial_asesor.asesor_id'))
        .whereIn('asesor_id', asesorIds)
        .whereRaw('MONTH(fecha_inicio) = ? AND YEAR(fecha_inicio) = ?', [mes, anio])
        .select('asesor_id', 'tipo')
        .sum('cantidad as total')
        .groupBy('asesor_id', 'tipo')) as { asesor_id: number; tipo: string; total: string }[]

      for (const r of agregados) {
        const id = Number(r.asesor_id)
        const cur = porAsesor.get(id) ?? { convenio: 0, comercial: 0 }
        const cantidad = Number(r.total)
        if (r.tipo === 'ASESOR_CONVENIO') cur.convenio += cantidad
        else cur.comercial += cantidad
        porAsesor.set(id, cur)
      }
    }

    // Detalle por tipo de vehículo (feb-may/2026, reconciliado contra el
    // Excel) — cuando exista fila aquí para el asesor/mes, reemplaza la
    // tarifa plana estimada por el cálculo real con tarifa vigente de ese
    // mes. Meses sin fila (jul/2026 en adelante, hasta que se cargue su
    // propio detalle) siguen usando VALOR_ESTIMADO_ASESOR_*.
    const vehiculoDetalleMap = new Map<
      number,
      {
        livianos_convenio: number
        motos_convenio: number
        livianos_propio: number
        motos_propio: number
        tarifa_carro: number
        tarifa_moto: number
      }
    >()
    if (!esReal) {
      const detalleRows = (await Database.from('historico_comercial_vehiculo_mensual')
        .whereRaw(sqlAsesorDeLaSede('historico_comercial_vehiculo_mensual.asesor_id'))
        .whereIn('asesor_id', asesorIds)
        .where({ mes, anio })
        .select(
          'asesor_id',
          'livianos_convenio',
          'motos_convenio',
          'livianos_propio',
          'motos_propio',
          'tarifa_carro',
          'tarifa_moto'
        )) as any[]

      for (const r of detalleRows) {
        vehiculoDetalleMap.set(Number(r.asesor_id), {
          livianos_convenio: Number(r.livianos_convenio),
          motos_convenio: Number(r.motos_convenio),
          livianos_propio: Number(r.livianos_propio),
          motos_propio: Number(r.motos_propio),
          tarifa_carro: Number(r.tarifa_carro),
          tarifa_moto: Number(r.tarifa_moto),
        })
      }
    }

    const asesoresOut = asesorIds.map((id) => {
      const v = porAsesor.get(id) ?? { convenio: 0, comercial: 0 }
      const meta = metaMap.has(id) ? metaMap.get(id)! : null
      const vd = vehiculoDetalleMap.get(id)

      let pesosConvenio: number
      let pesosComercial: number
      let cantidadConvenio: number | null
      let cantidadComercial: number | null
      let esEstimado: boolean

      if (esReal) {
        // v.convenio/v.comercial ya están en pesos reales (SUM monto_asesor)
        pesosConvenio = v.convenio
        pesosComercial = v.comercial
        cantidadConvenio = null
        cantidadComercial = null
        esEstimado = false
      } else if (vd) {
        // Detalle real por tipo de vehículo con tarifa vigente del mes.
        cantidadConvenio = vd.livianos_convenio + vd.motos_convenio
        cantidadComercial = vd.livianos_propio + vd.motos_propio
        pesosConvenio = vd.livianos_convenio * vd.tarifa_carro + vd.motos_convenio * vd.tarifa_moto
        pesosComercial = vd.livianos_propio * vd.tarifa_carro + vd.motos_propio * vd.tarifa_moto
        esEstimado = false
      } else {
        // v.convenio/v.comercial son CANTIDADES → convertir a pesos estimados
        cantidadConvenio = v.convenio
        cantidadComercial = v.comercial
        pesosConvenio = v.convenio * VALOR_ESTIMADO_ASESOR_CONVENIO
        pesosComercial = v.comercial * VALOR_ESTIMADO_ASESOR_COMERCIAL
        esEstimado = true
      }

      const pesosTotal = pesosConvenio + pesosComercial

      // Ingreso RTM Generado: lo que el asesor GENERÓ en facturación real,
      // no su comisión — esto es lo que debe compararse contra meta_pesos
      // (pesos_total/pct_avance de comisión quedan como campos aparte, el
      // frontend los etiqueta "Comisión Ganada"). Meses históricos: mismo
      // valor que pesosConvenio/pesosComercial (ya es Costo Base × cantidad,
      // no comisión — confirmado que tarifa_carro/tarifa_moto coincide con
      // tarifas_servicios.valor_base).
      const ingresoGen = ingresoGeneradoMap.get(id)
      let ingresoRtmGeneradoConvenio: number
      let ingresoRtmGeneradoComercial: number
      let logradoMotosReal: number | null = null
      let logradoVehiculosReal: number | null = null
      if (esReal) {
        ingresoRtmGeneradoConvenio =
          (ingresoGen?.convenio.pesosMotos ?? 0) + (ingresoGen?.convenio.pesosVehiculos ?? 0)
        ingresoRtmGeneradoComercial =
          (ingresoGen?.comercial.pesosMotos ?? 0) + (ingresoGen?.comercial.pesosVehiculos ?? 0)
        logradoMotosReal = (ingresoGen?.convenio.motos ?? 0) + (ingresoGen?.comercial.motos ?? 0)
        logradoVehiculosReal = (ingresoGen?.convenio.vehiculos ?? 0) + (ingresoGen?.comercial.vehiculos ?? 0)
      } else {
        ingresoRtmGeneradoConvenio = pesosConvenio
        ingresoRtmGeneradoComercial = pesosComercial
      }
      const ingresoRtmGeneradoTotal = ingresoRtmGeneradoConvenio + ingresoRtmGeneradoComercial

      const pct = meta !== null ? calcularPct(ingresoRtmGeneradoTotal, meta) : null
      const metaVehiculos = metaVehiculosMap.get(id) ?? null
      const logradoVehiculos =
        logradoMotosReal !== null && logradoVehiculosReal !== null
          ? logradoMotosReal + logradoVehiculosReal
          : cantidadConvenio !== null && cantidadComercial !== null
            ? cantidadConvenio + cantidadComercial
            : null

      return {
        asesor_id: id,
        asesor_nombre: nombreMap.get(id) ?? '—',
        fuente: esReal ? 'real' : 'historico',
        es_estimado: esEstimado,
        cantidad_convenio: cantidadConvenio,
        cantidad_comercial: cantidadComercial,
        // Comisión Ganada — dinero pagado/a pagar al asesor (% del ingreso).
        // NO es lo que se compara contra la meta (ver ingreso_rtm_generado_*
        // abajo).
        pesos_convenio: pesosConvenio,
        pesos_comercial: pesosComercial,
        pesos_total: pesosTotal,
        // Ingreso RTM Generado — lo que el asesor generó en facturación RTM
        // real (cantidad × Costo Base), esto SÍ se compara contra meta_pesos.
        ingreso_rtm_generado_convenio: ingresoRtmGeneradoConvenio,
        ingreso_rtm_generado_comercial: ingresoRtmGeneradoComercial,
        ingreso_rtm_generado_total: ingresoRtmGeneradoTotal,
        meta_pesos: meta,
        pct_avance: pct,
        semaforo: calcularSemaforo(pct),
        // Meta en unidades — meses reales: motos/vehículos FACTURADOS
        // (facturacion_tickets, mismo criterio que ingreso_rtm_generado_*,
        // ya no queda en null como antes). Meses históricos: el logrado ya
        // calculado arriba (vd.livianos_propio+motos_propio o cantidades
        // estimadas).
        meta_vehiculos: metaVehiculos,
        logrado_vehiculos: logradoVehiculos,
      }
    })

    asesoresOut.sort((a, b) => a.asesor_nombre.localeCompare(b.asesor_nombre))

    // La nota del conjunto refleja la MEZCLA real de es_estimado entre los
    // asesores devueltos — antes decía "tarifa plana" siempre que el mes
    // fuera histórico, aunque todos (o algunos) tuvieran detalle real por
    // vehículo (feb-may/2026). Ninguno estimado → mensaje transparente de
    // cálculo real; todos estimados → tarifa plana (mensaje original);
    // mezcla → aviso explícito de que no es uniforme.
    const totalAsesores = asesoresOut.length
    const estimadosCount = asesoresOut.filter((a) => a.es_estimado).length
    const esEstimadoGlobal = totalAsesores > 0 && estimadosCount === totalAsesores

    let notaGlobal: string | null = null
    if (!esReal && totalAsesores > 0) {
      if (estimadosCount === 0) {
        notaGlobal = 'Cálculo real por tipo de vehículo con la tarifa vigente de cada mes — no es cálculo de nómina.'
      } else if (estimadosCount === totalAsesores) {
        notaGlobal = `Pesos estimados con tarifa plana ($${VALOR_ESTIMADO_ASESOR_COMERCIAL.toLocaleString('es-CO')} propio / $${VALOR_ESTIMADO_ASESOR_CONVENIO.toLocaleString('es-CO')} convenio por captación) — no es cálculo de nómina.`
      } else {
        notaGlobal = 'Cálculo mixto: algunos asesores usan tarifa real por tipo de vehículo y otros tarifa plana estimada (ver detalle por asesor) — no es cálculo de nómina.'
      }
    }

    return response.ok({
      mes,
      anio,
      fuente: esReal ? 'real' : 'historico',
      es_estimado: esEstimadoGlobal,
      nota: notaGlobal,
      asesores: asesoresOut,
    })
  }

  /**
   * GET /reportes-admin/super-informe/meta-comercial?fecha_inicio=&fecha_fin=
   * Variante "bulk" (todos los asesores en una sola respuesta) y con rango
   * libre fecha_inicio/fecha_fin de metaComercialResumen(), pensada para el
   * Súper Informe. Resuelve mes/año con la misma lógica de 3 casos que
   * metaMensualSuperInforme() (un mes actual / cruce con el mes actual /
   * solo meses cerrados), y agrega por asesor: meta, avance, % avance,
   * descuentos dados (mismo cruce que metaComercialIngresoRealDateo() pero
   * agregado por asesor en vez de filtrado a uno), cantidad de
   * livianos/motos, y proyección de cierre (solo para el tramo del mes en
   * curso, igual que metaMensualSuperInforme() — sumada al avance ya
   * cerrado de los meses anteriores).
   *
   * Limitación conocida: para meses históricos (antes de
   * META_COMERCIAL_CORTE_MES/ANIO) el avance y el desglose de vehículo NO
   * tienen granularidad diaria (historico_comercial_asesor /
   * historico_comercial_vehiculo_mensual son totales MENSUALES) — para esos
   * meses se usa el total del mes completo aunque el rango solo toque una
   * parte de ese mes, y no hay descuentos históricos por asesor (quedan en
   * 0). Se expone en `advertencias`.
   */
  public async metaComercialSuperInforme({ request, response }: HttpContext) {
    const { fechaInicio, fechaFin, error } = parseRangoFechas(request)
    if (error) return response.badRequest({ message: error })
    return await this.computeMetaComercialSuperInforme(fechaInicio, fechaFin)
  }

  /** Cálculo compartido por metaComercialSuperInforme() y el PDF del Súper Informe. */
  /**
   * Descuentos dados por cada asesor (Comercial y Convenio) en el rango,
   * agrupados por tipo de descuento — usado solo por el Súper Informe
   * (sección Meta Comercial por Asesor, bloque "Descuentos dados por
   * asesor"). El "autorizador" de un descuento
   * (facturacion_tickets.autorizado_por_id, ver
   * computeDescuentosPorAutorizador()) es quien lo aprobó en caja, NO el
   * asesor que generó el turno/factura — ese es facturacion_tickets.agente_id
   * (mismo campo que ya usa reporteAsesores()). El `idsPermitidos` que
   * recibe puede ser un universo más amplio que el resto de esta función
   * (que solo cubre ASESOR_COMERCIAL) — este bloque en particular incluye
   * también ASESOR_CONVENIO. Sin cambio de esquema: es una consulta nueva
   * sobre datos ya existentes.
   */
  private async computeDescuentosPorAsesorComercial(
    fechaInicio: string,
    fechaFin: string,
    idsPermitidos: number[]
  ): Promise<
    Map<number, { descuentos: { codigo: string; nombre: string; cantidad: number; total_descuentos: number }[]; total: number }>
  > {
    const resultado = new Map<
      number,
      { descuentos: { codigo: string; nombre: string; cantidad: number; total_descuentos: number }[]; total: number }
    >()
    if (idsPermitidos.length === 0) return resultado

    const rows = (await Database.from('facturacion_tickets as ft')
      .where((q) => aplicarSede(q, 'ft.sede_id'))
      .join('descuentos as d', 'd.id', 'ft.descuento_id')
      .whereIn('ft.agente_id', idsPermitidos)
      .where('ft.estado', 'CONFIRMADA')
      .where('ft.servicio_codigo', 'RTM')
      .whereNotNull('ft.descuento_id')
      .where('ft.descuento_monto_aplicado', '>', 0)
      .whereRaw('DATE(ft.created_at) BETWEEN ? AND ?', [fechaInicio, fechaFin])
      .select('ft.agente_id', 'd.codigo', 'd.nombre')
      .count('* as cantidad')
      .sum('ft.descuento_monto_aplicado as total_descuentos')
      .groupBy('ft.agente_id', 'd.id', 'd.codigo', 'd.nombre')
      .orderBy('ft.agente_id', 'asc')) as {
      agente_id: number
      codigo: string
      nombre: string
      cantidad: string
      total_descuentos: string
    }[]

    for (const r of rows) {
      const id = Number(r.agente_id)
      if (!resultado.has(id)) resultado.set(id, { descuentos: [], total: 0 })
      const entry = resultado.get(id)!
      const totalDescuento = Number(r.total_descuentos) || 0
      entry.descuentos.push({
        codigo: r.codigo,
        nombre: r.nombre,
        cantidad: Number(r.cantidad),
        total_descuentos: totalDescuento,
      })
      entry.total += totalDescuento
    }
    return resultado
  }

  private async computeMetaComercialSuperInforme(fechaInicio: string, fechaFin: string) {
    const meses = mesesEnRango(fechaInicio, fechaFin)
    const now = DateTime.now()
    const mesActualIdx = meses.findIndex((m) => m.mes === now.month && m.anio === now.year)
    const caso: 'un_mes_actual' | 'cruce_con_mes_actual' | 'solo_cerrados' =
      meses.length === 1 && mesActualIdx === 0
        ? 'un_mes_actual'
        : mesActualIdx === -1
          ? 'solo_cerrados'
          : 'cruce_con_mes_actual'

    // Universo de asesores permitidos: SOLO tipo='ASESOR_COMERCIAL' (pedido
    // explícito para el Súper Informe — excluye ASESOR_CONVENIO por completo,
    // a diferencia de metaComercialResumen() que incluye ambos tipos).
    const asesoresComerciales = await AgenteCaptacion.query()
      .where('tipo', 'ASESOR_COMERCIAL')
      .select('id', 'nombre')
    const idsPermitidos = asesoresComerciales.map((a) => a.id)
    const nombreMap = new Map(asesoresComerciales.map((a) => [a.id, a.nombre]))

    // Costo Base RTM (moto/vehículo) por asesor — para "Ingreso RTM
    // Generado". Meses reales: config individual del asesor (comisiones
    // es_config=true), con fallback al valor Global si no tiene override
    // propio — mismo mecanismo que ya usa metasMensuales() en
    // comisiones_controller.ts. Meses históricos: tarifa_moto/tarifa_carro
    // de historico_comercial_vehiculo_mensual (ya se consulta más abajo).
    const costoBaseGlobal = await obtenerCostoBaseRtmGlobal()
    const costoBaseConfigRows = idsPermitidos.length
      ? await Comision.query()
          .where('es_config', true)
          .whereIn('asesor_id', idsPermitidos)
          .where((wb) => wb.where('valor_rtm_moto', '>', 0).orWhere('valor_rtm_vehiculo', '>', 0))
      : []
    const costoBasePorAsesor = new Map<number, { moto: number; vehiculo: number }>()
    for (const c of costoBaseConfigRows) {
      if (c.asesorId === null) continue
      costoBasePorAsesor.set(c.asesorId, {
        moto: c.valorRtmMoto || costoBaseGlobal.moto,
        vehiculo: c.valorRtmVehiculo || costoBaseGlobal.vehiculo,
      })
    }
    const obtenerCostoBaseAsesor = (asesorId: number) => costoBasePorAsesor.get(asesorId) ?? costoBaseGlobal

    // Descuentos dados por cada asesor — universo AMPLIADO (Comercial +
    // Convenio, pedido explícito para este bloque), a diferencia del resto
    // de la función que solo cubre ASESOR_COMERCIAL. Rango completo, no por
    // mes (los descuentos no distinguen fuente real/histórica como el resto
    // de esta función, siempre salen de facturacion_tickets).
    const asesoresParaDescuentos = await AgenteCaptacion.query()
      .whereIn('tipo', ['ASESOR_COMERCIAL', 'ASESOR_CONVENIO'])
      .select('id', 'nombre')
    const idsParaDescuentos = asesoresParaDescuentos.map((a) => a.id)
    const nombreMapDescuentos = new Map(asesoresParaDescuentos.map((a) => [a.id, a.nombre]))

    const descuentosPorAsesorMap = await this.computeDescuentosPorAsesorComercial(
      fechaInicio,
      fechaFin,
      idsParaDescuentos
    )
    // Aplanado listo para tabla (Asesor | Tipo | Cantidad | Total), ordenado
    // por asesor y luego por monto descendente dentro de cada asesor.
    const descuentosPorAsesor: {
      asesor_id: number
      asesor_nombre: string
      codigo: string
      nombre: string
      cantidad: number
      total_descuentos: number
    }[] = []
    for (const [id, entry] of descuentosPorAsesorMap) {
      const asesorNombre = nombreMapDescuentos.get(id) ?? '—'
      for (const d of entry.descuentos) {
        descuentosPorAsesor.push({
          asesor_id: id,
          asesor_nombre: asesorNombre,
          codigo: d.codigo,
          nombre: d.nombre,
          cantidad: d.cantidad,
          total_descuentos: d.total_descuentos,
        })
      }
    }
    descuentosPorAsesor.sort(
      (a, b) => a.asesor_nombre.localeCompare(b.asesor_nombre) || b.total_descuentos - a.total_descuentos
    )

    type Acum = {
      metaPesos: number | null
      metaVehiculos: number | null
      // Hay fila en meta_comercial_asesor en al menos un mes del rango.
      tieneMeta: boolean
      // Todos los meses del rango tienen fila.
      metaCompleta: boolean
      // Antes "cantidadVehiculos" (un solo número, moto+vehículo sumados) —
      // ahora separado en las 2 categorías, pedido explícito para la tabla
      // "Unidades (vehículos)" y para "Ingreso RTM Generado".
      logradoMotos: number
      logradoVehiculos: number
      pesosConvenio: number
      pesosComercial: number
      comisionPagada: number
      comisionPendiente: number
      // Ingreso RTM Generado = Σ por mes de (motos_del_mes × costoBaseMoto +
      // vehiculos_del_mes × costoBaseVehiculo) — costoBase puede variar mes
      // a mes en rangos históricos, por eso se acumula dentro del loop de
      // meses, no al final con un solo costoBase fijo.
      ingresoRtmGenerado: number
      // Último costoBase usado (para mostrarlo en la tabla) — en rangos que
      // cruzan varios meses con tarifas distintas, es el del mes más
      // reciente tocado, no necesariamente uniforme en todo el rango.
      ultimoCostoBaseMoto: number | null
      ultimoCostoBaseVehiculo: number | null
    }
    const acumPorAsesor = new Map<number, Acum>()
    const asegurar = (id: number): Acum => {
      if (!acumPorAsesor.has(id)) {
        acumPorAsesor.set(id, {
          metaPesos: null,
          metaVehiculos: null,
          tieneMeta: false,
          metaCompleta: false,
          logradoMotos: 0,
          logradoVehiculos: 0,
          pesosConvenio: 0,
          pesosComercial: 0,
          comisionPagada: 0,
          comisionPendiente: 0,
          ingresoRtmGenerado: 0,
          ultimoCostoBaseMoto: null,
          ultimoCostoBaseVehiculo: null,
        })
      }
      return acumPorAsesor.get(id)!
    }

    let esRealTodosLosMeses = true
    let esEstimadoAlgunMes = false

    if (idsPermitidos.length > 0) {
      // ── Meta del periodo (solo asesores comerciales) — servicio compartido:
      // si falta la fila de algún mes del rango, la meta queda en null
      // (completa=false), nunca suma parcial.
      const metasPeriodo = await resolverMetaAsesoresPeriodo(idsPermitidos, fechaInicio, fechaFin)
      for (const [id, m] of metasPeriodo) {
        const acc = asegurar(id)
        acc.metaPesos = m.metaPesos
        acc.metaVehiculos = m.metaVehiculos
        acc.tieneMeta = true
        acc.metaCompleta = m.completa
      }

      for (const { mes, anio } of meses) {
        const inicioMes = DateTime.fromObject({ year: anio, month: mes, day: 1 }).toISODate() as string
        const finMes = (
          DateTime.fromObject({ year: anio, month: mes, day: 1 }).endOf('month').toISODate()
        ) as string
        const ventanaInicio = fechaInicio > inicioMes ? fechaInicio : inicioMes
        const ventanaFin = fechaFin < finMes ? fechaFin : finMes
        const esReal = esFuenteRealComercial(mes, anio)
        if (!esReal) esRealTodosLosMeses = false

        if (esReal) {
          // ── Vehículos logrados (real) — MISMA fuente y MISMO criterio que
          // ComisionesController.metasMensuales() (Ficha Comercial → modal
          // "Metas mensuales RTM"): 1 fila de `comisiones` = 1 unidad RTM
          // lograda, vía contarUnidadesRtmPorAsesor() (compartida por ambos
          // controladores para que no puedan volver a divergir).
          //
          // 🆕 Corrección 2026-09-03: antes esta sección contaba filas de
          // facturacion_tickets JOIN turnos_rtms (por ft.created_at), con el
          // argumento "comisiones subestima: ~20 filas de comisiones vs.
          // ~114 vehículos reales en facturacion_tickets para un mismo
          // asesor/mes". Ese ~20 vs ~114 se verificó contra la BD local
          // compartida (backend-sgc-pruebas / backend-sgc local) mientras
          // junio 2026 solo tenía datos sintéticos de dos seeders que nunca
          // se cruzan entre sí (`38_comisiones_prueba_seeder.ts` y
          // `32_facturacion_tickets_reportes_seeder.ts`) — no reflejaba un
          // patrón real del negocio, y se confirmó manualmente contra los
          // Excel oficiales de la empresa que los números de `comisiones`
          // (Ficha Comercial) son los correctos, no los de facturacion_tickets.
          // facturacion_tickets cuenta cualquier ticket CONFIRMADA de RTM
          // exista o no una comisión asociada (turno sin dateo vinculado,
          // comisión anulada manualmente, ticket duplicado del mismo día,
          // etc. — ver diagnóstico completo en MAPA_DEL_SISTEMA_BACKEND.md),
          // por lo que daba números sistemáticamente más altos que Ficha
          // Comercial. No usar facturacion_tickets para "Unidades" de nuevo
          // sin revisar ese diagnóstico primero.
          const conteoRtm = await contarUnidadesRtmPorAsesor({
            fechaInicio: ventanaInicio,
            fechaFin: ventanaFin,
            asesorIds: idsPermitidos,
          })
          for (const [agenteId, conteo] of conteoRtm) {
            const acc = asegurar(agenteId)
            const costoBase = obtenerCostoBaseAsesor(agenteId)
            if (conteo.rtmMotos > 0) {
              acc.logradoMotos += conteo.rtmMotos
              acc.ingresoRtmGenerado += conteo.rtmMotos * costoBase.moto
              acc.ultimoCostoBaseMoto = costoBase.moto
            }
            if (conteo.rtmVehiculos > 0) {
              acc.logradoVehiculos += conteo.rtmVehiculos
              acc.ingresoRtmGenerado += conteo.rtmVehiculos * costoBase.vehiculo
              acc.ultimoCostoBaseVehiculo = costoBase.vehiculo
            }
          }
          // Ya filtrado a solo ASESOR_COMERCIAL: todo el monto va a "comercial"
          // (mismo criterio de clasificación por tipo de agente que usa
          // metaComercialResumen() para el mes en curso).
          // Agrupado también por estado (una sola query) para poder
          // desglosar Pagada (estado='PAGADA') vs. Pendiente de pago
          // (PENDIENTE+APROBADA) sin correr una segunda consulta — ANULADA
          // ya queda excluida por el whereIn de arriba.
          const rows = (await Database.from('comisiones as c')
            .where((q) => aplicarSede(q, 'c.sede_id'))
            .whereIn('c.asesor_id', idsPermitidos)
            .where('c.es_config', false)
            .where('c.tipo_servicio', 'RTM')
            .whereIn('c.estado', ['PENDIENTE', 'APROBADA', 'PAGADA'])
            .whereRaw('DATE(c.fecha_calculo) BETWEEN ? AND ?', [ventanaInicio, ventanaFin])
            .select('c.asesor_id', 'c.estado')
            .sum('c.monto_asesor as total')
            .groupBy('c.asesor_id', 'c.estado')) as { asesor_id: number; estado: string; total: string }[]
          for (const r of rows) {
            const acc = asegurar(Number(r.asesor_id))
            const monto = Number(r.total) || 0
            acc.pesosComercial += monto
            if (r.estado === 'PAGADA') acc.comisionPagada += monto
            else acc.comisionPendiente += monto
          }
        } else {
          // Histórico: aquí "tipo" SÍ es un atributo por registro
          // (historico_comercial_asesor.tipo), independiente del tipo fijo
          // del agente — puede reflejar captación por convenio aun para un
          // asesor cuya clasificación general es ASESOR_COMERCIAL.
          const historicoRows = (await Database.from('historico_comercial_asesor')
            .whereRaw(sqlAsesorDeLaSede('historico_comercial_asesor.asesor_id'))
            .whereRaw('MONTH(fecha_inicio) = ? AND YEAR(fecha_inicio) = ?', [mes, anio])
            .whereIn('asesor_id', idsPermitidos)
            .select('asesor_id', 'tipo')
            .sum('cantidad as total')
            .groupBy('asesor_id', 'tipo')) as { asesor_id: number; tipo: string; total: string }[]

          const detalleVehiculo = (await Database.from('historico_comercial_vehiculo_mensual')
            .whereRaw(sqlAsesorDeLaSede('historico_comercial_vehiculo_mensual.asesor_id'))
            .where({ mes, anio })
            .whereIn('asesor_id', idsPermitidos)
            .select(
              'asesor_id',
              'livianos_convenio',
              'motos_convenio',
              'livianos_propio',
              'motos_propio',
              'tarifa_carro',
              'tarifa_moto'
            )) as any[]
          const detalleMap = new Map(detalleVehiculo.map((d) => [Number(d.asesor_id), d]))

          const cantidadPorAsesor = new Map<number, { convenio: number; comercial: number }>()
          for (const r of historicoRows) {
            const id = Number(r.asesor_id)
            const cur = cantidadPorAsesor.get(id) ?? { convenio: 0, comercial: 0 }
            if (r.tipo === 'ASESOR_CONVENIO') cur.convenio += Number(r.total)
            else cur.comercial += Number(r.total)
            cantidadPorAsesor.set(id, cur)
          }

          for (const [id, cantidades] of cantidadPorAsesor) {
            const acc = asegurar(id)
            const vd = detalleMap.get(id)
            if (vd) {
              const tarifaCarro = Number(vd.tarifa_carro)
              const tarifaMoto = Number(vd.tarifa_moto)
              acc.pesosConvenio += Number(vd.livianos_convenio) * tarifaCarro + Number(vd.motos_convenio) * tarifaMoto
              acc.pesosComercial += Number(vd.livianos_propio) * tarifaCarro + Number(vd.motos_propio) * tarifaMoto
              // "Unidades" e "Ingreso RTM Generado" históricos: SOLO la
              // porción propia (livianos_propio/motos_propio), pedido
              // explícito — no incluye la porción convenio de esta misma
              // fila. tarifa_carro/tarifa_moto ES el Costo Base histórico
              // de ese asesor/mes (ya reconciliado contra Excel).
              const motosPropio = Number(vd.motos_propio)
              const vehiculosPropio = Number(vd.livianos_propio)
              acc.logradoMotos += motosPropio
              acc.logradoVehiculos += vehiculosPropio
              acc.ingresoRtmGenerado += motosPropio * tarifaMoto + vehiculosPropio * tarifaCarro
              acc.ultimoCostoBaseMoto = tarifaMoto
              acc.ultimoCostoBaseVehiculo = tarifaCarro
            } else {
              acc.pesosConvenio += cantidades.convenio * VALOR_ESTIMADO_ASESOR_CONVENIO
              acc.pesosComercial += cantidades.comercial * VALOR_ESTIMADO_ASESOR_COMERCIAL
              // Sin fila en historico_comercial_vehiculo_mensual no hay
              // desglose moto/vehículo ni tarifa real disponible para ese
              // mes — "Unidades" e "Ingreso RTM Generado" quedan sin
              // contribución de este mes (no se estima con tarifa plana,
              // a diferencia de pesosConvenio/pesosComercial arriba).
              esEstimadoAlgunMes = true
            }
          }
        }
      }
    }

    // ── Proyección de cierre POR ASESOR — misma fórmula ya validada de
    // metaComercialProyectado(asesor_id) (promedio diario del tramo del mes
    // en curso × días del mes, sumado al avance ya cerrado de meses
    // anteriores), pero corrida en 2 consultas agrupadas por asesor_id en
    // vez de N llamadas individuales al endpoint. En meses históricos no se
    // extrapola (se usa el total ya conocido), igual que antes. ──
    const proyeccionPorAsesor = new Map<number, number>()
    if (caso !== 'solo_cerrados' && idsPermitidos.length > 0) {
      const mesActual = meses[mesActualIdx]
      const inicioMesActual = DateTime.fromObject({
        year: mesActual.anio,
        month: mesActual.mes,
        day: 1,
      }).toISODate() as string
      const finMesActual = (
        DateTime.fromObject({ year: mesActual.anio, month: mesActual.mes, day: 1 }).endOf('month').toISODate()
      ) as string
      const ventanaActualInicio = fechaInicio > inicioMesActual ? fechaInicio : inicioMesActual
      const ventanaActualFin = fechaFin < finMesActual ? fechaFin : finMesActual

      if (esFuenteRealComercial(mesActual.mes, mesActual.anio)) {
        const hoyISO = now.toISODate() as string
        const finParaPromedio = ventanaActualFin > hoyISO ? hoyISO : ventanaActualFin
        const diasParaPromedio =
          finParaPromedio < ventanaActualInicio
            ? 0
            : Math.floor(
                DateTime.fromISO(finParaPromedio).diff(DateTime.fromISO(ventanaActualInicio), 'days').days
              ) + 1
        const diasDelMesActual = DateTime.fromObject({
          year: mesActual.anio,
          month: mesActual.mes,
        }).daysInMonth as number

        const rowsVentanaPromedio = (await Database.from('comisiones as c')
          .where((q) => aplicarSede(q, 'c.sede_id'))
          .whereIn('c.asesor_id', idsPermitidos)
          .where('c.es_config', false)
          .where('c.tipo_servicio', 'RTM')
          .whereIn('c.estado', ['PENDIENTE', 'APROBADA', 'PAGADA'])
          .whereRaw('DATE(c.fecha_calculo) BETWEEN ? AND ?', [ventanaActualInicio, finParaPromedio])
          .select('c.asesor_id')
          .sum('c.monto_asesor as total')
          .groupBy('c.asesor_id')) as { asesor_id: number; total: string }[]
        const avanceVentanaPromedioPorAsesor = new Map<number, number>(
          rowsVentanaPromedio.map((r) => [Number(r.asesor_id), Number(r.total) || 0])
        )

        const rowsMesActualCompleto = (await Database.from('comisiones as c')
          .where((q) => aplicarSede(q, 'c.sede_id'))
          .whereIn('c.asesor_id', idsPermitidos)
          .where('c.es_config', false)
          .where('c.tipo_servicio', 'RTM')
          .whereIn('c.estado', ['PENDIENTE', 'APROBADA', 'PAGADA'])
          .whereRaw('DATE(c.fecha_calculo) BETWEEN ? AND ?', [ventanaActualInicio, ventanaActualFin])
          .select('c.asesor_id')
          .sum('c.monto_asesor as total')
          .groupBy('c.asesor_id')) as { asesor_id: number; total: string }[]
        const avanceMesActualAgregadoPorAsesor = new Map<number, number>(
          rowsMesActualCompleto.map((r) => [Number(r.asesor_id), Number(r.total) || 0])
        )

        for (const [id, acc] of acumPorAsesor) {
          const pesosTotalAsesor = acc.pesosConvenio + acc.pesosComercial
          const avanceVentanaAsesor = avanceVentanaPromedioPorAsesor.get(id) ?? 0
          const avanceMesActualAsesor = avanceMesActualAgregadoPorAsesor.get(id) ?? 0
          const promedioDiarioAsesor = diasParaPromedio > 0 ? avanceVentanaAsesor / diasParaPromedio : 0
          const proyeccionMesActualAsesor = Math.round(promedioDiarioAsesor * diasDelMesActual)
          const avanceCerradosAsesor = pesosTotalAsesor - avanceMesActualAsesor
          proyeccionPorAsesor.set(id, avanceCerradosAsesor + proyeccionMesActualAsesor)
        }
      }
      // Mes actual histórico (no debería pasar en la práctica): el mapa
      // queda vacío y cada asesor cae al fallback pesos_total (sin
      // extrapolación), igual que el KPI agregado.
    }

    // ── Proyección de cierre EN INGRESO RTM (misma fórmula de arriba, pero
    // sobre facturacion_tickets en vez de comisiones) — ahora la meta se
    // compara contra ingreso generado, no contra comisión, así que la
    // proyección relevante para el KPI card y la Tabla C también debe ser de
    // ingreso. A propósito NO se reutiliza calcularIngresoRtmGeneradoPorAsesorPorDia():
    // ese helper filtra además t.estado='finalizado' y placa NOT LIKE 'TST%',
    // que acc.ingresoRtmGenerado (arriba, líneas ~4848-4879) NO aplica — usar
    // el helper aquí daría un "avance mes actual" más chico que su porción
    // dentro de acc.ingresoRtmGenerado, e inflaría "avance ya cerrado" al
    // restar (avanceCerradosAsesor = total - avanceMesActualAsesor). Se repite
    // la misma consulta/filtro del acumulado de arriba, solo que bucketizada
    // por día.
    const proyeccionIngresoPorAsesor = new Map<number, number>()
    if (caso !== 'solo_cerrados' && idsPermitidos.length > 0) {
      const mesActual = meses[mesActualIdx]
      const inicioMesActual = DateTime.fromObject({
        year: mesActual.anio,
        month: mesActual.mes,
        day: 1,
      }).toISODate() as string
      const finMesActual = (
        DateTime.fromObject({ year: mesActual.anio, month: mesActual.mes, day: 1 }).endOf('month').toISODate()
      ) as string
      const ventanaActualInicio = fechaInicio > inicioMesActual ? fechaInicio : inicioMesActual
      const ventanaActualFin = fechaFin < finMesActual ? fechaFin : finMesActual

      if (esFuenteRealComercial(mesActual.mes, mesActual.anio)) {
        const hoyISO = now.toISODate() as string
        const finParaPromedio = ventanaActualFin > hoyISO ? hoyISO : ventanaActualFin
        const diasParaPromedio =
          finParaPromedio < ventanaActualInicio
            ? 0
            : Math.floor(
                DateTime.fromISO(finParaPromedio).diff(DateTime.fromISO(ventanaActualInicio), 'days').days
              ) + 1
        const diasDelMesActual = DateTime.fromObject({
          year: mesActual.anio,
          month: mesActual.mes,
        }).daysInMonth as number

        const ingresoDiarioRows = (await Database.from('facturacion_tickets as ft')
          .where((q) => aplicarSede(q, 'ft.sede_id'))
          .join('turnos_rtms as t', 't.id', 'ft.turno_id')
          .whereIn('ft.agente_id', idsPermitidos)
          .where('ft.estado', 'CONFIRMADA')
          .where('ft.servicio_codigo', 'RTM')
          .whereRaw('DATE(ft.created_at) BETWEEN ? AND ?', [ventanaActualInicio, ventanaActualFin])
          .select(
            Database.raw("DATE_FORMAT(ft.created_at, '%Y-%m-%d') as dia"),
            'ft.agente_id',
            Database.raw(
              "CASE WHEN LOWER(t.tipo_vehiculo) LIKE '%moto%' THEN 'MOTO' ELSE 'VEHICULO' END as tipo_clasificado"
            )
          )
          .count('* as cantidad')
          .groupBy('dia', 'ft.agente_id', 'tipo_clasificado')) as {
          dia: string
          agente_id: number
          tipo_clasificado: 'MOTO' | 'VEHICULO'
          cantidad: string
        }[]

        const avanceVentanaPromedioPorAsesor = new Map<number, number>()
        const avanceMesActualAgregadoPorAsesor = new Map<number, number>()
        for (const r of ingresoDiarioRows) {
          const id = Number(r.agente_id)
          const cantidad = Number(r.cantidad) || 0
          const costoBase = obtenerCostoBaseAsesor(id)
          const monto = cantidad * (r.tipo_clasificado === 'MOTO' ? costoBase.moto : costoBase.vehiculo)
          avanceMesActualAgregadoPorAsesor.set(id, (avanceMesActualAgregadoPorAsesor.get(id) ?? 0) + monto)
          if (r.dia <= finParaPromedio) {
            avanceVentanaPromedioPorAsesor.set(id, (avanceVentanaPromedioPorAsesor.get(id) ?? 0) + monto)
          }
        }

        for (const [id, acc] of acumPorAsesor) {
          const ingresoTotalAsesor = acc.ingresoRtmGenerado
          const avanceVentanaAsesor = avanceVentanaPromedioPorAsesor.get(id) ?? 0
          const avanceMesActualAsesor = avanceMesActualAgregadoPorAsesor.get(id) ?? 0
          const promedioDiarioAsesor = diasParaPromedio > 0 ? avanceVentanaAsesor / diasParaPromedio : 0
          const proyeccionMesActualAsesor = Math.round(promedioDiarioAsesor * diasDelMesActual)
          const avanceCerradosAsesor = ingresoTotalAsesor - avanceMesActualAsesor
          proyeccionIngresoPorAsesor.set(id, avanceCerradosAsesor + proyeccionMesActualAsesor)
        }
      }
    }

    const asesoresOut = [...acumPorAsesor.entries()]
      .map(([id, acc]) => {
        const pesosTotal = acc.pesosConvenio + acc.pesosComercial
        // Meta/%Avance/Cumplió/Faltante se comparan contra el INGRESO RTM
        // GENERADO (lo que el asesor trajo al negocio), no contra su
        // comisión — mismo criterio ya usado en metaComercialResumen()
        // (MetaComercialAsesorResumen.pct_avance). La comisión (pesosTotal)
        // sigue disponible sin comparación de meta en la Tabla A.
        const pctAvance = acc.metaPesos !== null ? calcularPct(acc.ingresoRtmGenerado, acc.metaPesos) : null
        return {
          asesor_id: id,
          asesor_nombre: nombreMap.get(id) ?? '—',
          pesos_convenio: acc.pesosConvenio,
          pesos_comercial: acc.pesosComercial,
          pesos_total: pesosTotal,
          meta_pesos: acc.metaPesos,
          tiene_meta: acc.tieneMeta,
          meta_completa: acc.metaCompleta,
          pct_avance: pctAvance,
          cumplio: pctAvance !== null ? pctAvance >= 100 : null,
          faltante: acc.metaPesos !== null ? Math.max(acc.metaPesos - acc.ingresoRtmGenerado, 0) : null,
          // proyeccion_cierre (comisión) se conserva sin cambios en el dato
          // — ya no se usa en el KPI card ni en la Tabla A del PDF/preview,
          // pero queda disponible en la respuesta JSON.
          proyeccion_cierre: proyeccionPorAsesor.get(id) ?? pesosTotal,
          proyeccion_cierre_ingreso: proyeccionIngresoPorAsesor.get(id) ?? acc.ingresoRtmGenerado,
          comision_pagada: acc.comisionPagada,
          comision_pendiente: acc.comisionPendiente,
          meta_vehiculos: acc.metaVehiculos,
          logrado_motos: acc.logradoMotos,
          logrado_vehiculos: acc.logradoVehiculos,
          faltante_vehiculos:
            acc.metaVehiculos !== null
              ? Math.max(acc.metaVehiculos - (acc.logradoMotos + acc.logradoVehiculos), 0)
              : null,
          costo_base_moto: acc.ultimoCostoBaseMoto,
          costo_base_vehiculo: acc.ultimoCostoBaseVehiculo,
          ingreso_rtm_generado: acc.ingresoRtmGenerado,
        }
      })
      .sort((a, b) => a.asesor_nombre.localeCompare(b.asesor_nombre))

    // ── Agregados para las 4 KPI cards (igual que "todos" en pantalla, sin
    // asesor_id seleccionado) ──
    const totalConvenio = asesoresOut.reduce((acc, a) => acc + a.pesos_convenio, 0)
    const totalComercial = asesoresOut.reduce((acc, a) => acc + a.pesos_comercial, 0)
    const totalMeta = asesoresOut.reduce<number | null>(
      (acc, a) => (a.meta_pesos === null ? acc : (acc ?? 0) + a.meta_pesos),
      null
    )
    const totalPesos = totalConvenio + totalComercial
    const totalIngresoRtmGenerado = asesoresOut.reduce((acc, a) => acc + a.ingreso_rtm_generado, 0)
    // % Avance agregado ahora contra ingreso generado, no comisión — mismo
    // criterio que pct_avance por asesor arriba.
    const pctAvanceTotal = totalMeta !== null ? calcularPct(totalIngresoRtmGenerado, totalMeta) : null

    // Proyección global de COMISIÓN = suma de las proyecciones por asesor ya
    // calculadas arriba. Se conserva en el dato aunque ya no alimente el KPI
    // card superior (que ahora usa la proyección de ingreso, ver abajo).
    const proyeccionCierreTotal: number | null =
      caso !== 'solo_cerrados' && proyeccionPorAsesor.size > 0
        ? asesoresOut.reduce((acc, a) => acc + a.proyeccion_cierre, 0)
        : totalPesos

    // Proyección global de INGRESO RTM — esta es la que alimenta el KPI card
    // "Proyección de cierre" y su % contra meta, consistente con la Tabla C.
    const proyeccionCierreIngresoTotal: number | null =
      caso !== 'solo_cerrados' && proyeccionIngresoPorAsesor.size > 0
        ? asesoresOut.reduce((acc, a) => acc + a.proyeccion_cierre_ingreso, 0)
        : totalIngresoRtmGenerado
    const pctProyeccionTotal = totalMeta !== null && proyeccionCierreIngresoTotal !== null
      ? calcularPct(proyeccionCierreIngresoTotal, totalMeta)
      : null

    let nota: string | null = null
    if (!esRealTodosLosMeses) {
      nota = esEstimadoAlgunMes
        ? `Incluye meses históricos con pesos estimados con tarifa plana ($${VALOR_ESTIMADO_ASESOR_COMERCIAL.toLocaleString('es-CO')} propio / $${VALOR_ESTIMADO_ASESOR_CONVENIO.toLocaleString('es-CO')} convenio por captación) donde no había desglose por tipo de vehículo cargado — no es cálculo de nómina.`
        : 'Incluye meses históricos calculados con tarifa vigente por tipo de vehículo — no es cálculo de nómina.'
    }

    return {
      caso,
      fecha_inicio: fechaInicio,
      fecha_fin: fechaFin,
      meses_tocados: meses,
      nota,
      // Si algún mes tocado es histórico, comision_pagada/comision_pendiente
      // por asesor puede quedar incompleta (el histórico no registra estado
      // de pago) — este flag le dice al front/PDF si el desglose es confiable.
      comision_estado_disponible: esRealTodosLosMeses,
      kpis: {
        pesos_total: totalPesos,
        meta_pesos: totalMeta,
        pct_avance: pctAvanceTotal,
        pesos_convenio: totalConvenio,
        pesos_comercial: totalComercial,
        ingreso_rtm_generado: totalIngresoRtmGenerado,
        // proyeccion_cierre (comisión) se conserva sin cambios en el dato —
        // el KPI card superior ya no la usa, ver proyeccion_cierre_ingreso.
        proyeccion_cierre: proyeccionCierreTotal,
        proyeccion_cierre_ingreso: proyeccionCierreIngresoTotal,
        pct_proyeccion: pctProyeccionTotal,
      },
      asesores: asesoresOut,
      // Si ningún asesor tiene meta en unidades, el front y el PDF ocultan
      // las columnas Meta (Veh) / Faltante (Veh).
      hay_meta_vehiculos: asesoresOut.some((a) => a.meta_vehiculos !== null),
      // Universo AMPLIADO (Comercial + Convenio) — no confundir con
      // `asesores` arriba, que solo cubre ASESOR_COMERCIAL.
      descuentosPorAsesor,
    }
  }

  /**
   * Helper compartido: resuelve asesor_id opcional del query string y, si
   * viene, valida que exista. Si no viene, los métodos de abajo agregan
   * TODOS los asesores con datos ese mes (comportamiento "todos").
   */
  private async resolveAsesorFiltro(
    request: HttpContext['request']
  ): Promise<{ asesorId: number | null; asesorNombre: string | null; error?: string }> {
    const raw = request.input('asesor_id')
    if (raw === undefined || raw === null || raw === '') {
      return { asesorId: null, asesorNombre: null }
    }
    const asesorId = Number(raw)
    if (!Number.isInteger(asesorId) || asesorId <= 0) {
      return { asesorId: null, asesorNombre: null, error: 'asesor_id inválido' }
    }
    const asesor = await AgenteCaptacion.find(asesorId)
    if (!asesor) return { asesorId: null, asesorNombre: null, error: 'asesor_id no existe' }
    return { asesorId, asesorNombre: asesor.nombre }
  }

  /**
   * GET /reportes-admin/meta-comercial/diario?mes=&anio=&asesor_id=
   * SOLO tiene sentido para meses reales (mes >= META_COMERCIAL_CORTE) —
   * el histórico del Excel es semanal, no diario. Para meses históricos
   * devuelve fuente='historico_sin_detalle_diario' y dias=[].
   * asesor_id opcional: si no viene, agrega TODOS los asesores con
   * comisiones ese mes.
   */
  public async metaComercialDiario({ request, response }: HttpContext) {
    const { mes, anio, error } = this.parseMesAnio(request)
    if (error) return response.badRequest({ message: error })

    const { asesorId, asesorNombre, error: asesorError } = await this.resolveAsesorFiltro(request)
    if (asesorError) return response.badRequest({ message: asesorError })

    const esReal = esFuenteRealComercial(mes, anio)

    const metaPesos = await this.metaPesosDelMes(asesorId, mes, anio)

    if (!esReal) {
      return response.ok({
        mes,
        anio,
        asesor_id: asesorId,
        asesor_nombre: asesorNombre,
        fuente: 'historico_sin_detalle_diario',
        nota: `El histórico cargado desde Excel es semanal, no diario — no existe detalle día a día antes de ${META_COMERCIAL_CORTE_MES}/${META_COMERCIAL_CORTE_ANIO}. Usa la pestaña Semanal para este mes.`,
        meta_pesos: metaPesos,
        dias: [],
      })
    }

    // Ingreso RTM Generado por día — unidades RTM logradas (comisiones) ×
    // Costo Base, NO monto_asesor (comisión pagada, otra cosa). Ver
    // calcularIngresoRtmGeneradoPorAsesorPorDia() para el detalle de fuente.
    const fechaInicioMes = DateTime.fromObject({ year: anio, month: mes, day: 1 }).toISODate() as string
    const fechaFinMes = (
      DateTime.fromObject({ year: anio, month: mes, day: 1 }).endOf('month').toISODate()
    ) as string
    const ingresoPorDia = await calcularIngresoRtmGeneradoPorAsesorPorDia(
      asesorId ? [asesorId] : null,
      fechaInicioMes,
      fechaFinMes
    )

    const diasDelMes = DateTime.fromObject({ year: anio, month: mes }).daysInMonth as number
    let acumConvenio = 0
    let acumComercial = 0
    const dias = []
    for (let d = 1; d <= diasDelMes; d++) {
      const fechaStr = DateTime.fromObject({ year: anio, month: mes, day: d }).toISODate() as string
      const porAsesorDelDia = ingresoPorDia.get(fechaStr)
      let convenio = 0
      let comercial = 0
      let cantidadConvenio = 0
      let cantidadComercial = 0
      let motos = 0
      let carros = 0
      if (porAsesorDelDia) {
        for (const ing of porAsesorDelDia.values()) {
          convenio += ing.convenio.pesosMotos + ing.convenio.pesosVehiculos
          comercial += ing.comercial.pesosMotos + ing.comercial.pesosVehiculos
          cantidadConvenio += ing.convenio.motos + ing.convenio.vehiculos
          cantidadComercial += ing.comercial.motos + ing.comercial.vehiculos
          motos += ing.convenio.motos + ing.comercial.motos
          carros += ing.convenio.vehiculos + ing.comercial.vehiculos
        }
      }
      acumConvenio += convenio
      acumComercial += comercial
      const acumuladoTotal = acumConvenio + acumComercial
      dias.push({
        fecha: fechaStr,
        cantidad_total: motos + carros,
        cantidad_motos: motos,
        cantidad_carros: carros,
        cantidad_convenio: cantidadConvenio,
        cantidad_comercial: cantidadComercial,
        pesos_convenio: convenio,
        pesos_comercial: comercial,
        pesos_total: convenio + comercial,
        acumulado_convenio: acumConvenio,
        acumulado_comercial: acumComercial,
        acumulado_total: acumuladoTotal,
        pct_vs_meta: calcularPct(acumuladoTotal, metaPesos ?? 0),
      })
    }

    return response.ok({
      mes,
      anio,
      asesor_id: asesorId,
      asesor_nombre: asesorNombre,
      fuente: 'real',
      nota: null,
      meta_pesos: metaPesos,
      dias,
    })
  }

  /**
   * Semanas históricas (mes < corte comercial) con pesos por tipo
   * (convenio/comercial), prorrateando el total mensual real por tipo de
   * vehículo (historico_comercial_vehiculo_mensual) según la proporción de
   * cantidad semanal de cada asesor sobre su total mensual — o, si el
   * asesor/mes no tiene fila de detalle, con la tarifa plana estimada
   * (VALOR_ESTIMADO_ASESOR_*), igual que antes. Compartido por
   * metaComercialSemanal y metaComercialProyectado (rama histórica) para no
   * duplicar el prorrateo.
   *
   * esEstimado=true solo cuando NINGÚN asesor relevante tiene fila de
   * detalle ese mes (todo cae a tarifa plana). Con datos mixtos (algunos
   * asesores con detalle, otros sin) se reporta false — no ocurre hoy
   * (feb-may tienen cobertura completa) pero queda documentado por si un
   * asesor nuevo se agrega sin su detalle de vehículo.
   */
  private async calcularSemanasHistoricas(
    asesorId: number | null,
    mes: number,
    anio: number
  ): Promise<{
    semanas: {
      inicio: string
      fin: string
      cantidadConvenio: number
      cantidadComercial: number
      pesosConvenio: number
      pesosComercial: number
      cantidadMotos: number | null
      cantidadCarros: number | null
    }[]
    esEstimado: boolean
    cantidadVehiculoDisponible: boolean
  }> {
    const query = Database.from('historico_comercial_asesor')
      .whereRaw(sqlAsesorDeLaSede('historico_comercial_asesor.asesor_id'))
      .whereRaw('MONTH(fecha_inicio) = ? AND YEAR(fecha_inicio) = ?', [mes, anio])
      .select(
        'asesor_id',
        Database.raw("DATE_FORMAT(fecha_inicio, '%Y-%m-%d') as fecha_inicio"),
        Database.raw("DATE_FORMAT(fecha_fin, '%Y-%m-%d') as fecha_fin"),
        'tipo',
        'cantidad'
      )
    if (asesorId) query.andWhere('asesor_id', asesorId)

    const rows = (await query) as {
      asesor_id: number
      fecha_inicio: string
      fecha_fin: string
      tipo: string
      cantidad: number
    }[]

    const perAsesorSemana = new Map<
      number,
      Map<string, { inicio: string; fin: string; convenio: number; comercial: number }>
    >()
    const perAsesorMesTotal = new Map<number, { convenio: number; comercial: number }>()

    for (const r of rows) {
      const id = Number(r.asesor_id)
      const cantidad = Number(r.cantidad)

      if (!perAsesorSemana.has(id)) perAsesorSemana.set(id, new Map())
      const semanasAsesor = perAsesorSemana.get(id)!
      if (!semanasAsesor.has(r.fecha_inicio)) {
        semanasAsesor.set(r.fecha_inicio, {
          inicio: r.fecha_inicio,
          fin: r.fecha_fin,
          convenio: 0,
          comercial: 0,
        })
      }
      const s = semanasAsesor.get(r.fecha_inicio)!
      const totalAsesor = perAsesorMesTotal.get(id) ?? { convenio: 0, comercial: 0 }

      if (r.tipo === 'ASESOR_CONVENIO') {
        s.convenio += cantidad
        totalAsesor.convenio += cantidad
      } else {
        s.comercial += cantidad
        totalAsesor.comercial += cantidad
      }
      perAsesorMesTotal.set(id, totalAsesor)
    }

    const asesorIds = Array.from(perAsesorMesTotal.keys())
    const vehiculoMap = new Map<
      number,
      {
        livianosConvenio: number
        motosConvenio: number
        livianosPropio: number
        motosPropio: number
        tarifaCarro: number
        tarifaMoto: number
      }
    >()

    if (asesorIds.length > 0) {
      const detalleRows = (await Database.from('historico_comercial_vehiculo_mensual')
        .whereRaw(sqlAsesorDeLaSede('historico_comercial_vehiculo_mensual.asesor_id'))
        .whereIn('asesor_id', asesorIds)
        .where({ mes, anio })
        .select(
          'asesor_id',
          'livianos_convenio',
          'motos_convenio',
          'livianos_propio',
          'motos_propio',
          'tarifa_carro',
          'tarifa_moto'
        )) as any[]

      for (const r of detalleRows) {
        vehiculoMap.set(Number(r.asesor_id), {
          livianosConvenio: Number(r.livianos_convenio),
          motosConvenio: Number(r.motos_convenio),
          livianosPropio: Number(r.livianos_propio),
          motosPropio: Number(r.motos_propio),
          tarifaCarro: Number(r.tarifa_carro),
          tarifaMoto: Number(r.tarifa_moto),
        })
      }
    }

    const cantidadVehiculoDisponible = vehiculoMap.size > 0

    const semanaAgregada = new Map<
      string,
      {
        inicio: string
        fin: string
        cantidadConvenio: number
        cantidadComercial: number
        pesosConvenio: number
        pesosComercial: number
        cantidadMotos: number | null
        cantidadCarros: number | null
      }
    >()

    for (const [id, semanasAsesor] of perAsesorSemana) {
      const totalAsesor = perAsesorMesTotal.get(id)!
      const detalle = vehiculoMap.get(id)

      for (const s of semanasAsesor.values()) {
        let pesosConvenio: number
        let pesosComercial: number
        let motos: number | null = null
        let carros: number | null = null

        // Proporción de esta semana sobre el total del mes, por tipo —
        // misma proporción usada para prorratear pesos y para prorratear
        // motos/carros (no hay detalle semanal de vehículo, solo mensual).
        const ratioConvenio = totalAsesor.convenio > 0 ? s.convenio / totalAsesor.convenio : 0
        const ratioComercial = totalAsesor.comercial > 0 ? s.comercial / totalAsesor.comercial : 0

        if (detalle) {
          pesosConvenio =
            (detalle.livianosConvenio * detalle.tarifaCarro + detalle.motosConvenio * detalle.tarifaMoto) *
            ratioConvenio
          pesosComercial =
            (detalle.livianosPropio * detalle.tarifaCarro + detalle.motosPropio * detalle.tarifaMoto) *
            ratioComercial
          motos = detalle.motosConvenio * ratioConvenio + detalle.motosPropio * ratioComercial
          carros = detalle.livianosConvenio * ratioConvenio + detalle.livianosPropio * ratioComercial
        } else {
          pesosConvenio = s.convenio * VALOR_ESTIMADO_ASESOR_CONVENIO
          pesosComercial = s.comercial * VALOR_ESTIMADO_ASESOR_COMERCIAL
        }

        if (!semanaAgregada.has(s.inicio)) {
          semanaAgregada.set(s.inicio, {
            inicio: s.inicio,
            fin: s.fin,
            cantidadConvenio: 0,
            cantidadComercial: 0,
            pesosConvenio: 0,
            pesosComercial: 0,
            cantidadMotos: cantidadVehiculoDisponible ? 0 : null,
            cantidadCarros: cantidadVehiculoDisponible ? 0 : null,
          })
        }
        const acc = semanaAgregada.get(s.inicio)!
        acc.cantidadConvenio += s.convenio
        acc.cantidadComercial += s.comercial
        acc.pesosConvenio += pesosConvenio
        acc.pesosComercial += pesosComercial
        if (acc.cantidadMotos !== null) acc.cantidadMotos += motos ?? 0
        if (acc.cantidadCarros !== null) acc.cantidadCarros += carros ?? 0
      }
    }

    // Redondear motos/carros a ENTEROS acá, una sola vez por semana — así
    // cantidad_total (motos + carros) en metaComercialSemanal siempre cuadra
    // exacto contra las dos columnas ya redondeadas, sin decimales sueltos
    // ni descuadres por redondear cada columna por separado en otro punto.
    const semanas = Array.from(semanaAgregada.values())
      .sort((a, b) => a.inicio.localeCompare(b.inicio))
      .map((s) => ({
        ...s,
        cantidadMotos: s.cantidadMotos !== null ? Math.round(s.cantidadMotos) : null,
        cantidadCarros: s.cantidadCarros !== null ? Math.round(s.cantidadCarros) : null,
      }))

    return { semanas, esEstimado: vehiculoMap.size === 0, cantidadVehiculoDisponible }
  }

  /**
   * GET /reportes-admin/meta-comercial/semanal?mes=&anio=&asesor_id=
   * Funciona para AMBAS fuentes:
   *  - histórico: lee historico_comercial_asesor y prorratea el total
   *    mensual real por tipo de vehículo (calcularSemanasHistoricas) cuando
   *    exista detalle; si no, tarifa plana estimada.
   *  - real: agrupa comisiones por semana con semanaSabadoViernes().
   *
   * Cada semana trae DOS comparaciones contra la meta, para que la tabla no
   * confunda "esta semana sola no llega al 100%" con "el mes va mal":
   *  - pesos_total / pct_vs_meta: aporte de ESA semana únicamente.
   *  - acumulado_total / pct_acumulado_vs_meta: suma corrida desde el inicio
   *    del mes — en la última semana coincide exactamente con el total y el
   *    % de metaComercialResumen para ese asesor/mes.
   */
  public async metaComercialSemanal({ request, response }: HttpContext) {
    const { mes, anio, error } = this.parseMesAnio(request)
    if (error) return response.badRequest({ message: error })

    const { asesorId, asesorNombre, error: asesorError } = await this.resolveAsesorFiltro(request)
    if (asesorError) return response.badRequest({ message: asesorError })

    const esReal = esFuenteRealComercial(mes, anio)
    const metaPesos = await this.metaPesosDelMes(asesorId, mes, anio)

    const semanas: {
      inicio: string
      fin: string
      cantidad_convenio: number | null
      cantidad_comercial: number | null
      cantidad_total: number | null
      cantidad_motos: number | null
      cantidad_carros: number | null
      pesos_convenio: number
      pesos_comercial: number
      pesos_total: number
      pct_vs_meta: number | null
      acumulado_convenio: number
      acumulado_comercial: number
      acumulado_total: number
      pct_acumulado_vs_meta: number | null
    }[] = []

    if (esReal) {
      // Ingreso RTM Generado por día — unidades RTM logradas (comisiones),
      // re-agrupado en semanas sábado-viernes en JS. Ver
      // calcularIngresoRtmGeneradoPorAsesorPorDia() para el detalle de fuente.
      const fechaInicioMes = DateTime.fromObject({ year: anio, month: mes, day: 1 }).toISODate() as string
      const fechaFinMes = (
        DateTime.fromObject({ year: anio, month: mes, day: 1 }).endOf('month').toISODate()
      ) as string
      const ingresoPorDia = await calcularIngresoRtmGeneradoPorAsesorPorDia(
        asesorId ? [asesorId] : null,
        fechaInicioMes,
        fechaFinMes
      )

      const semanasMap = new Map<
        string,
        { inicio: string; fin: string; convenio: number; comercial: number; motos: number; carros: number }
      >()
      for (const [fechaStr, porAsesorDelDia] of ingresoPorDia) {
        let convenio = 0
        let comercial = 0
        let motos = 0
        let carros = 0
        for (const ing of porAsesorDelDia.values()) {
          convenio += ing.convenio.pesosMotos + ing.convenio.pesosVehiculos
          comercial += ing.comercial.pesosMotos + ing.comercial.pesosVehiculos
          motos += ing.convenio.motos + ing.comercial.motos
          carros += ing.convenio.vehiculos + ing.comercial.vehiculos
        }
        const { inicio, fin } = semanaSabadoViernes(DateTime.fromISO(fechaStr))
        const key = inicio.toISODate() as string
        if (!semanasMap.has(key)) {
          semanasMap.set(key, {
            inicio: key,
            fin: fin.toISODate() as string,
            convenio: 0,
            comercial: 0,
            motos: 0,
            carros: 0,
          })
        }
        const s = semanasMap.get(key)!
        s.convenio += convenio
        s.comercial += comercial
        s.motos += motos
        s.carros += carros
      }

      let acumConvenioReal = 0
      let acumComercialReal = 0
      for (const s of Array.from(semanasMap.values()).sort((a, b) => a.inicio.localeCompare(b.inicio))) {
        const total = s.convenio + s.comercial
        acumConvenioReal += s.convenio
        acumComercialReal += s.comercial
        const acumuladoTotal = acumConvenioReal + acumComercialReal
        semanas.push({
          inicio: s.inicio,
          fin: s.fin,
          cantidad_convenio: null,
          cantidad_comercial: null,
          cantidad_total: s.motos + s.carros,
          cantidad_motos: s.motos,
          cantidad_carros: s.carros,
          pesos_convenio: s.convenio,
          pesos_comercial: s.comercial,
          pesos_total: total,
          pct_vs_meta: calcularPct(total, metaPesos ?? 0),
          acumulado_convenio: acumConvenioReal,
          acumulado_comercial: acumComercialReal,
          acumulado_total: acumuladoTotal,
          pct_acumulado_vs_meta: calcularPct(acumuladoTotal, metaPesos ?? 0),
        })
      }
    }

    let esEstimadoHistorico = true
    let cantidadVehiculoEstimada = false
    if (!esReal) {
      const {
        semanas: semanasCalc,
        esEstimado,
        cantidadVehiculoDisponible,
      } = await this.calcularSemanasHistoricas(asesorId, mes, anio)
      esEstimadoHistorico = esEstimado
      // El desglose moto/carro histórico SIEMPRE es prorrateado (solo hay
      // detalle mensual, no semanal) — a diferencia de pesos, que puede ser
      // "real" cuando existe historico_comercial_vehiculo_mensual. Se marca
      // aparte para no confundirlo con el conteo exacto de meses reales.
      cantidadVehiculoEstimada = cantidadVehiculoDisponible

      let acumConvenioHist = 0
      let acumComercialHist = 0
      for (const s of semanasCalc) {
        const total = s.pesosConvenio + s.pesosComercial
        acumConvenioHist += s.pesosConvenio
        acumComercialHist += s.pesosComercial
        const acumuladoTotal = acumConvenioHist + acumComercialHist
        semanas.push({
          inicio: s.inicio,
          fin: s.fin,
          cantidad_convenio: s.cantidadConvenio,
          cantidad_comercial: s.cantidadComercial,
          cantidad_total:
            s.cantidadMotos !== null && s.cantidadCarros !== null
              ? s.cantidadMotos + s.cantidadCarros
              : null,
          cantidad_motos: s.cantidadMotos,
          cantidad_carros: s.cantidadCarros,
          pesos_convenio: s.pesosConvenio,
          pesos_comercial: s.pesosComercial,
          pesos_total: total,
          pct_vs_meta: calcularPct(total, metaPesos ?? 0),
          acumulado_convenio: acumConvenioHist,
          acumulado_comercial: acumComercialHist,
          acumulado_total: acumuladoTotal,
          pct_acumulado_vs_meta: calcularPct(acumuladoTotal, metaPesos ?? 0),
        })
      }
    }

    return response.ok({
      mes,
      anio,
      asesor_id: asesorId,
      asesor_nombre: asesorNombre,
      fuente: esReal ? 'real' : 'historico',
      es_estimado: esReal ? false : esEstimadoHistorico,
      cantidad_vehiculo_estimada: esReal ? false : cantidadVehiculoEstimada,
      meta_pesos: metaPesos,
      semanas,
    })
  }

  /**
   * GET /reportes-admin/meta-comercial/proyectado?mes=&anio=&asesor_id=
   *  - mes >= corte (mes real en curso) → mismo patrón que
   *    metaMensualProyectado: promedio de lo transcurrido, proyección a fin
   *    de mes, granularidad diaria (reutiliza la agregación de
   *    metaComercialDiario).
   *  - mes < corte (histórico, ya cerrado) → NO se proyecta: el mes ya
   *    terminó, así que "proyeccion_cierre" es simplemente el total
   *    real/estimado ya conocido (calcularSemanasHistoricas), no una
   *    extrapolación. Granularidad semanal (no hay detalle diario).
   */
  public async metaComercialProyectado({ request, response }: HttpContext) {
    const { mes, anio, error } = this.parseMesAnio(request)
    if (error) return response.badRequest({ message: error })

    const { asesorId, asesorNombre, error: asesorError } = await this.resolveAsesorFiltro(request)
    if (asesorError) return response.badRequest({ message: asesorError })

    const esReal = esFuenteRealComercial(mes, anio)
    const metaPesos = await this.metaPesosDelMes(asesorId, mes, anio)
    const diasDelMes = DateTime.fromObject({ year: anio, month: mes }).daysInMonth as number

    if (esReal) {
      // Ingreso RTM Generado por día — unidades RTM logradas (comisiones).
      // Ver calcularIngresoRtmGeneradoPorAsesorPorDia() para el detalle de fuente.
      const fechaInicioMes = DateTime.fromObject({ year: anio, month: mes, day: 1 }).toISODate() as string
      const fechaFinMes = (
        DateTime.fromObject({ year: anio, month: mes, day: 1 }).endOf('month').toISODate()
      ) as string
      const ingresoPorDia = await calcularIngresoRtmGeneradoPorAsesorPorDia(
        asesorId ? [asesorId] : null,
        fechaInicioMes,
        fechaFinMes
      )
      const porDia = new Map<string, number>()
      for (const [fechaStr, porAsesorDelDia] of ingresoPorDia) {
        let total = 0
        for (const ing of porAsesorDelDia.values()) {
          total +=
            ing.convenio.pesosMotos +
            ing.convenio.pesosVehiculos +
            ing.comercial.pesosMotos +
            ing.comercial.pesosVehiculos
        }
        porDia.set(fechaStr, total)
      }

      const now = DateTime.now()
      const esMesActual = mes === now.month && anio === now.year
      const diasTranscurridos = esMesActual ? now.day : diasDelMes

      let acumulado = 0
      const periodos = []
      for (let d = 1; d <= diasTranscurridos; d++) {
        const fechaStr = DateTime.fromObject({ year: anio, month: mes, day: d }).toISODate() as string
        acumulado += porDia.get(fechaStr) ?? 0
        periodos.push({
          etiqueta: fechaStr,
          acumulado,
          promedio: Math.round((acumulado / d) * 100) / 100,
          proyeccion: Math.round((acumulado / d) * diasDelMes),
        })
      }

      const ultimo = periodos[periodos.length - 1] ?? null
      const proyeccionCierre = ultimo?.proyeccion ?? 0

      return response.ok({
        mes,
        anio,
        asesor_id: asesorId,
        asesor_nombre: asesorNombre,
        fuente: 'real',
        granularidad: 'diaria',
        meta_pesos: metaPesos,
        periodos_transcurridos: diasTranscurridos,
        periodos_totales: diasDelMes,
        resumen: ultimo
          ? {
              promedio_por_periodo: ultimo.promedio,
              proyeccion_cierre: proyeccionCierre,
              pct_proyeccion: calcularPct(proyeccionCierre, metaPesos ?? 0),
            }
          : null,
        periodos,
      })
    }

    // ── Histórico: granularidad semanal, mes ya cerrado → NO se
    // extrapola. Se muestra el total real/estimado ya conocido (mismo
    // prorrateo real por vehículo que Semanal/Resumen cuando hay detalle).
    const { semanas: semanasCalc, esEstimado } = await this.calcularSemanasHistoricas(
      asesorId,
      mes,
      anio
    )
    const semanasTotalesMes = Math.ceil(diasDelMes / 7)

    let acumulado = 0
    const periodos = semanasCalc.map((s, idx) => {
      acumulado += s.pesosConvenio + s.pesosComercial
      const n = idx + 1
      return {
        etiqueta: `${s.inicio} — ${s.fin}`,
        acumulado,
        promedio: Math.round(acumulado / n),
        proyeccion: acumulado,
      }
    })

    const ultimo = periodos[periodos.length - 1] ?? null
    const totalFinal = ultimo?.acumulado ?? 0

    return response.ok({
      mes,
      anio,
      asesor_id: asesorId,
      asesor_nombre: asesorNombre,
      fuente: 'historico',
      granularidad: 'semanal',
      es_estimado: esEstimado,
      nota: 'Mes histórico ya cerrado — se muestra el total real/estimado ya conocido, no una proyección.',
      meta_pesos: metaPesos,
      periodos_transcurridos: semanasCalc.length,
      periodos_totales: semanasTotalesMes,
      resumen: ultimo
        ? {
            promedio_por_periodo: ultimo.promedio,
            proyeccion_cierre: totalFinal,
            pct_proyeccion: calcularPct(totalFinal, metaPesos ?? 0),
          }
        : null,
      periodos,
    })
  }

  /**
   * GET /reportes-admin/meta-comercial/detalle-vehiculo?mes=&anio=&asesor_id=
   * Desglose por tipo de vehículo (livianos/motos × convenio/propio) para UN
   * asesor puntual. asesor_id es OBLIGATORIO: esta vista no tiene sentido
   * agregada para "todos los asesores" (mezclaría categorías de personas
   * distintas).
   *
   *  - mes >= corte (real): calculado en vivo desde `comisiones` — la tabla
   *    ya trae `tipo_vehiculo` (MOTO/VEHICULO) por fila, y `convenio_id`
   *    (NULL = captación propia, no NULL = referida por convenio) separa
   *    convenio/propio sin necesidad de cruzar con turnos_rtms. `tarifa` va
   *    null por categoría (son montos reales de comisión, no cantidad ×
   *    tarifa plana). Siempre `disponible:true` para meses reales (aunque
   *    algún asesor tenga 0 en todas las categorías ese mes).
   *  - mes < corte (histórico): leído directo de
   *    historico_comercial_vehiculo_mensual (feb-may/2026 hoy). Si el
   *    asesor/mes no tiene fila cargada ahí, responde `disponible:false` —
   *    el frontend debe simplemente no mostrar la sección, sin tabla vacía
   *    ni error.
   */
  public async metaComercialDetalleVehiculo({ request, response }: HttpContext) {
    const { mes, anio, error } = this.parseMesAnio(request)
    if (error) return response.badRequest({ message: error })

    const asesorIdRaw = request.input('asesor_id')
    const asesorId = Number(asesorIdRaw)
    if (!asesorIdRaw || !Number.isInteger(asesorId) || asesorId <= 0) {
      return response.badRequest({ message: 'asesor_id es obligatorio para este reporte' })
    }
    const asesor = await AgenteCaptacion.find(asesorId)
    if (!asesor) return response.badRequest({ message: 'asesor_id no existe' })

    const metaPesos = await this.metaPesosDelMes(asesorId, mes, anio)

    if (esFuenteRealComercial(mes, anio)) {
      // Meses reales: Ingreso RTM Generado (cantidad de unidades RTM
      // LOGRADAS × Costo Base), misma función compartida que
      // metaComercialResumen(): calcularIngresoRtmGeneradoPorAsesor(), que
      // desde 2026-09-04 cuenta sobre `comisiones` (contarUnidadesRtmPorAsesor)
      // — NO facturacion_tickets. El razonamiento anterior ("comisiones
      // subestima: ~20 filas vs ~114 vehículos reales para un mismo
      // asesor/mes") resultó estar basado en datos 100% sintéticos de dos
      // seeders desconectados entre sí en la BD local compartida — nunca
      // reflejó un patrón real del negocio (verificado con datos reales de
      // junio 2026: 19 comisiones reales vs 104-114 tickets fantasma sin
      // comisión asociada). Ver diagnóstico completo en
      // MAPA_DEL_SISTEMA_BACKEND.md. cantidad y pesos siguen saliendo de la
      // MISMA fuente para que "pesos = cantidad × tarifa" siga siendo exacto.
      const fechaInicioMes = DateTime.fromObject({ year: anio, month: mes, day: 1 }).toISODate() as string
      const fechaFinMes = (
        DateTime.fromObject({ year: anio, month: mes, day: 1 }).endOf('month').toISODate()
      ) as string
      const ingresoMap = await calcularIngresoRtmGeneradoPorAsesor([asesorId], fechaInicioMes, fechaFinMes)
      const ing = ingresoMap.get(asesorId) ?? {
        costoBaseMoto: 0,
        costoBaseVehiculo: 0,
        convenio: { motos: 0, vehiculos: 0, pesosMotos: 0, pesosVehiculos: 0 },
        comercial: { motos: 0, vehiculos: 0, pesosMotos: 0, pesosVehiculos: 0 },
      }

      const categorias = [
        { categoria: 'Livianos Convenio', cantidad: ing.convenio.vehiculos, tarifa: ing.costoBaseVehiculo, pesos: ing.convenio.pesosVehiculos },
        { categoria: 'Motos Convenio', cantidad: ing.convenio.motos, tarifa: ing.costoBaseMoto, pesos: ing.convenio.pesosMotos },
        { categoria: 'Livianos Propio', cantidad: ing.comercial.vehiculos, tarifa: ing.costoBaseVehiculo, pesos: ing.comercial.pesosVehiculos },
        { categoria: 'Motos Propio', cantidad: ing.comercial.motos, tarifa: ing.costoBaseMoto, pesos: ing.comercial.pesosMotos },
      ]

      const total = {
        cantidad: categorias.reduce((acc, c) => acc + c.cantidad, 0),
        pesos: categorias.reduce((acc, c) => acc + c.pesos, 0),
      }

      return response.ok({
        mes,
        anio,
        asesor_id: asesorId,
        asesor_nombre: asesor.nombre,
        fuente: 'real',
        disponible: true,
        categorias,
        total,
        meta_pesos: metaPesos,
      })
    }

    const fila = (await Database.from('historico_comercial_vehiculo_mensual')
      .whereRaw(sqlAsesorDeLaSede('historico_comercial_vehiculo_mensual.asesor_id'))
      .where({ asesor_id: asesorId, mes, anio })
      .first()) as
      | {
          livianos_convenio: number
          motos_convenio: number
          livianos_propio: number
          motos_propio: number
          tarifa_carro: string
          tarifa_moto: string
        }
      | undefined

    if (!fila) {
      return response.ok({
        mes,
        anio,
        asesor_id: asesorId,
        asesor_nombre: asesor.nombre,
        fuente: 'historico',
        disponible: false,
        categorias: null,
        total: null,
        meta_pesos: null,
      })
    }

    const tarifaCarro = Number(fila.tarifa_carro)
    const tarifaMoto = Number(fila.tarifa_moto)

    const categorias = [
      {
        categoria: 'Livianos Convenio',
        cantidad: Number(fila.livianos_convenio),
        tarifa: tarifaCarro,
        pesos: Number(fila.livianos_convenio) * tarifaCarro,
      },
      {
        categoria: 'Motos Convenio',
        cantidad: Number(fila.motos_convenio),
        tarifa: tarifaMoto,
        pesos: Number(fila.motos_convenio) * tarifaMoto,
      },
      {
        categoria: 'Livianos Propio',
        cantidad: Number(fila.livianos_propio),
        tarifa: tarifaCarro,
        pesos: Number(fila.livianos_propio) * tarifaCarro,
      },
      {
        categoria: 'Motos Propio',
        cantidad: Number(fila.motos_propio),
        tarifa: tarifaMoto,
        pesos: Number(fila.motos_propio) * tarifaMoto,
      },
    ]

    const total = {
      cantidad: categorias.reduce((acc, c) => acc + c.cantidad, 0),
      pesos: categorias.reduce((acc, c) => acc + c.pesos, 0),
    }

    return response.ok({
      mes,
      anio,
      asesor_id: asesorId,
      asesor_nombre: asesor.nombre,
      fuente: 'historico',
      disponible: true,
      categorias,
      total,
      meta_pesos: metaPesos,
    })
  }

  /**
   * GET /reportes-admin/meta-comercial/ingreso-real-dateo?mes=&anio=&asesor_id=
   * Ingreso real de caja generado por cada dateo EXITOSO de UN asesor
   * puntual (asesor_id es obligatorio). Cruce dateo → factura vía
   * captacion_dateos.consumido_turno_id = facturacion_tickets.turno_id
   * (facturacion_tickets.dateo_id casi no se usa — 1/82 casos en los datos
   * actuales, no sirve como cruce confiable), filtrando
   * facturacion_tickets.estado = 'CONFIRMADA'. El ingreso reportado es
   * facturacion_tickets.total (ya neto del descuento aplicado), NO
   * comisiones.monto_asesor (eso es el pago al asesor, otra cosa).
   *
   * Expone tanto el descuento de catálogo (descuento_monto_aplicado) como el
   * verificado (total_sin_descuento - total): en este entorno de pruebas el
   * stub de OCR nunca restó realmente el descuento, así que
   * total_sin_descuento == total en todos los casos sembrados aunque
   * descuento_monto_aplicado sea > 0. Se exponen ambos valores para que la
   * discrepancia sea visible en vez de ocultarla.
   */
  public async metaComercialIngresoRealDateo({ request, response }: HttpContext) {
    const { mes, anio, error } = this.parseMesAnio(request)
    if (error) return response.badRequest({ message: error })

    const asesorIdRaw = request.input('asesor_id')
    const asesorId = Number(asesorIdRaw)
    if (!asesorIdRaw || !Number.isInteger(asesorId) || asesorId <= 0) {
      return response.badRequest({ message: 'asesor_id es obligatorio para este reporte' })
    }
    const asesor = await AgenteCaptacion.find(asesorId)
    if (!asesor) return response.badRequest({ message: 'asesor_id no existe' })

    const rows = (await Database.from('captacion_dateos as cd')
      .where((q) => aplicarSede(q, 'cd.sede_id'))
      .innerJoin('facturacion_tickets as ft', 'ft.turno_id', 'cd.consumido_turno_id')
      .leftJoin('descuentos as d', 'd.id', 'ft.descuento_id')
      .leftJoin('comisiones as com', (q) => {
        q.on('com.captacion_dateo_id', 'cd.id').andOnVal('com.es_config', false)
      })
      .where('ft.estado', 'CONFIRMADA')
      .where('ft.servicio_codigo', 'RTM')
      .where('cd.resultado', 'EXITOSO')
      .whereIn('cd.canal', ['ASESOR_COMERCIAL', 'ASESOR_CONVENIO'])
      .where('cd.agente_id', asesorId)
      .whereRaw('MONTH(cd.created_at) = ? AND YEAR(cd.created_at) = ?', [mes, anio])
      .select(
        'cd.id as dateo_id',
        'cd.created_at as fecha',
        'cd.convenio_id as convenio_id',
        'ft.tipo_vehiculo as tipo_vehiculo',
        'ft.total as total',
        'ft.total_sin_descuento as total_sin_descuento',
        'ft.descuento_id as descuento_id',
        'ft.descuento_monto_aplicado as descuento_monto_aplicado',
        'd.nombre as descuento_nombre',
        'ft.consecutivo_descuento as consecutivo_descuento',
        'ft.placa as placa',
        'com.monto_asesor as monto_asesor',
        'com.estado as comision_estado'
      )
      .orderBy('cd.created_at', 'asc')) as {
      dateo_id: number
      fecha: Date | string
      convenio_id: number | null
      tipo_vehiculo: string | null
      total: string | null
      total_sin_descuento: string | null
      descuento_id: number | null
      descuento_monto_aplicado: string | null
      descuento_nombre: string | null
      consecutivo_descuento: string | null
      placa: string | null
      monto_asesor: string | null
      comision_estado: string | null
    }[]

    const detalle = rows.map((r) => {
      const ingresoReal = Number(r.total) || 0
      const totalSinDescuento =
        r.total_sin_descuento === null ? ingresoReal : Number(r.total_sin_descuento)

      return {
        dateo_id: r.dateo_id,
        fecha: DateTime.fromJSDate(new Date(r.fecha)).toISODate(),
        tipo_captacion: (r.convenio_id === null ? 'NUEVO_DIRECTO' : 'CONVENIO') as
          | 'NUEVO_DIRECTO'
          | 'CONVENIO',
        tipo_vehiculo: tipoVehiculoCarroMoto(r.tipo_vehiculo),
        ingreso_real: ingresoReal,
        tuvo_descuento: r.descuento_id !== null,
        descuento_nombre: r.descuento_nombre,
        descuento_monto: r.descuento_monto_aplicado === null ? 0 : Number(r.descuento_monto_aplicado),
        descuento_verificado: Math.round((totalSinDescuento - ingresoReal) * 100) / 100,
        consecutivo_descuento: r.consecutivo_descuento ?? null,
        placa: r.placa,
        // Valor crudo tal como está en comisiones — incluye comisiones ANULADAS
        // (se excluyen solo de los acumulados, no de esta columna individual).
        comision_asesor: r.monto_asesor === null ? null : Number(r.monto_asesor),
        // Expuesto para que el frontend pueda replicar la misma exclusión al
        // recalcular los acumulados sobre un subconjunto filtrado en memoria.
        comision_anulada: r.comision_estado === 'ANULADA',
      }
    })

    const acumulado = {
      nuevo_directo: { cantidad: 0, ingreso_real: 0, comision_asesor_total: 0 },
      convenio: { cantidad: 0, ingreso_real: 0, comision_asesor_total: 0 },
      total: { cantidad: 0, ingreso_real: 0, comision_asesor_total: 0 },
    }
    for (const fila of detalle) {
      const bucket = fila.tipo_captacion === 'CONVENIO' ? acumulado.convenio : acumulado.nuevo_directo
      bucket.cantidad += 1
      bucket.ingreso_real += fila.ingreso_real
      acumulado.total.cantidad += 1
      acumulado.total.ingreso_real += fila.ingreso_real

      // Comisiones ANULADAS no se le pagan al asesor: se excluyen de los acumulados.
      if (fila.comision_asesor !== null && !fila.comision_anulada) {
        bucket.comision_asesor_total += fila.comision_asesor
        acumulado.total.comision_asesor_total += fila.comision_asesor
      }
    }

    const resumenDescuentosPorNombre = new Map<string, { cantidad: number; monto_total: number }>()
    for (const fila of detalle) {
      if (!fila.tuvo_descuento) continue
      const nombre = fila.descuento_nombre ?? 'Sin nombre'
      const actual = resumenDescuentosPorNombre.get(nombre) ?? { cantidad: 0, monto_total: 0 }
      actual.cantidad += 1
      actual.monto_total += fila.descuento_monto
      resumenDescuentosPorNombre.set(nombre, actual)
    }

    const resumenDescuentosPorTipo = Array.from(resumenDescuentosPorNombre.entries())
      .map(([descuento_nombre, v]) => ({
        descuento_nombre,
        cantidad: v.cantidad,
        monto_total: Math.round(v.monto_total * 100) / 100,
      }))
      .sort((a, b) => b.monto_total - a.monto_total)

    const resumenDescuentosTotal = resumenDescuentosPorTipo.reduce(
      (acc, r) => {
        acc.cantidad += r.cantidad
        acc.monto_total += r.monto_total
        return acc
      },
      { cantidad: 0, monto_total: 0 }
    )

    return response.ok({
      mes,
      anio,
      asesor_id: asesorId,
      asesor_nombre: asesor.nombre,
      detalle,
      acumulado,
      resumen_descuentos: {
        por_tipo: resumenDescuentosPorTipo,
        total: resumenDescuentosTotal,
      },
    })
  }

  /**
   * Meta en pesos del mes: si asesorId viene, la meta puntual de ese
   * asesor; si no viene (modo "todos"), la SUMA de las metas de todos los
   * asesores con fila configurada ese mes. null si no hay ninguna meta.
   */
  private async metaPesosDelMes(
    asesorId: number | null,
    mes: number,
    anio: number
  ): Promise<number | null> {
    const metas = await resolverMetasAsesores(asesorId ? [asesorId] : null, mes, anio)
    if (metas.size === 0) return null
    let total = 0
    for (const m of metas.values()) total += m.metaPesos
    return total
  }

  /**
   * GET /reportes-admin/super-informe/pdf?fecha_inicio=&fecha_fin=
   * Súper Informe consolidado: portada + 9 secciones (Meta Mensual, Meta
   * Comercial por Asesor, Ingresos por Canal, Servicios (RTM), Retención
   * de Clientes, Descuentos, Producción por Líder, Resumen contable RTM y
   * servicios, Telemercadeo). Reutiliza exactamente
   * los mismos compute*() ya verificados contra cada reporte individual —
   * no recalcula nada por su cuenta (salvo el rango anterior de Ingresos
   * por Canal, usado solo para el comparativo).
   */
  public async superInformePdf({ request, response, auth }: HttpContext) {
    const { fechaInicio, fechaFin, error } = parseRangoFechas(request)
    if (error) return response.badRequest({ message: error })

    const rangoAnterior = calcularRangoAnterior(fechaInicio, fechaFin)

    const [
      metaMensual,
      metaComercial,
      ingresosCanal,
      ingresosCanalAnterior,
      servicios,
      retencion,
      descuentosTipo,
      descuentosCanal,
      descuentosAutorizador,
      produccionLider,
      reconciliacionRtm,
      resumenContable,
      telemercadeo,
    ] = await Promise.all([
      this.computeMetaMensualSuperInforme(fechaInicio, fechaFin),
      this.computeMetaComercialSuperInforme(fechaInicio, fechaFin),
      this.computeIngresosPorCanal(fechaInicio, fechaFin),
      this.computeIngresosPorCanal(rangoAnterior.inicio, rangoAnterior.fin),
      this.computeReporteServicios(fechaInicio, fechaFin),
      this.computeRetencionClientes(fechaInicio, fechaFin),
      this.computeDescuentosPorTipo(fechaInicio, fechaFin),
      this.computeDescuentosPorCanal(fechaInicio, fechaFin),
      this.computeDescuentosPorAutorizador(fechaInicio, fechaFin),
      this.computeProduccionPorLider(fechaInicio, fechaFin),
      this.computeReconciliacionFacturacionRtm(fechaInicio, fechaFin),
      obtenerResumenContable(fechaInicio, fechaFin),
      obtenerTelemercadeoSuperInforme(fechaInicio, fechaFin),
    ])

    const generadoPor = auth.user ? `${auth.user.nombres} ${auth.user.apellidos}` : 'Usuario del sistema'

    const buffer = await construirSuperInformePdf({
      fechaInicio,
      fechaFin,
      generadoPor,
      metaMensual,
      metaComercial,
      ingresosCanal,
      ingresosCanalAnterior,
      servicios,
      retencion,
      descuentosTipo,
      descuentosCanal,
      descuentosAutorizador,
      produccionLider,
      reconciliacionRtm,
      resumenContable,
      telemercadeo,
    })

    const fileName = `Super_Informe_${fechaInicio}_${fechaFin}.pdf`
    response.header('Content-Type', 'application/pdf')
    response.header('Content-Disposition', `attachment; filename="${fileName}"`)
    return response.send(buffer)
  }

  /* ==================== DISCREPANCIAS RTM (SGC vs TECNOINGENIERÍA) ==================== */

  /**
   * GET /reportes-admin/segunda-vez?fecha_inicio=&fecha_fin=&servicio=&sede_id=&placa=&estado=
   * Reporte de segundas veces (solo conteos). Cálculo en
   * reporte_segunda_vez_service.ts sobre las reglas de segunda_vez_service.ts.
   */
  public async segundaVez({ request, response }: HttpContext) {
    const filtros = this.parseFiltrosSegundaVez(request)
    if ('error' in filtros) return response.badRequest({ message: filtros.error })
    return await calcularReporteSegundaVez(filtros)
  }

  /** GET /reportes-admin/segunda-vez/excel — mismos filtros, hojas Resumen y Detalle. */
  public async segundaVezExcel({ request, response }: HttpContext) {
    const filtros = this.parseFiltrosSegundaVez(request)
    if ('error' in filtros) return response.badRequest({ message: filtros.error })
    const data = await calcularReporteSegundaVez(filtros)
    const buffer = await construirExcelReporteSegundaVez(data)
    const fileName = `Segunda_Vez_${filtros.fechaInicio}_${filtros.fechaFin}.xlsx`
    response.header(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    )
    response.header('Content-Disposition', `attachment; filename="${fileName}"`)
    return response.send(buffer)
  }

  private parseFiltrosSegundaVez(
    request: HttpContext['request']
  ): FiltrosReporteSegundaVez | { error: string } {
    const { fechaInicio, fechaFin, error } = parseRangoFechas(request)
    if (error) return { error }
    const servicio = request.input('servicio')
      ? String(request.input('servicio')).toUpperCase()
      : null
    if (servicio && servicio !== 'RTM' && servicio !== 'PREV') {
      return { error: 'servicio debe ser RTM o PREV' }
    }
    const estado = request.input('estado') ? String(request.input('estado')).toUpperCase() : null
    if (estado && !(ESTADOS_REPORTE as string[]).includes(estado)) {
      return { error: `estado debe ser uno de: ${ESTADOS_REPORTE.join(', ')}` }
    }
    const sedeId = request.input('sede_id') ? Number(request.input('sede_id')) : null
    if (sedeId !== null && !Number.isInteger(sedeId)) return { error: 'sede_id inválido' }
    const placa = request.input('placa') ? String(request.input('placa')) : null
    return { fechaInicio, fechaFin, servicio, sedeId, placa, estado }
  }

  /**
   * GET /reportes-admin/discrepancias-rtm?page=&per_page=&fecha_inicio=&fecha_fin=
   * Lista paginada de informes generados (uno por cada importación de
   * RepGeneral que no fue TECNOBASE) — mismo shape que historialLiquidaciones().
   * El filtro de fecha opcional aplica sobre fecha_inicio/fecha_fin del
   * PERÍODO del informe (el rango de fechas del CSV), no sobre generado_at.
   */
  public async discrepanciasRtmHistorial({ request }: HttpContext) {
    const page = Math.max(1, Number(request.input('page', 1)) || 1)
    const perPage = Math.min(100, Math.max(1, Number(request.input('per_page', 20)) || 20))
    const fechaInicio = request.input('fecha_inicio') as string | undefined
    const fechaFin = request.input('fecha_fin') as string | undefined

    const query = InformeDiscrepanciaRtm.query().preload('generadoPor').orderBy('id', 'desc')
    if (fechaInicio && fechaFin) {
      query.whereRaw('fecha_inicio <= ? AND fecha_fin >= ?', [fechaFin, fechaInicio])
    }

    const paginated = await query.paginate(page, perPage)
    const meta = paginated.getMeta()
    const data = paginated.all().map((informe) => ({
      id: informe.id,
      fechaInicio: informe.fechaInicio.toISODate(),
      fechaFin: informe.fechaFin.toISODate(),
      archivoNombre: informe.archivoNombre,
      filasCsvTotal: informe.filasCsvTotal,
      generadoAt: informe.generadoAt.toISO(),
      generadoPor: informe.generadoPor
        ? `${informe.generadoPor.nombres} ${informe.generadoPor.apellidos}`.trim()
        : null,
      resumen: {
        totalTecnoValido: informe.totalTecnoValido,
        totalSgcFinalizados: informe.totalSgcFinalizados,
        totalCoinciden: informe.totalCoinciden,
        totalTipo1PlacaMalDigitada: informe.totalTipo1PlacaMalDigitada,
        totalTipo2ActivoDebeFinalizar: informe.totalTipo2ActivoDebeFinalizar,
        totalTipo3TurnoFantasma: informe.totalTipo3TurnoFantasma,
        totalTipo4ServicioMalAsignado: informe.totalTipo4ServicioMalAsignado,
        totalTipo5FaltaEnSgc: informe.totalTipo5FaltaEnSgc,
        totalTipo6AlertaCobroNoRegistrado: informe.totalTipo6AlertaCobroNoRegistrado,
        totalTipo7FinalizadoSinRastroTecno: informe.totalTipo7FinalizadoSinRastroTecno,
        totalDuplicadosFinalizado: informe.totalDuplicadosFinalizado,
        totalAmbiguosRevisarManual: informe.totalAmbiguosRevisarManual,
      },
    }))

    return {
      data,
      total: meta.total,
      page: meta.currentPage,
      perPage: meta.perPage,
    }
  }

  /**
   * GET /reportes-admin/discrepancias-rtm/:id/excel
   * Exporta a Excel el informe generado por DiscrepanciasRtmService tras una
   * importación de RepGeneral — una pestaña por cada uno de los 7 tipos +
   * Resumen + Duplicados + Ambiguos. Enriquece funcionarioId (tipo3/tipo7)
   * con el nombre del funcionario para que el Excel sea legible sin tener
   * que cruzar contra la tabla usuarios a mano.
   */
  public async discrepanciasRtmExcel({ params, response }: HttpContext) {
    const id = Number(params.id)
    if (!Number.isInteger(id) || id <= 0) {
      return response.badRequest({ message: 'id inválido' })
    }

    const informe = await InformeDiscrepanciaRtm.query()
      .where('id', id)
      .preload('generadoPor')
      .first()
    if (!informe) return response.notFound({ message: 'Informe de discrepancias no encontrado' })

    // Fallback a [] por informes generados antes de que existiera cada tipo
    // (p.ej. tipo7 se agregó después de que ya hubiera informes guardados).
    const detalle = informe.detalleJson

    const tipo1 = (detalle.tipo1_placa_mal_digitada ?? []) as any[]
    const tipo2 = (detalle.tipo2_activo_debe_finalizar ?? []) as any[]
    const tipo3 = (detalle.tipo3_turno_fantasma ?? []) as any[]
    const tipo4 = (detalle.tipo4_servicio_mal_asignado ?? []) as any[]
    const tipo5 = (detalle.tipo5_falta_en_sgc ?? []) as any[]
    const tipo6 = (detalle.tipo6_alerta_cobro_no_registrado ?? []) as any[]
    const tipo7 = (detalle.tipo7_finalizado_sin_rastro_tecno ?? []) as any[]
    const duplicados = (detalle.duplicados_finalizado ?? []) as any[]
    const ambiguos = (detalle.ambiguos_revisar_manual ?? []) as any[]

    const funcionarioIds = new Set<number>()
    for (const fila of [...tipo3, ...tipo7]) {
      if (fila.funcionarioId) funcionarioIds.add(fila.funcionarioId)
    }
    const funcionarios = funcionarioIds.size
      ? await Usuario.query().whereIn('id', [...funcionarioIds]).select('id', 'nombres', 'apellidos')
      : []
    const nombreFuncionario = new Map(
      funcionarios.map((u) => [u.id, `${u.nombres} ${u.apellidos}`.trim()])
    )

    const workbook = new ExcelJS.Workbook()

    const addSheet = (
      nombre: string,
      columnas: { header: string; width: number }[],
      filas: (string | number)[][]
    ) => {
      const ws = workbook.addWorksheet(nombre)
      ws.columns = columnas.map((c) => ({ width: c.width }))
      ws.addRow(columnas.map((c) => c.header)).font = { bold: true }
      filas.forEach((f) => ws.addRow(f))
      return ws
    }

    // ---- Resumen ----
    const wsResumen = workbook.addWorksheet('Resumen')
    wsResumen.columns = [{ width: 44 }, { width: 30 }]
    wsResumen.addRow(['Informe de Discrepancias RTM']).font = { bold: true, size: 13 }
    wsResumen.addRow([])
    wsResumen.addRow([
      'Período',
      `${informe.fechaInicio.toISODate()} a ${informe.fechaFin.toISODate()}`,
    ])
    wsResumen.addRow(['Archivo importado', informe.archivoNombre ?? '—'])
    wsResumen.addRow(['Filas en el CSV', informe.filasCsvTotal ?? '—'])
    wsResumen.addRow(['Generado', informe.generadoAt.toFormat('dd/MM/yyyy HH:mm')])
    wsResumen.addRow([
      'Generado por',
      informe.generadoPor
        ? `${informe.generadoPor.nombres} ${informe.generadoPor.apellidos}`.trim()
        : '—',
    ])
    wsResumen.addRow([])
    wsResumen.addRow(['Total válido en Tecnoingeniería', informe.totalTecnoValido]).font = {
      bold: true,
    }
    wsResumen.addRow(['Total finalizados en SGC (período)', informe.totalSgcFinalizados])
    wsResumen.addRow(['Coinciden exacto', informe.totalCoinciden])
    wsResumen.addRow(['Tipo 1 — Placa mal digitada', informe.totalTipo1PlacaMalDigitada])
    wsResumen.addRow(['Tipo 2 — Activo en SGC, debe finalizarse', informe.totalTipo2ActivoDebeFinalizar])
    wsResumen.addRow(['Tipo 3 — Turno fantasma (activo sin rastro)', informe.totalTipo3TurnoFantasma])
    wsResumen.addRow(['Tipo 4 — Servicio mal asignado', informe.totalTipo4ServicioMalAsignado])
    wsResumen.addRow(['Tipo 5 — Falta en SGC', informe.totalTipo5FaltaEnSgc])
    wsResumen.addRow(['Tipo 6 — Alerta: cobro no registrado', informe.totalTipo6AlertaCobroNoRegistrado])
    wsResumen.addRow([
      'Tipo 7 — Finalizado sin rastro en Tecno',
      informe.totalTipo7FinalizadoSinRastroTecno,
    ])
    wsResumen.addRow(['Duplicados (2+ finalizado misma placa)', informe.totalDuplicadosFinalizado])
    wsResumen.addRow(['Ambiguos — revisar manualmente', informe.totalAmbiguosRevisarManual])

    // ---- Tipo 1: placa mal digitada ----
    addSheet(
      'Tipo1 - Placa mal digitada',
      [
        { header: 'Turno ID', width: 10 },
        { header: 'Turno código', width: 20 },
        { header: 'Placa SGC', width: 14 },
        { header: 'Placa Tecno', width: 14 },
        { header: 'Fecha', width: 14 },
        { header: 'Estado Tecno', width: 16 },
      ],
      tipo1.map((r) => [r.turnoId, r.turnoCodigo, r.placaSgc, r.placaTecno, r.fecha, r.estadoTecno])
    )

    // Trazabilidad por etapa — presente desde que existe enrichConResponsables()
    // en DiscrepanciasRtmService; informes generados antes de eso no la traen,
    // por eso cada campo cae a '—' en vez de romper el Excel.
    const columnasResponsables = [
      { header: 'Responsable Puerta', width: 24 },
      { header: 'Responsable Facturación', width: 24 },
      { header: 'Responsable Certificación', width: 24 },
      { header: 'Etapa donde se quedó', width: 20 },
    ]
    const celdasResponsables = (r: any) => [
      r.responsablePuerta ?? '—',
      r.responsableFacturacion ?? '—',
      r.responsableCertificacion ?? '—',
      r.etapaDondeSeQuedo ?? '—',
    ]

    // ---- Tipo 2: activo en SGC, debe finalizarse ----
    addSheet(
      'Tipo2 - Debe finalizarse',
      [
        { header: 'Turno ID', width: 10 },
        { header: 'Turno código', width: 20 },
        { header: 'Placa', width: 14 },
        { header: 'Fecha', width: 14 },
        { header: 'Estado Tecno', width: 16 },
        ...columnasResponsables,
      ],
      tipo2.map((r) => [r.turnoId, r.turnoCodigo, r.placa, r.fecha, r.estadoTecno, ...celdasResponsables(r)])
    )

    // ---- Tipo 3: turno fantasma (activo sin rastro) ----
    addSheet(
      'Tipo3 - Turno fantasma',
      [
        { header: 'Turno ID', width: 10 },
        { header: 'Turno código', width: 20 },
        { header: 'Placa', width: 14 },
        { header: 'Fecha', width: 14 },
        { header: 'Funcionario', width: 26 },
        ...columnasResponsables,
      ],
      tipo3.map((r) => [
        r.turnoId,
        r.turnoCodigo,
        r.placa,
        r.fecha,
        nombreFuncionario.get(r.funcionarioId) ?? '—',
        ...celdasResponsables(r),
      ])
    )

    // ---- Tipo 4: servicio mal asignado ----
    addSheet(
      'Tipo4 - Servicio mal asignado',
      [
        { header: 'Turno ID', width: 10 },
        { header: 'Turno código', width: 20 },
        { header: 'Placa', width: 14 },
        { header: 'Fecha', width: 14 },
        { header: 'Tipo servicio Tecno', width: 34 },
      ],
      tipo4.map((r) => [r.turnoId, r.turnoCodigo, r.placa, r.fecha, r.tipoServicioTecno])
    )

    // ---- Tipo 5: falta en SGC ----
    addSheet(
      'Tipo5 - Falta en SGC',
      [
        { header: 'Placa', width: 14 },
        { header: 'Fecha', width: 14 },
        { header: 'Estado Tecno', width: 16 },
      ],
      tipo5.map((r) => [r.placa, r.fecha, r.estadoTecno])
    )

    // ---- Tipo 6: alerta cobro no registrado ----
    addSheet(
      'Tipo6 - Cobro no registrado',
      [
        { header: 'Turno ID', width: 10 },
        { header: 'Turno código', width: 20 },
        { header: 'Placa', width: 14 },
        { header: 'Fecha', width: 14 },
        { header: 'Estado Tecno', width: 16 },
        { header: 'Tiene facturación', width: 18 },
        ...columnasResponsables,
      ],
      tipo6.map((r) => [
        r.turnoId,
        r.turnoCodigo,
        r.placa,
        r.fecha,
        r.estadoTecno,
        r.tieneFacturacion ? 'Sí' : 'No',
        ...celdasResponsables(r),
      ])
    )

    // ---- Tipo 7: finalizado sin rastro en Tecno ----
    addSheet(
      'Tipo7 - Finalizado sin rastro',
      [
        { header: 'Turno ID', width: 10 },
        { header: 'Turno código', width: 20 },
        { header: 'Placa', width: 14 },
        { header: 'Fecha', width: 14 },
        { header: 'Funcionario', width: 26 },
        ...columnasResponsables,
      ],
      tipo7.map((r) => [
        r.turnoId,
        r.turnoCodigo,
        r.placa,
        r.fecha,
        nombreFuncionario.get(r.funcionarioId) ?? '—',
        ...celdasResponsables(r),
      ])
    )

    // ---- Duplicados: 2+ finalizado misma placa ----
    const filasDuplicados: (string | number)[][] = []
    for (const grupo of duplicados) {
      for (const t of grupo.turnos as any[]) {
        filasDuplicados.push([
          grupo.placa,
          t.turnoId,
          t.turnoCodigo,
          t.fecha,
          t.tieneFacturacionConfirmada ? 'Sí' : 'No',
          t.tieneMatchTecno ? 'Sí' : 'No',
          t.turnoId === grupo.sugeridoId ? 'Sí' : 'No',
          grupo.motivo,
          ...celdasResponsables(t),
        ])
      }
    }
    addSheet(
      'Duplicados',
      [
        { header: 'Placa', width: 14 },
        { header: 'Turno ID', width: 10 },
        { header: 'Turno código', width: 20 },
        { header: 'Fecha', width: 14 },
        { header: 'Facturación confirmada', width: 20 },
        { header: 'Match Tecno', width: 14 },
        { header: 'Sugerido', width: 12 },
        { header: 'Motivo', width: 44 },
        ...columnasResponsables,
      ],
      filasDuplicados
    )

    // ---- Ambiguos: revisar manualmente ----
    const filasAmbiguos: (string | number)[][] = []
    for (const caso of ambiguos) {
      for (const c of caso.candidatosTecno as any[]) {
        filasAmbiguos.push([
          caso.turnoId,
          caso.turnoCodigo,
          caso.placaSgc,
          caso.fecha,
          c.placa,
          c.fecha,
          c.estado,
        ])
      }
    }
    addSheet(
      'Ambiguos',
      [
        { header: 'Turno ID', width: 10 },
        { header: 'Turno código', width: 20 },
        { header: 'Placa SGC', width: 14 },
        { header: 'Fecha turno', width: 14 },
        { header: 'Placa candidata Tecno', width: 20 },
        { header: 'Fecha candidata', width: 16 },
        { header: 'Estado candidata', width: 16 },
      ],
      filasAmbiguos
    )

    const buffer = await workbook.xlsx.writeBuffer()
    const fileName = `Discrepancias_RTM_${informe.fechaInicio.toISODate()}_${informe.fechaFin.toISODate()}.xlsx`
    response.header(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    )
    response.header('Content-Disposition', `attachment; filename="${fileName}"`)
    return response.send(buffer)
  }
}
